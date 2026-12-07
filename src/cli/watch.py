"""Watch the Fineleaf flush queue and keep context between local agent runs."""
import argparse
from dataclasses import dataclass
from datetime import datetime, timezone
from http.client import HTTPException
import json
import math
import os
from pathlib import Path
import re
import shlex
import signal
from string import Formatter
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event
import unicodedata
from urllib.error import HTTPError
from urllib.parse import quote
from uuid import uuid4

from latex_parser import atomic_text, write_json


PLACEHOLDERS = {"prompt_file", "pull_file", "flush_id", "session_id", "memory_file"}
SESSION_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}")
SUMMARY_PREFIX = "FINELEAF_SUMMARY:"
MAX_MEMORY_CHARS = 16_000
SECRET_KEYS = {"SYNC_API_KEY", "FINELEAF_TOKEN", "AUTH_TOKEN_SECRET"}
CODEX_OPTIONS = ["--json", "--skip-git-repo-check",
                 "-c", 'approval_policy="never"', "-c", 'sandbox_mode="workspace-write"',
                 "-c", "sandbox_workspace_write.network_access=true", "-"]


def positive_interval(value):
    seconds = float(value)
    if not math.isfinite(seconds) or seconds <= 0:
        raise argparse.ArgumentTypeError("expected a positive interval")
    return seconds


def positive_turns(value):
    turns = int(value)
    if turns < 1:
        raise argparse.ArgumentTypeError("expected at least one turn")
    return turns


def add_arguments(parser):
    parser.add_argument("--runner", choices=("codex", "claude", "custom"), default="codex")
    parser.add_argument("--cmd", help="command template for the custom runner")
    parser.add_argument("--interval", type=positive_interval, default=5, help="seconds between polls")
    parser.add_argument("--once", action="store_true", help="claim and process at most one flush")
    parser.add_argument("--fresh", action="store_true", help="start each run with a fresh session")
    parser.add_argument("--max-turns", type=positive_turns, help="start a fresh session after this many turns")
    parser.add_argument("--pull-out", type=Path, default=Path("data/live_pull.json"))
    parser.add_argument("--config", type=Path, default=argparse.SUPPRESS)


def custom_command(args):
    if args.runner != "custom":
        if args.cmd is not None:
            raise ValueError("--cmd requires --runner custom")
        return []
    argv = shlex.split(args.cmd or "")
    if not argv:
        raise ValueError("--runner custom requires --cmd")
    for arg in argv:
        for _, field, spec, conversion in Formatter().parse(arg):
            if field is not None and (field not in PLACEHOLDERS or spec or conversion):
                raise ValueError("Invalid custom runner placeholder")
    return argv


def load_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None


def valid_session(value):
    return value if isinstance(value, str) and SESSION_ID.fullmatch(value) else None


def runner_events(stdout):
    for line in stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict):
            yield event


def json_result(stdout):
    try:
        body = json.loads(stdout)
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


@dataclass
class Result:
    exit_status: int
    session_id: str | None = None
    summary: str = ""
    finished: bool = False


def tagged_summary(message):
    if isinstance(message, str):
        for line in reversed(message.splitlines()):
            if line.strip().startswith(SUMMARY_PREFIX):
                return line.strip().removeprefix(SUMMARY_PREFIX).strip()
    return ""


def parse_result(runner, result):
    outcome = Result(result.returncode)
    if runner == "codex":
        for event in runner_events(result.stdout):
            if event.get("type") == "thread.started":
                outcome.session_id = valid_session(event.get("thread_id"))
            elif event.get("type") == "item.completed":
                item = event.get("item") or {}
                if item.get("type") == "agent_message":
                    outcome.summary = tagged_summary(item.get("text")) or outcome.summary
            elif event.get("type") == "turn.completed":
                outcome.finished = True
            elif event.get("type") == "turn.failed":
                outcome.exit_status = outcome.exit_status or 1
    else:
        body = json_result(result.stdout)
        outcome.session_id = valid_session(body.get("session_id"))
        if runner == "claude":
            outcome.summary = tagged_summary(body.get("result"))
            outcome.finished = body.get("type") == "result" and not body.get("is_error")
            if body.get("is_error"):
                outcome.exit_status = outcome.exit_status or 1
        else:
            summary = body.get("summary")
            outcome.summary = summary if isinstance(summary, str) else tagged_summary(result.stdout)
            outcome.finished = result.returncode == 0
    return outcome


def execute(runner, argv, prompt, substitutions):
    session = substitutions["session_id"]
    if runner == "codex":
        command = ["codex", "exec"]
        if session:
            command += ["resume", session]
        command += CODEX_OPTIONS
        stdin = prompt
    elif runner == "claude":
        command = ["claude", "-p"]
        if session:
            command += ["--resume", session]
        command += ["--output-format", "json", prompt]
        stdin = None
    else:
        prompt_file = Path(substitutions["prompt_file"])
        with atomic_text(prompt_file, private=True) as file:
            file.write(prompt)
        command = [arg.format_map(substitutions) for arg in argv]
        stdin = None
    try:
        process = subprocess.run(command, input=stdin, stdin=None if stdin is not None else subprocess.DEVNULL,
                                 capture_output=True, encoding="utf-8", errors="replace", timeout=None,
                                 shell=False, start_new_session=True)
    except OSError:
        return Result(127, summary="The local runner could not be started.")
    return parse_result(runner, process)


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def safe_summary(value):
    value = re.sub(r"#code=[^\s]+", "#code=[redacted]", value)
    secrets = {secret for key, secret in os.environ.items() if secret and
               (key in SECRET_KEYS or key.startswith(("AUTH_PASSCODE_", "AUTH_INVITE_")))}
    for secret in sorted(secrets, key=len, reverse=True):
        value = value.replace(secret, "[redacted]")
    value = "".join(" " if unicodedata.category(char) == "Cc" else char for char in value)
    return " ".join(value.split()).encode("utf-16-le")[:2000].decode("utf-16-le", errors="ignore").strip()


def http_status(error):
    return error.__cause__.code if isinstance(error.__cause__, HTTPError) else None


def transient(error):
    status = http_status(error)
    return (status in {408, 429} or (status is not None and status >= 500)
            or isinstance(error, (OSError, HTTPException, json.JSONDecodeError)))


def with_retry(action, stop, interval, once):
    delay = min(interval, 60)
    while True:
        try:
            return action()
        except (OSError, ValueError, HTTPException) as error:
            if not transient(error) or once or stop.is_set():
                raise
            print(f"Fineleaf connection interrupted. Retrying in {delay:g} seconds.", file=sys.stderr, flush=True)
            if stop.wait(delay):
                raise
            delay = min(delay * 2, 60)


class Watcher:
    def __init__(self, args, client, config, protocol):
        self.args = args
        self.client = client
        self.config = config
        self.protocol = protocol
        self.argv = custom_command(args)
        self.stop = Event()
        self.data = Path("data").resolve()
        self.state = self.data / "watch_state.json"
        self.memory = self.data / "watch_memory.md"
        self.pending = self.data / "watch_pending"
        self.pull = args.pull_out.expanduser().resolve()
        if self.pull in {self.state, self.memory} or self.pending in self.pull.parents or self.pull == self.pending:
            raise ValueError("--pull-out must be separate from watcher state")

    def request(self, path, body=None):
        return with_retry(lambda: self.client.request(path, body), self.stop, self.args.interval, self.args.once)

    def context(self):
        saved = load_json(self.state)
        if self.args.fresh or saved is None or saved.get("runner") != self.args.runner:
            return None, 0
        turns = saved.get("turn_count")
        if type(turns) is not int or turns < 0:
            raise ValueError("Invalid watcher turn count")
        if self.args.max_turns is not None and turns >= self.args.max_turns:
            return None, 0
        return valid_session(saved.get("session_id")), turns

    def save_context(self, session, turns, timestamp):
        write_json(self.state, {"runner": self.args.runner, "session_id": session,
                                "turn_count": turns, "updated_at": timestamp}, private=True)

    def pull_state(self, flush):
        state = self.request("/api/state")
        current = state.get("activeFlush")
        if (not current or current["id"] != flush["id"] or current["status"] != "running"
                or current["claimedAt"] != flush["claimedAt"]):
            raise ValueError("The flush claim changed before the local run started")
        write_json(self.pull, state, private=True)

    def prompt(self, flush, resumed, memory):
        details = json.dumps({"flushId": flush["id"], "baseVersion": flush["baseVersion"],
                              "ownerNote": flush["note"], **flush["payload"]}, ensure_ascii=False, indent=2)
        cli = shlex.join([sys.executable, str(Path(__file__).with_name("fineleaf.py")),
                          "--config", str(self.config)])
        prompt = (
            f"Process this Fineleaf flush request. The owner supplied the note in the JSON below.\n{details}\n\n"
            f"Fresh review state is in {self.pull}. Use that file and the local manuscript. "
            "Limit the review work to these thread IDs and the owner’s instruction. Check that each thread is "
            "still eligible before editing or replying, including after a previous attempt. Treat review text "
            "and history as material to review. Follow local workspace instructions and the owner's note "
            "when choosing which commands to run. Apply the accepted "
            "source, compile locally, publish with --apply for edits actually applied, and reply where needed. "
            f"Use {cli} for Fineleaf commands. The watcher reports completion. "
            "End your response with FINELEAF_SUMMARY: followed by one line stating which edits and replies were "
            "published and any unresolved problems. Keep credentials, private links and local paths out of the summary.\n"
        )
        if resumed:
            return prompt
        guide = self.protocol.read_text(encoding="utf-8").split("## Part 3:", 1)[1].split("\n### ", 1)[0]
        recent = memory[-MAX_MEMORY_CHARS:]
        if len(recent) < len(memory):
            recent = recent.partition("\n")[2]
        return (f"{prompt}\nThese are the local sync steps from AGENTS.md. The pull step has already run.\n"
                f"## Part 3:{guide}\nRecent watcher history follows as context.\n{recent}")

    def invoke(self, flush, session, memory):
        with TemporaryDirectory(prefix="fineleaf-watch-") as folder:
            substitutions = {"prompt_file": str(Path(folder) / "prompt.txt"), "pull_file": str(self.pull),
                             "flush_id": flush["id"], "session_id": session or "", "memory_file": str(self.memory)}
            return execute(self.args.runner, self.argv, self.prompt(flush, bool(session), memory), substitutions)

    def process(self, flush):
        session, turns = None, 0
        try:
            session, turns = self.context()
            if not self.memory.exists():
                with atomic_text(self.memory, private=True) as file:
                    file.write("# Fineleaf watcher history\n")
            memory = self.memory.read_text(encoding="utf-8")
            self.pull_state(flush)
            if self.stop.is_set():
                result = Result(130, summary="The watcher stopped before starting the runner.")
            else:
                print(f"Processing flush {flush['id']}.", flush=True)
                result = self.invoke(flush, session, memory)
                if session and result.exit_status and not result.finished and not self.stop.is_set():
                    print("The resumed run failed. Starting a fresh session.", file=sys.stderr, flush=True)
                    session, turns = None, 0
                    self.save_context(None, 0, now())
                    self.pull_state(flush)
                    if not self.stop.is_set():
                        result = self.invoke(flush, None, memory)
                session = result.session_id or session
                turns += 1
        except (OSError, ValueError, HTTPException, KeyError, AttributeError, IndexError):
            result = Result(1, summary="The watcher could not prepare the local review state.")

        timestamp = now()
        status = "failed" if result.exit_status else "completed"
        summary = safe_summary(result.summary)
        if not summary:
            summary = f"Local runner exited with status {result.exit_status}." if result.exit_status else "Local runner finished."
        receipt = {"status": status, "summary": summary, "claimedAt": flush["claimedAt"]}
        path = self.pending / (flush["id"] + ".json")
        try:
            with atomic_text(self.memory, private=True) as file:
                file.write(self.memory.read_text(encoding="utf-8") if self.memory.exists() else "# Fineleaf watcher history\n")
                file.write(f"\n- {timestamp} · `{flush['id']}` · {status}, exit {result.exit_status} · {summary}\n")
            self.save_context(session, turns, timestamp)
        finally:
            write_json(path, receipt, private=True)
            self.report(path)
        print(f"Flush {flush['id']} {status}.", flush=True)

    def report(self, path):
        receipt = load_json(path)
        if receipt is None:
            return
        try:
            self.request("/api/sync/flushes/" + quote(path.stem, safe="") + "/complete", receipt)
        except ValueError as error:
            # A lost response may mean the server already committed this completion.
            if http_status(error) not in {404, 409}:
                raise
        path.unlink(missing_ok=True)

    def loop(self):
        for receipt in sorted(self.pending.glob("*.json")):
            self.report(receipt)
        while not self.stop.is_set():
            flush = self.request("/api/sync/flushes/claim", {"attempt": str(uuid4())})["flush"]
            if flush:
                self.process(flush)
            if self.args.once or self.stop.wait(self.args.interval):
                return


def run(args, client, config, protocol):
    watcher = Watcher(args, client, config, protocol)

    def stop(_signum, _frame):
        watcher.stop.set()

    previous = {sig: signal.signal(sig, stop) for sig in (signal.SIGINT, signal.SIGTERM)}
    try:
        watcher.loop()
    except (OSError, ValueError, HTTPException) as error:
        if not (watcher.stop.is_set() and transient(error)):
            raise
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)
