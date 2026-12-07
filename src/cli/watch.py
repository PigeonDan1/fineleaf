"""Watch the Fineleaf flush queue and keep context between local agent runs."""
import argparse
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from hashlib import sha256
from http.client import HTTPException
import json
import math
import os
from pathlib import Path
import re
import shlex
from shutil import copyfileobj
import signal
from string import Formatter
import subprocess
import sys
from tempfile import TemporaryDirectory, TemporaryFile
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
MAX_EVENT_CHARS = 256 * 1024
MAX_RESULT_CHARS = 1024 * 1024
SECRET_KEYS = {"SYNC_API_KEY", "FINELEAF_TOKEN", "AUTH_TOKEN_SECRET"}
SEG_CHAR = r"(?:[^\s\"'`<>|;,)\].\\/]|(?:\.(?=[A-Za-z0-9_-])))"
URL_CHAR = r"(?:[^\s\"'`<>|)\];,.]|[;,.](?=\S))"
DIR_SKIP = r"(?!and/or\b|to/from\b|\d+/\d+\b)"
DIR_WORD = r"[A-Za-z0-9_@-]+(?:\.[A-Za-z0-9_@-]+)*"
SPACE_SKIP = r"(?!and\b|or\b|to\b|from\b|in\b|on\b|with\b|for\b|at\b|by\b)"
SPACED_FILENAME = (
    rf"{SPACE_SKIP}[A-Za-z0-9_@-]+(?: {SPACE_SKIP}[A-Za-z0-9_@-]+)*"
    rf" {SPACE_SKIP}[A-Za-z0-9._@-]*[A-Za-z0-9_-]\.[A-Za-z0-9]{{1,12}}"
)
PATH_DIR_SEG = rf"{SEG_CHAR}+(?: {DIR_SKIP}{DIR_WORD})*(?=[\\/])"
PATH_ANY_SEG = rf"(?:{SPACED_FILENAME}|{PATH_DIR_SEG}|{SEG_CHAR}+)"
POSIX_DIR = rf"{DIR_WORD}(?: {DIR_SKIP}{DIR_WORD})*(?=/)"
LOCAL_PATH_PATTERNS = (
    rf"file://[\\/]*{PATH_ANY_SEG}(?:[\\/]{PATH_ANY_SEG})*/?",
    rf"\\\\{SEG_CHAR}+(?:[\\/]{PATH_ANY_SEG})+/?",
    rf"(?<![A-Za-z0-9_./:-])[A-Za-z]:(?:[\\/]{PATH_ANY_SEG})+/?",
    rf"(?<![A-Za-z0-9_./:-])~(?:[\\/]{PATH_ANY_SEG})+/?",
    rf"(?<![A-Za-z0-9_./:-])(?:/{POSIX_DIR})+/(?:{SPACED_FILENAME}|[A-Za-z0-9._@-]*[A-Za-z0-9_@-])/?",
)
URL_PATTERN = rf"https?://{URL_CHAR}+"
QUOTED_PATH = re.compile(
    r"^(?:file://[^\r\n]+|\\\\[^\r\n]+|[A-Za-z]:[\\/][^\r\n]+|~[\\/][^\r\n]+|/(?:[^/\\\r\n]+/)+[^/\\\r\n]+/?)$"
)
CODEX_OPTIONS = ["--json", "--skip-git-repo-check",
                 "-c", 'approval_policy="never"', "-c", 'sandbox_mode="workspace-write"',
                 "-c", "sandbox_workspace_write.network_access=true", "-"]
RESUME_ERRORS = {
    "codex": r"(?:error: )?(?:thread/resume: thread/resume failed: )?"
             r"no rollout found for thread id {session}(?: \(code -?\d+\))?",
    "claude": r"(?:error: )?(?:no conversation found with session id:?\s+{session}|"
              r"session {session} (?:has expired|expired|not found))",
}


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


def json_object(text):
    try:
        body = json.loads(text)
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


def bounded_lines(stream):
    while line := stream.readline(MAX_EVENT_CHARS + 1):
        if len(line) <= MAX_EVENT_CHARS:
            yield line
            continue
        while line and not line.endswith("\n"):
            line = stream.readline(MAX_EVENT_CHARS + 1)
        yield None


@dataclass
class Result:
    exit_status: int
    session_id: str | None = None
    summary: str = ""
    finished: bool = False
    session_unavailable: bool = False


def tagged_summary(message):
    if isinstance(message, str):
        for line in reversed(message.splitlines()):
            if line.strip().startswith(SUMMARY_PREFIX):
                return line.strip().removeprefix(SUMMARY_PREFIX).strip()
    return ""


def parse_codex(outcome, stdout, rejected):
    started = False
    session_error = False
    for line in bounded_lines(stdout):
        if line is not None and not line.strip():
            continue
        event = json_object(line) if line is not None else {}
        kind = event.get("type")
        if kind == "error":
            session_error |= rejected(event.get("message"))
            continue
        started = True
        if kind == "thread.started":
            outcome.session_id = valid_session(event.get("thread_id"))
        elif kind == "item.completed":
            item = event.get("item")
            if isinstance(item, dict) and item.get("type") == "agent_message":
                outcome.summary = tagged_summary(item.get("text")) or outcome.summary
        elif kind == "turn.completed":
            outcome.finished = True
        elif kind == "turn.failed":
            outcome.exit_status = outcome.exit_status or 1
    return started, session_error


def parse_result(runner, exit_status, stdout, stderr, session):
    outcome = Result(exit_status)
    pattern = RESUME_ERRORS.get(runner)
    rejection = re.compile(pattern.format(session=re.escape(session)), re.IGNORECASE) if pattern and session else None

    def rejected(message):
        return bool(rejection and isinstance(message, str) and rejection.fullmatch(message.strip()))

    if runner == "codex":
        started, session_error = parse_codex(outcome, stdout, rejected)
    else:
        output = stdout.read(MAX_RESULT_CHARS + 1)
        body = json_object(output) if len(output) <= MAX_RESULT_CHARS else {}
        outcome.session_id = valid_session(body.get("session_id"))
        if runner == "custom":
            summary = body.get("summary")
            outcome.summary = summary if isinstance(summary, str) else tagged_summary(output[:MAX_RESULT_CHARS])
            outcome.finished = exit_status == 0
            outcome.session_unavailable = bool(session and exit_status and body.get("error") == "session_expired")
            return outcome
        outcome.summary = tagged_summary(body.get("result"))
        outcome.finished = (body.get("type") == "result" and body.get("subtype") == "success"
                            and body.get("is_error") is False)
        session_error = (body.get("type") == "result" and body.get("is_error") is True
                         and body.get("num_turns") == 0 and rejected(body.get("result")))
        started = bool(output.strip()) and not session_error

    outcome.session_unavailable = bool(exit_status and rejection and not started and (
        session_error or any(rejected(line) for line in bounded_lines(stderr))))
    if not exit_status and not outcome.finished:
        outcome.exit_status = 1
        outcome.summary = "The local runner did not report a completed turn."
    return outcome


def execute(runner, argv, prompt, substitutions, cwd=None, lock_fd=None):
    session = substitutions["session_id"]
    env = None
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
        command += ["--output-format", "json"]
        stdin = prompt
        env = dict(os.environ, CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS="0")
    else:
        prompt_file = Path(substitutions["prompt_file"])
        with atomic_text(prompt_file, private=True) as file:
            file.write(prompt)
        command = [arg.format_map(substitutions) for arg in argv]
        stdin = None
    # Spool child output so a long run cannot exhaust RAM with tool logs.
    with TemporaryFile("w+t", encoding="utf-8", errors="replace") as output, \
            TemporaryFile("w+t", encoding="utf-8", errors="replace") as diagnostics:
        try:
            process = subprocess.run(command, input=stdin, stdin=None if stdin is not None else subprocess.DEVNULL,
                                     stdout=output, stderr=diagnostics, encoding="utf-8", errors="replace",
                                     timeout=None, shell=False, start_new_session=True, env=env, cwd=cwd,
                                     pass_fds=() if lock_fd is None else (lock_fd,))
        except OSError:
            return Result(127, summary="The local runner could not be started.")
        output.seek(0)
        diagnostics.seek(0)
        return parse_result(runner, process.returncode, output, diagnostics, session)


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def safe_summary(value, roots=()):
    secrets = {secret for key, secret in os.environ.items() if secret and
               (key in SECRET_KEYS or key.startswith(("AUTH_PASSCODE_", "AUTH_INVITE_")))}
    for secret in sorted(secrets, key=len, reverse=True):
        value = value.replace(secret, "[redacted]")
    value = " ".join("".join(" " if unicodedata.category(char) == "Cc" else char for char in value).split())
    normalized_roots = sorted(
        {variant for root in roots if root
         for candidate in (str(Path(root)), Path(root).as_posix())
         for variant in (candidate, " ".join(candidate.split())) if len(variant) > 1},
        key=len,
        reverse=True,
    )
    root_alt = "|".join(re.escape(root) for root in normalized_roots)
    inner_parts = [f"(?P<url>{URL_PATTERN})"]
    if root_alt:
        inner_parts.append(
            rf"(?P<root>(?<![A-Za-z0-9_./:-])(?:{root_alt})(?:[\\/]{PATH_ANY_SEG})*/?)"
        )
    inner_parts.append(f"(?P<path>{'|'.join(LOCAL_PATH_PATTERNS)})")
    inner_parts.append(r"(?P<code>#code=[^\s\"'`<>|;,)\]]+)")
    inner_regex = re.compile("|".join(inner_parts))
    outer_regex = re.compile(rf'(?P<quoted>(?<![A-Za-z0-9_])(?P<quote>["\'`])(?P<body>[^\r\n]*?)(?P=quote))|{inner_regex.pattern}')

    def matches_root_body(text):
        return any(text == root or text.startswith(root + "/") or text.startswith(root + "\\") for root in normalized_roots)

    def redact_inner(match):
        url = match.group("url")
        if url is not None:
            return re.sub(r"#code=[^\s\"'`<>|;,)\]]+", "#code=[redacted]", url)
        if match.group("code") is not None:
            return "#code=[redacted]"
        return "[redacted]"

    def redact_outer(match):
        if match.group("quoted") is not None:
            quote, body = match.group("quote"), match.group("body")
            stripped = body.strip()
            if "://" not in stripped.removeprefix("file://") and (matches_root_body(stripped) or QUOTED_PATH.fullmatch(stripped)):
                return f"{quote}[redacted]{quote}"
            return f"{quote}{inner_regex.sub(redact_inner, body)}{quote}"
        return redact_inner(match)

    value = outer_regex.sub(redact_outer, value)
    return " ".join(value.split()).encode("utf-16-le")[:2000].decode("utf-16-le", errors="ignore").strip()


def recent_memory(path):
    with path.open("rb") as file:
        size = file.seek(0, os.SEEK_END)
        offset = max(0, size - 4 * MAX_MEMORY_CHARS)
        file.seek(offset)
        text = file.read().decode("utf-8", errors="replace")
    if offset or len(text) > MAX_MEMORY_CHARS:
        text = text[-MAX_MEMORY_CHARS:].partition("\n")[2]
    return text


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


def watch_directory(config, url):
    key = sha256(json.dumps([str(config), url]).encode()).hexdigest()[:24]
    return config.parent / "data" / "watch" / key


@contextmanager
def workspace_lock(path):
    from fcntl import flock, LOCK_EX, LOCK_NB

    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        try:
            flock(fd, LOCK_EX | LOCK_NB)
        except BlockingIOError:
            raise ValueError("A watcher is already running in this paper directory") from None
        yield fd
    finally:
        os.close(fd)


class Watcher:
    def __init__(self, args, client, config, protocol):
        self.args = args
        self.client = client
        self.config = config
        self.protocol = protocol
        self.argv = custom_command(args)
        self.stop = Event()
        self.data = watch_directory(config, client.url)
        self.state = self.data / "watch_state.json"
        self.memory = self.data / "watch_memory.md"
        self.pending = self.data / "watch_pending.json"
        self.lock = self.data.parent / "watch.lock"
        self.lock_fd = None
        self.pull = (config.parent / args.pull_out.expanduser()).resolve()
        if self.pull == self.data.parent or self.data.parent in self.pull.parents:
            raise ValueError("--pull-out must be separate from watcher state")

    def request(self, path, body=None):
        return with_retry(lambda: self.client.request(path, body), self.stop, self.args.interval, self.args.once)

    def context(self):
        if self.args.fresh:
            return None, 0
        saved = load_json(self.state)
        if saved is None or saved.get("runner") != self.args.runner:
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
        return (f"{prompt}\nThese are the local sync steps from AGENTS.md. The pull step has already run.\n"
                f"## Part 3:{guide}\nRecent watcher history follows as context.\n{memory}")

    def invoke(self, flush, session, memory):
        with TemporaryDirectory(prefix="fineleaf-watch-") as folder:
            substitutions = {"prompt_file": str(Path(folder) / "prompt.txt"), "pull_file": str(self.pull),
                             "flush_id": flush["id"], "session_id": session or "", "memory_file": str(self.memory)}
            # The runner keeps the directory locked even if the watcher dies.
            return execute(self.args.runner, self.argv, self.prompt(flush, bool(session), memory), substitutions,
                           cwd=self.config.parent, lock_fd=self.lock_fd)

    def process(self, flush, pending):
        session, turns = None, 0
        try:
            session, turns = self.context()
            if not self.memory.exists():
                with atomic_text(self.memory, private=True) as file:
                    file.write("# Fineleaf watcher history\n")
            memory = recent_memory(self.memory)
            self.pull_state(flush)
            if self.stop.is_set():
                result = Result(130, summary="The watcher stopped before starting the runner.")
            else:
                print(f"Processing flush {flush['id']}.", flush=True)
                result = self.invoke(flush, session, memory)
                if result.session_unavailable and not self.stop.is_set():
                    print("The previous session is unavailable. Starting a fresh session.", file=sys.stderr, flush=True)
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
        summary = safe_summary(result.summary, (self.config.parent, self.pull.parent, Path.home()))
        if not summary:
            summary = f"Local runner exited with status {result.exit_status}." if result.exit_status else "Local runner finished."
        pending["completion"] = {"status": status, "summary": summary}
        write_json(self.pending, pending, private=True)
        try:
            with atomic_text(self.memory, private=True) as file:
                if self.memory.exists():
                    with self.memory.open(encoding="utf-8") as previous:
                        copyfileobj(previous, file)
                else:
                    file.write("# Fineleaf watcher history\n")
                file.write(f"\n- {timestamp} · `{flush['id']}` · {status}, exit {result.exit_status} · {summary}\n")
            self.save_context(session, turns, timestamp)
        finally:
            self.report(pending)
        print(f"Flush {flush['id']} {status}.", flush=True)

    def report(self, pending):
        claim = pending["claim"]
        completion = pending.get("completion", {
            "status": "failed",
            "summary": "The watcher stopped during this flush. Review local changes before queueing it again.",
        })
        receipt = {**completion, "claimedAt": claim["claimedAt"]}
        try:
            self.request("/api/sync/flushes/" + quote(claim["id"], safe="") + "/complete", receipt)
        except ValueError as error:
            # A lost response may mean the server already committed this completion.
            if http_status(error) not in {404, 409}:
                raise
        self.pending.unlink()

    def cycle(self):
        pending = load_json(self.pending)
        if pending is None:
            pending = {"attempt": str(uuid4())}
            write_json(self.pending, pending, private=True)
        if "claim" in pending:
            self.report(pending)
            return
        flush = self.request("/api/sync/flushes/claim", {"attempt": pending["attempt"]})["flush"]
        if not flush:
            self.pending.unlink()
            return
        # On restart, the recorded claim may already have executed side effects.
        pending["claim"] = {key: flush[key] for key in ("id", "claimedAt")}
        write_json(self.pending, pending, private=True)
        self.process(flush, pending)

    def loop(self):
        while not self.stop.is_set():
            self.cycle()
            if self.args.once or self.stop.wait(self.args.interval):
                return


def run(args, client, config, protocol):
    watcher = Watcher(args, client, config, protocol)

    def stop(_signum, _frame):
        watcher.stop.set()

    previous = {sig: signal.signal(sig, stop) for sig in (signal.SIGINT, signal.SIGTERM)}
    try:
        with workspace_lock(watcher.lock) as watcher.lock_fd:
            watcher.loop()
    except (OSError, ValueError, HTTPException) as error:
        if not (watcher.stop.is_set() and transient(error)):
            raise
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)
