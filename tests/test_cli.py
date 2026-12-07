import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import select
import shlex
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
from threading import Thread
import time
import unittest
from unittest.mock import Mock, patch
import urllib.error
import urllib.request

try:
    import pymupdf
except ImportError:
    pymupdf = None

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "src/cli/fineleaf.py"
NODE = shutil.which("node")


sys.path.insert(0, str(CLI.parent))
import watch

FAKE_RUNNER = r"""
import json
import os
from pathlib import Path
import stat
import sys
import time

name = Path(sys.argv[0]).name
args = sys.argv[1:]
prompt_file = Path(args[0]) if name == "custom-runner" else None
if name in {"codex", "claude"}:
    prompt = sys.stdin.read()
else:
    prompt = prompt_file.read_text(encoding="utf-8")
resuming = (name == "codex" and args[:2] == ["exec", "resume"]) or (name == "claude" and "--resume" in args)
event = {"args": args, "prompt": prompt, "resumed": resuming}
if prompt_file:
    event["prompt_mode"] = stat.S_IMODE(prompt_file.stat().st_mode)
events = Path(os.environ["FAKE_WATCH_EVENTS"])
index = len(events.read_text().splitlines()) + 1 if events.exists() else 1
with events.open("a") as file:
    file.write(json.dumps(event) + "\n")
release = os.environ.get("FAKE_WATCH_RELEASE")
while release and not Path(release).exists():
    time.sleep(0.02)
if resuming and os.environ.get("FAKE_EXPIRED"):
    if name == "codex":
        print("Error: thread/resume: thread/resume failed: no rollout found for thread id " + args[2] +
              " (code -32600)", file=sys.stderr)
    else:
        print("No conversation found with session ID: " + args[args.index("--resume") + 1], file=sys.stderr)
    sys.exit(1)
if os.environ.get("FAKE_SIDE_EFFECT"):
    with Path(os.environ["FAKE_SIDE_EFFECT"]).open("a") as marker:
        marker.write("Sent one reply\n")
    print(json.dumps({"type":"turn.started"}))
    # Even a diagnostic about the same session must not cause a replay after work starts.
    if resuming:
        diagnostic = ("Error: thread/resume: thread/resume failed: no rollout found for thread id " + args[2] +
                      " (code -32600)")
        print(diagnostic, file=sys.stderr)
        if os.environ.get("FAKE_DIAGNOSTIC"):
            Path(os.environ["FAKE_DIAGNOSTIC"]).write_text(diagnostic + "\n", encoding="utf-8")
    sys.exit(7)
if os.environ.get("FAKE_FAILURE"):
    print(os.environ["SYNC_API_KEY"], file=sys.stderr)
    sys.exit(7)
session = f"{name}-session-{index}"
summary = os.environ.get("FAKE_SUMMARY", "Applied accepted edits and replied to open threads.")
message = "FINELEAF_SUMMARY: " + summary
if os.environ.get("FAKE_VERBOSE"):
    print("x" * (2 * 1024 * 1024))
    print("y" * (2 * 1024 * 1024), file=sys.stderr)
if name == "codex":
    print(json.dumps({"type":"thread.started", "thread_id": session}))
    if os.environ.get("FAKE_TRUNCATED"):
        sys.exit(0)
    print(json.dumps({"type":"item.completed", "item":{"type":"agent_message", "text": message}}))
    print(json.dumps({"type":"turn.completed"}))
elif name == "claude":
    if os.environ.get("FAKE_TRUNCATED"):
        print('{"type":"result",')
        sys.exit(0)
    print(json.dumps({"type":"result", "subtype":"success", "is_error":False, "session_id":session, "result":message}))
else:
    print(json.dumps({"session_id": session, "summary": summary + " " + os.environ["SYNC_API_KEY"]}))
"""


class WatchUnitTests(unittest.TestCase):
    def test_exec_never_times_out_and_does_not_use_a_shell(self):
        def run_fixture(argv, **kwargs):
            kwargs["stdout"].write('{"type":"thread.started","thread_id":"session-1"}\n')
            return subprocess.CompletedProcess(argv, 0)

        with patch.object(watch.subprocess, "run", side_effect=run_fixture) as run:
            result = watch.execute("codex", [], "Review prompt", {"session_id": "session-0"})
        self.assertEqual(result.session_id, "session-1")
        self.assertNotEqual(result.exit_status, 0)
        self.assertEqual(run.call_args.args[0][:4], ["codex", "exec", "resume", "session-0"])
        self.assertEqual(run.call_args.kwargs["input"], "Review prompt")
        self.assertIsNone(run.call_args.kwargs["timeout"])
        self.assertIs(run.call_args.kwargs["shell"], False)

    def test_transient_backoff_is_capped_and_recovers(self):
        action = Mock(side_effect=[urllib.error.URLError("offline")] * 5 + ["recovered"])
        stop = Mock()
        stop.is_set.return_value = stop.wait.return_value = False
        self.assertEqual(watch.with_retry(action, stop, 15, once=False), "recovered")
        self.assertEqual([call.args[0] for call in stop.wait.call_args_list], [15, 30, 60, 60, 60])

    def test_completion_receipt_survives_a_failed_report(self):
        client = Mock(url="http://fineleaf.test")
        client.request.side_effect = [urllib.error.URLError("offline"), {"ok": True}]
        args = argparse.Namespace(runner="codex", cmd=None, interval=1, once=True,
                                  pull_out=Path("data/live_pull.json"))
        with tempfile.TemporaryDirectory() as temporary:
            config = Path(temporary) / "paper.config.json"
            pending = {"claim": {"id": "pending-id", "claimedAt": "2026-01-01T00:00:00.000Z"},
                       "completion": {"status": "completed", "summary": "Published"}}
            watcher = watch.Watcher(args, client, config, ROOT / "AGENTS.md")
            watch.write_json(watcher.pending, pending, private=True)
            with self.assertRaises(urllib.error.URLError):
                watcher.cycle()
            self.assertEqual(json.loads(watcher.pending.read_text()), pending)
            watch.Watcher(args, client, config, ROOT / "AGENTS.md").cycle()
            self.assertFalse(watcher.pending.exists())
        body = {**pending["completion"], "claimedAt": pending["claim"]["claimedAt"]}
        self.assertEqual(client.request.call_args.args, ("/api/sync/flushes/pending-id/complete", body))

    def test_watch_state_is_scoped_to_the_paper_and_server(self):
        config = Path("paper.config.json").resolve()
        scope = watch.watch_directory(config, "http://fineleaf.test")
        self.assertNotEqual(watch.watch_directory(config, "http://other.test"), scope)
        self.assertNotEqual(watch.watch_directory(config.with_name("next.json"), "http://fineleaf.test"), scope)

    def test_safe_summary_redacts_local_paths_while_keeping_urls(self):
        workspace = Path("/home/example/paper workspace")
        quoted_target = workspace / "Private Drafts" / "main.tex"
        spaced_file = workspace / "Private Drafts" / "final copy.tex"
        nested_spaced = workspace / "drafts" / "final copy.tex"
        my_drafts = workspace / "My Private Drafts" / "final copy.tex"
        conj_dir = workspace / "Research and Development" / "final copy.tex"
        long_dir = workspace / "Research and Development Team Project Files" / "very long final revised draft copy.tex"
        prep_file = workspace / "Research and Development Team Project Files" / "results for private client.tex"
        conj_file = workspace / "Research and Development Team Project Files" / "results and final copy.tex"
        unrooted_spaced = Path("/home/example/Research and Development Team Project Files/final copy.tex")
        unrooted_prep = Path("/home/example/Research and Development Team Project Files/results for private client.tex")
        summary = (
            f'Updated "{quoted_target}", {spaced_file}, {nested_spaced}, {my_drafts}, '
            f"{conj_dir}, {long_dir}, {prep_file}, {conj_file}, {unrooted_spaced}, {unrooted_prep}, "
            r'/home/example/private-paper/main.tex, ~/drafts/intro.tex, '
            r'C:\Users\alice\paper\main.tex, C:/Users/alice/paper/main.tex, '
            r'\\fileserver\share\paper.pdf, and file:///srv/paper/ms.pdf. '
            "Keep https://example.com/review?next=/docs/guide, "
            "https://example.com/review?a=1;b=2&next=/docs/guide, "
            "https://example.com/share#code=secret-token, and 3/4. "
            f"Updated {workspace / 'a.tex'} and main.tex. "
            f"Checked {workspace / 'drafts'} and main.tex. "
            f"Checked {workspace / 'drafts'} and 3/4. "
            f"Moved {workspace / 'a.tex'} and/or {workspace / 'b.tex'}."
        )
        cleaned = watch.safe_summary(summary, (workspace,))
        self.assertEqual(
            cleaned,
            'Updated "[redacted]", [redacted], [redacted], [redacted], [redacted], [redacted], '
            "[redacted], [redacted], [redacted], [redacted], [redacted], [redacted], "
            "[redacted], [redacted], [redacted], and [redacted]. "
            "Keep https://example.com/review?next=/docs/guide, "
            "https://example.com/review?a=1;b=2&next=/docs/guide, "
            "https://example.com/share#code=[redacted], and 3/4. "
            "Updated [redacted] and main.tex. "
            "Checked [redacted] and main.tex. "
            "Checked [redacted] and 3/4. "
            "Moved [redacted] and/or [redacted].",
        )


class DoctorTests(unittest.TestCase):
    def test_reports_missing_compiler_and_an_unsupported_node(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            node = root / "node"
            node.write_text("#!/bin/sh\necho v23.10.0\n", encoding="utf-8")
            node.chmod(0o755)
            env = dict(os.environ, PATH=temporary)
            result = subprocess.run([sys.executable, str(CLI), "doctor"], cwd=root, env=env,
                                    capture_output=True, text=True, check=True, timeout=30)
            for expected in ("Fineleaf environment", "v23.10.0", "Node.js 24 or later", "Python", "PyMuPDF",
                             "latexmk: missing", "Tectonic or TinyTeX", "xu-cheng/latex-action", "Overleaf Git sync"):
                self.assertIn(expected, result.stdout)
            self.assertFalse((root / ".env").exists())

    def test_reports_detected_binaries_as_json(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name, version in (("node", "v24.0.0"), ("tectonic", "Tectonic 0.15.0"), ("docker", "Docker 28.0.0"),
                                  ("latexml_oxide", "latexml_oxide 0.8.0")):
                path = root / name
                path.write_text(f"#!/bin/sh\necho '{version}'\n", encoding="utf-8")
                path.chmod(0o755)
            result = subprocess.run([sys.executable, str(CLI), "doctor", "--json"], cwd=root,
                                    env=dict(os.environ, PATH=temporary, FINELEAF_LATEXML_BIN=""),
                                    capture_output=True, text=True,
                                    check=True, timeout=30)
            report = json.loads(result.stdout)
            self.assertEqual(result.stderr, "")
            self.assertEqual(report["node"], {"path": str(root / "node"), "version": "v24.0.0", "supported": True})
            self.assertEqual(report["python"]["path"], sys.executable)
            self.assertEqual(report["pymupdf"]["available"], pymupdf is not None)
            self.assertEqual(report["compilers"]["tectonic"]["version"], "Tectonic 0.15.0")
            self.assertIsNone(report["compilers"]["pdflatex"]["path"])
            self.assertEqual(report["docker"]["version"], "Docker 28.0.0")
            self.assertEqual(report["latexml_oxide"], {"path": str(root / "latexml_oxide"),
                                                       "version": "latexml_oxide 0.8.0",
                                                       "recommended_install": None})
            self.assertEqual(report["compilation_options"], [])


@unittest.skipUnless(NODE, "Node is required")
class CLITests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.env = {key: value for key, value in os.environ.items()
                    if not key.startswith(("AUTH_", "FINELEAF_", "SYNC_"))}
        self.env.update(HOST="127.0.0.1", PORT="0")
        self.tex = self.root / "fixture.tex"
        self.tex.write_text(r"""
\documentclass{article}
\title{CLI Integration Fixture}
\author{A. Author}
\begin{document}
\maketitle
\section{Overview}
A complete first paragraph exercises publication through the combined command line tool.
\end{document}
""", encoding="utf-8")

    def run_cli(self, *args, success=True):
        result = subprocess.run([sys.executable, str(CLI), *map(str, args)],
                                cwd=self.root, env=self.env, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode == 0, success, result.stderr + result.stdout)
        return result

    def start(self, mode, figures=None):
        env = dict(self.env, AUTH_MODE=mode, FINELEAF_DB_PATH=str(self.root / "test.db"),
                   FINELEAF_PAPER_DATA=str(self.root / "unseeded.json"))
        if figures:
            env["FINELEAF_FIGURES_DIR"] = str(figures)
        process = subprocess.Popen([NODE, str(ROOT / "src/adapters/node.mjs")],
                                   env=env, cwd=self.root, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(self.stop, process)
        read, _, _ = select.select([process.stdout], [], [], 4)
        self.assertTrue(read, "Server did not report a listen address")
        line = process.stdout.readline().decode("utf-8")
        self.assertTrue(line.startswith("Fineleaf listening at "), line)
        self.url = line.split()[3]
        # Supply the URL through .env so the CLI tests automatic loading.
        with (self.root / ".env").open("a", encoding="utf-8") as file:
            file.write(f"\nFINELEAF_URL={self.url}\n")
        return line

    @staticmethod
    def stop(process):
        if process.poll() is None:
            process.terminate()
        try:
            process.communicate(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate(timeout=3)

    def read_api(self, path):
        request = urllib.request.Request(self.url + path, headers={"X-Sync-Key": self.env["SYNC_API_KEY"]})
        with urllib.request.urlopen(request, timeout=4) as response:
            return json.load(response)

    def test_init_build_and_repeated_init_preserve_local_config(self):
        init = self.run_cli("init", "--tex", self.tex)
        self.assertIn("LaTeX:", init.stdout)
        self.assertIn("PyMuPDF:", init.stdout)
        env = self.root / ".env"
        config = self.root / "paper.config.json"
        original = env.read_text()
        self.assertRegex(original, r"SYNC_API_KEY=\S{24,}")
        settings = dict(line.split("=", 1) for line in original.splitlines() if line and not line.startswith("#"))
        codes = [settings[f"AUTH_PASSCODE_{role}"] for role in ("OWNER", "AUTHOR", "REVIEWER")]
        self.assertEqual(len(set(codes)), 3)
        self.assertTrue(all(len(code) >= 24 for code in codes))
        self.assertRegex(settings["AUTH_TOKEN_SECRET"], r"^[0-9a-f]{64}$")
        for key in ("AUTH_INVITE_AUTHOR", "AUTH_INVITE_REVIEWER", "AUTH_DEFAULT_USER"):
            self.assertEqual(settings[key], "")
        self.assertEqual(stat.S_IMODE(env.stat().st_mode), 0o600)
        self.assertEqual(json.loads(config.read_text())["tex"], self.tex.name)
        self.run_cli("init", "--tex", self.root / "different.tex")
        self.assertEqual(env.read_text(), original)
        self.assertEqual(json.loads(config.read_text())["tex"], self.tex.name)
        self.run_cli("--config", config, "build")
        paper = json.loads((self.root / "public/paper_data.json").read_text())
        self.assertEqual(paper["title"], "CLI Integration Fixture")
        self.assertEqual([b["type"] for b in paper["blocks"]], ["section", "paragraph"])

    @unittest.skipUnless(pymupdf, "PyMuPDF required")
    def test_build_push_pull_reply_pdf_and_snapshot_against_live_node(self):
        compiled = self.root / "fixture.pdf"
        with pymupdf.open() as doc:
            page = doc.new_page(width=600, height=700)
            page.insert_text((60, 95), "1 Overview", fontsize=14)
            page.insert_text((60, 120),
                             "A complete first paragraph exercises publication through the combined command line tool.",
                             fontsize=10)
            doc.save(compiled)
        self.run_cli("init", "--tex", self.tex, "--pdf", compiled)
        env = self.root / ".env"
        self.env["SYNC_API_KEY"] = "cli-fixture-sync-key"
        env.write_text("AUTH_MODE=none\nFINELEAF_AGENT_NAME='Fixture Agent'\nFINELEAF_URL=http://127.0.0.1:1\n",
                       encoding="utf-8")
        figures = self.root / "dynamic-figures"
        figures.mkdir()
        svg = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3"/>'
        (figures / "fixture.svg").write_text(svg, encoding="utf-8")
        self.start("none", figures)
        guest = urllib.request.Request(self.url + "/api/auth/guest", method="POST")
        with urllib.request.urlopen(guest, timeout=4) as response:
            session = json.load(response)
            self.assertEqual(session["currentUser"], "Author")
            self.assertEqual(session["currentRole"], "owner")
        with urllib.request.urlopen(self.url + "/figures/fixture.svg", timeout=4) as response:
            self.assertEqual(response.headers.get_content_type(), "image/svg+xml")
            self.assertEqual(response.read().decode(), svg)
        self.run_cli("build", "--pdf", compiled, "--parser", "builtin")
        mapping = json.loads((self.root / "data/pdf_map.json").read_text())
        self.assertEqual(len(mapping["blocks"]), 2)
        self.run_cli("push-paper", "--parser", "builtin")
        seed = self.root / "comments.json"
        seed.write_text(json.dumps([{"id": "fixture-comment", "blockId": "p-sec-1-1",
                                     "quote": "A complete first paragraph", "comment": "Consider a revision"}]))
        self.run_cli("push-comments", seed)
        self.run_cli("reply", "fixture-comment", "--text", "A reply", "--suggestion", "A revised opening")
        self.run_cli("pull")
        status = json.loads((self.root / "data/live_pull.json").read_text())
        self.assertEqual(len(status["comments"]), 1)
        self.assertEqual(status["comments"][0]["replies"][0]["author"]["name"], "Fixture Agent")
        self.run_cli("push-pdf", compiled, "--map", self.root / "data/pdf_map.json")
        self.assertEqual(len(self.read_api("/api/pdf/map")["blocks"]), 2)
        snapshot = self.root / "backup.json"
        self.run_cli("db-export", snapshot)
        self.assertEqual(stat.S_IMODE(snapshot.stat().st_mode), 0o600)
        self.assertEqual(json.loads(snapshot.read_text())["schemaVersion"], 2)
        self.run_cli("push-paper", "--apply", "fixture-comment")
        self.assertEqual(self.read_api("/api/state")["comments"], [])
        self.run_cli("db-import", snapshot)
        self.assertEqual(self.read_api("/api/state")["comments"], status["comments"])

    def test_account_management_against_live_node(self):
        key = "cli-fixture-api-key"
        (self.root / ".env").write_text(f"AUTH_MODE=accounts\nSYNC_API_KEY={key}\n", encoding="utf-8")
        line = self.start("accounts")
        self.assertNotIn(key, line)
        self.run_cli("user", "add", "--username", "Local Editor", "--role", "owner",
                     "--email", "local@example.org", "--password", "initial-password")
        self.run_cli("user", "add", "--username", "Second Editor", "--role", "reviewer",
                     "--password", "second-password")
        self.assertIn("Second Editor (author)", self.run_cli("user", "role", "Second Editor", "author").stdout)
        self.assertIn("ERR_OWNER_EXISTS", self.run_cli("user", "role", "Second Editor", "owner", success=False).stderr)
        self.run_cli("user", "passwd", "local@example.org", "--password", "updated-password")
        data = json.dumps({"identifier": "Local Editor", "password": "updated-password"}).encode()
        with urllib.request.urlopen(self.url + "/api/auth/login", data=data, timeout=4) as response:
            self.assertEqual(json.load(response)["currentRole"], "owner")
        self.assertIn("ERR_OWNER_REQUIRED", self.run_cli("user", "delete", "Local Editor", success=False).stderr)
        self.assertIn("Second Editor (owner)", self.run_cli("user", "transfer-owner", "Second Editor").stdout)
        listing = self.run_cli("user", "list").stdout
        self.assertIn("Local Editor\tlocal@example.org\tauthor", listing)
        self.assertIn("Second Editor\t\towner", listing)
        with urllib.request.urlopen(self.url + "/api/auth/login", data=data, timeout=4) as response:
            self.assertEqual(json.load(response)["currentRole"], "author")
        self.run_cli("user", "delete", "Local Editor")
        failure = self.run_cli("user", "delete", "Local Editor", success=False)
        self.assertIn("unambiguous account", failure.stderr)

    def install_fake_runner(self, runner):
        binary = self.root / runner
        binary.write_text("#!" + sys.executable + "\n" + FAKE_RUNNER, encoding="utf-8")
        binary.chmod(0o700)

    def start_watcher_workspace(self, runner):
        self.install_fake_runner(runner)
        env_path = str(self.root) + os.pathsep + os.environ.get("PATH", "")
        self.events_path = self.root / "runner_events.jsonl"
        self.env.update(SYNC_API_KEY="fixture-private-key", PATH=env_path, FAKE_WATCH_EVENTS=str(self.events_path))
        self.start("none")
        self.owner_token = self.post_api("/api/auth/guest", {"username": "Watcher Owner"})["token"]

    def post_api(self, path, body, token=None):
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        request = urllib.request.Request(self.url + path, data=json.dumps(body).encode(), headers=headers)
        with urllib.request.urlopen(request, timeout=4) as response:
            return json.load(response)

    def queue_flush(self, note):
        return self.post_api("/api/flushes", {"note": note}, self.owner_token)["flush"]

    def runner_events(self):
        return [json.loads(line) for line in self.events_path.read_text().splitlines()]

    def watch_data(self):
        return watch.watch_directory(self.root / "paper.config.json", self.env.get("FINELEAF_URL", self.url))

    def context(self):
        return json.loads((self.watch_data() / "watch_state.json").read_text())

    def test_watch_codex_sessions_rotate_and_bootstrap_private_memory(self):
        self.start_watcher_workspace("codex")
        self.run_cli("watch", "--once")
        self.assertFalse(self.events_path.exists())
        options = ("watch", "--once", "--max-turns", "2", "--config", "paper.config.json")
        for note in ["First edit", "Second edit", "Rotate session", "Use fresh session"]:
            flush = self.queue_flush(note)
            self.run_cli(*options, *(("--fresh",) if note == "Use fresh session" else ()))
            result = self.read_api("/api/state")["lastFlush"]
            self.assertEqual(result["id"], flush["id"])
            self.assertEqual(result["status"], "completed")
            self.assertEqual(result["summary"], "Applied accepted edits and replied to open threads.")
        first, second, rotated, fresh = self.runner_events()
        self.assertEqual(first["args"][:2], ["exec", "--json"])
        self.assertEqual(second["args"][:3], ["exec", "resume", "codex-session-1"])
        self.assertEqual(rotated["args"][:2], first["args"][:2])
        self.assertEqual(fresh["args"][:2], first["args"][:2])
        self.assertIn('approval_policy="never"', second["args"])
        self.assertIn("sandbox_workspace_write.network_access=true", second["args"])
        self.assertIn("AGENTS.md", first["prompt"])
        self.assertIn("Second edit", second["prompt"])
        self.assertNotIn("Recent watcher history", second["prompt"])
        self.assertIn("Applied accepted edits", rotated["prompt"])
        self.assertIn("Recent watcher history", fresh["prompt"])
        self.assertEqual(self.context()["session_id"], "codex-session-4")
        self.assertEqual(self.context()["turn_count"], 1)
        private_files = [self.watch_data() / "watch_state.json", self.watch_data() / "watch_memory.md",
                         self.root / "data/live_pull.json", self.watch_data().parent / "watch.lock"]
        for path in private_files:
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)

    def test_watch_claude_retries_an_expired_session_once_and_reports_failure(self):
        self.start_watcher_workspace("claude")
        self.queue_flush("Bootstrap Claude")
        self.run_cli("watch", "--runner", "claude", "--once")
        self.env["FAKE_EXPIRED"] = "true"
        self.queue_flush("Resume Claude")
        self.run_cli("watch", "--runner", "claude", "--once")
        first, expired, retry = self.runner_events()
        self.assertEqual(first["args"], ["-p", "--output-format", "json"])
        self.assertEqual(expired["args"], ["-p", "--resume", "claude-session-1", "--output-format", "json"])
        self.assertEqual(retry["args"], first["args"])
        self.assertIn("Resume Claude", expired["prompt"])
        self.assertNotIn("Resume Claude", " ".join(expired["args"]))
        self.assertIn("Applied accepted edits", retry["prompt"])
        self.assertEqual(self.context()["session_id"], "claude-session-3")

        self.env["FAKE_FAILURE"] = "true"
        flush = self.queue_flush("Retry should fail")
        self.run_cli("watch", "--runner", "claude", "--once")
        self.assertEqual(len(self.runner_events()), 5)
        failed = self.read_api("/api/state")["lastFlush"]
        self.assertEqual((failed["id"], failed["status"]), (flush["id"], "failed"))
        self.assertIn("status 7", failed["summary"])
        memory = (self.watch_data() / "watch_memory.md").read_text()
        self.assertIn("failed, exit 7", memory)
        self.assertNotIn(self.env["SYNC_API_KEY"], memory)

    def test_watch_custom_expands_arguments_safely_and_supports_session_ids(self):
        self.start_watcher_workspace("custom-runner")
        pull = self.root / "request files" / "pull $(touch WATCH_INJECTED).json"
        cmd = shlex.join(["custom-runner", "{prompt_file}", "{pull_file}", "{flush_id}",
                          "{session_id}", "memory={memory_file}"])
        switches = ("watch", "--runner", "custom", "--cmd", cmd, "--once", "--pull-out", pull)
        first = self.queue_flush("Use a custom runner")
        self.run_cli(*switches)
        second = self.queue_flush("Use its session")
        self.run_cli(*switches)
        initial, resumed = self.runner_events()
        self.assertEqual(initial["args"][1:4], [str(pull), first["id"], ""])
        self.assertEqual(resumed["args"][1:4], [str(pull), second["id"], "custom-runner-session-1"])
        self.assertEqual(resumed["args"][-1], "memory=" + str(self.watch_data() / "watch_memory.md"))
        self.assertEqual(resumed["prompt_mode"], 0o600)
        self.assertFalse(Path(resumed["args"][0]).exists())
        self.assertFalse((self.root / "WATCH_INJECTED").exists())
        self.assertEqual(json.loads(pull.read_text())["activeFlush"]["id"], second["id"])
        summary = self.read_api("/api/state")["lastFlush"]["summary"]
        self.assertTrue(summary.endswith("[redacted]"))
        self.assertNotIn(self.env["SYNC_API_KEY"], summary)

    def test_watch_sigterm_finishes_the_current_flush_then_exits(self):
        self.start_watcher_workspace("codex")
        release = self.root / "finish-run"
        self.env["FAKE_WATCH_RELEASE"] = str(release)
        flush = self.queue_flush("Finish this request before shutdown")
        process = subprocess.Popen([sys.executable, str(CLI), "watch", "--interval", "0.05"],
                                   cwd=self.root, env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(self.stop, process)
        deadline = time.monotonic() + 5
        while not self.events_path.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertTrue(self.events_path.exists())
        self.assertIn("already running", self.run_cli("watch", "--once", success=False).stderr)
        process.terminate()
        self.assertEqual(self.read_api("/api/state")["activeFlush"]["status"], "running")
        release.touch()
        stdout, stderr = process.communicate(timeout=5)
        self.assertEqual(process.returncode, 0, stderr)
        self.assertIn(b"completed", stdout)
        self.assertEqual(self.read_api("/api/state")["lastFlush"]["id"], flush["id"])
        self.assertEqual(self.context()["turn_count"], 1)

    def test_watch_resumes_the_same_claim_after_the_response_is_lost(self):
        self.start_watcher_workspace("codex")
        flush = self.queue_flush("Publish exactly once")
        upstream = self.url
        attempts = []

        class Proxy(BaseHTTPRequestHandler):
            def forward(self):
                length = int(self.headers.get("Content-Length", 0))
                body = self.rfile.read(length) if length else None
                headers = {key: value for key, value in self.headers.items() if key.lower() != "host"}
                request = urllib.request.Request(upstream + self.path, data=body, headers=headers, method=self.command)
                with urllib.request.urlopen(request, timeout=4) as response:
                    status, payload = response.status, response.read()
                if self.path == "/api/sync/flushes/claim":
                    attempts.append(json.loads(body)["attempt"])
                    if len(attempts) == 1:
                        self.close_connection = True
                        self.connection.shutdown(socket.SHUT_RDWR)
                        return
                self.send_response(status)
                self.end_headers()
                self.wfile.write(payload)

            do_GET = do_POST = forward

            def log_message(self, *args):
                pass

        with ThreadingHTTPServer(("127.0.0.1", 0), Proxy) as proxy:
            thread = Thread(target=proxy.serve_forever)
            thread.start()
            try:
                self.env["FINELEAF_URL"] = f"http://127.0.0.1:{proxy.server_port}"
                self.run_cli("watch", "--once", success=False)
                pending = self.watch_data() / "watch_pending.json"
                self.assertEqual(stat.S_IMODE(pending.stat().st_mode), 0o600)
                self.assertEqual(json.loads(pending.read_text()), {"attempt": attempts[0]})
                self.assertEqual(self.read_api("/api/state")["activeFlush"]["status"], "running")
                self.assertFalse(self.events_path.exists())
                self.env["FINELEAF_AGENT_NAME"] = "Renamed Agent"
                self.run_cli("watch", "--once")
                self.assertEqual(attempts, [attempts[0], attempts[0]])
                self.assertFalse(pending.exists())
            finally:
                proxy.shutdown()
                thread.join()
        self.assertEqual(len(self.runner_events()), 1)
        self.assertEqual(self.read_api("/api/state")["lastFlush"]["id"], flush["id"])

    def test_watch_recovers_an_interrupted_runner_without_replaying_it(self):
        self.start_watcher_workspace("codex")
        self.queue_flush("Check local changes after interruption")
        claim = self.post_api("/api/sync/flushes/claim", {}, self.owner_token)["flush"]
        pending = self.watch_data() / "watch_pending.json"
        watch.write_json(pending, {"claim": {key: claim[key] for key in ("id", "claimedAt")}}, private=True)
        self.run_cli("watch", "--once")
        self.assertFalse(self.events_path.exists())
        self.assertFalse(pending.exists())
        self.assertEqual(self.read_api("/api/state")["lastFlush"]["status"], "failed")

    def test_watch_keeps_the_workspace_locked_while_an_orphaned_runner_finishes(self):
        self.start_watcher_workspace("codex")
        release = self.root / "finish-orphan"
        side_effect = self.root / "orphan reply.txt"
        self.env.update(FAKE_WATCH_RELEASE=str(release), FAKE_SIDE_EFFECT=str(side_effect))
        flush = self.queue_flush("Finish without a watcher")
        process = subprocess.Popen([sys.executable, str(CLI), "watch", "--once"],
                                   cwd=self.root, env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(self.stop, process)
        self.addCleanup(release.touch)
        deadline = time.monotonic() + 5
        while not self.events_path.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertTrue(self.events_path.exists())
        process.kill()
        process.communicate(timeout=5)

        self.assertIn("already running", self.run_cli("watch", "--once", success=False).stderr)
        self.assertEqual(self.read_api("/api/state")["activeFlush"]["id"], flush["id"])
        self.assertFalse(side_effect.exists())
        release.touch()

        deadline = time.monotonic() + 5
        while True:
            try:
                with watch.workspace_lock(self.watch_data().parent / "watch.lock"):
                    break
            except ValueError:
                if time.monotonic() >= deadline:
                    self.fail("The runner did not release the watcher lock")
                time.sleep(0.02)
        self.run_cli("watch", "--once")
        self.assertEqual(side_effect.read_text().splitlines(), ["Sent one reply"])
        self.assertEqual(len(self.runner_events()), 1)
        self.assertEqual(self.read_api("/api/state")["lastFlush"]["status"], "failed")

    def test_watch_reports_a_resumed_run_that_started_work_without_replaying_it(self):
        self.start_watcher_workspace("codex")
        self.queue_flush("Start a Codex session")
        self.run_cli("watch", "--once")
        side_effect = self.root / "reply log.txt"
        diagnostic = self.root / "resume_diagnostic.txt"
        self.env["FAKE_SIDE_EFFECT"] = str(side_effect)
        self.env["FAKE_DIAGNOSTIC"] = str(diagnostic)
        self.queue_flush("Post a reply")
        self.run_cli("watch", "--once")
        events = self.runner_events()
        self.assertEqual(len(events), 2)
        self.assertTrue(events[1]["resumed"])
        self.assertEqual(events[1]["args"][:3], ["exec", "resume", "codex-session-1"])
        self.assertIn("no rollout found for thread id codex-session-1", diagnostic.read_text(encoding="utf-8"))
        self.assertEqual(side_effect.read_text().splitlines(), ["Sent one reply"])
        self.assertEqual(self.read_api("/api/state")["lastFlush"]["status"], "failed")

    def test_gitignore_covers_root_and_nested_watcher_directories(self):
        for candidate in (
            "data/live_pull.json",
            "examples/paper/data/live_pull.json",
            "data/watch/hash/watch_memory.md",
            "examples/paper/data/watch/hash/watch_memory.md",
            "data/watch_state.json",
            "examples/paper/data/watch_state.json",
        ):
            with self.subTest(candidate=candidate):
                result = subprocess.run(["git", "check-ignore", "--no-index", "--quiet", candidate], cwd=ROOT)
                self.assertEqual(result.returncode, 0, candidate)

    def test_watch_requires_a_terminal_event_from_native_runners(self):
        self.start_watcher_workspace("codex")
        self.install_fake_runner("claude")
        self.env["FAKE_TRUNCATED"] = "true"
        for runner in ["codex", "claude"]:
            with self.subTest(runner=runner):
                flush = self.queue_flush("Return a truncated result")
                self.run_cli("watch", "--runner", runner, "--once")
                last = self.read_api("/api/state")["lastFlush"]
                self.assertEqual((last["id"], last["status"]), (flush["id"], "failed"))
                self.assertEqual(last["summary"], "The local runner did not report a completed turn.")

    def test_watch_reads_the_result_after_oversized_runner_logs(self):
        self.start_watcher_workspace("codex")
        self.env["FAKE_VERBOSE"] = "true"
        self.queue_flush("Run with verbose tool output")
        self.run_cli("watch", "--once")
        last = self.read_api("/api/state")["lastFlush"]
        self.assertEqual(last["status"], "completed")
        self.assertIn("Applied accepted edits", last["summary"])

    def test_watch_redacts_local_paths_in_completion_receipts(self):
        self.start_watcher_workspace("codex")
        spaced = self.root / "paper workspace"
        spaced.mkdir()
        config = spaced / "paper.config.json"
        config.write_text(json.dumps({"tex": "fixture.tex"}), encoding="utf-8")
        quoted = spaced / "Private Drafts" / "main.tex"
        spaced_file = spaced / "Research and Development Team Project Files" / "results for private client.tex"
        self.env["FAKE_SUMMARY"] = (
            f'Updated "{quoted}", {spaced_file}, '
            "/home/example/Research and Development Team Project Files/results for private client.tex, "
            "C:/Users/alice/paper/main.tex, and https://example.com/review?a=1;b=2&next=/docs/guide."
        )
        flush = self.queue_flush("Redact local paths")
        self.run_cli("watch", "--once", "--config", config)
        last = self.read_api("/api/state")["lastFlush"]
        self.assertEqual((last["id"], last["status"]), (flush["id"], "completed"))
        self.assertEqual(
            last["summary"],
            'Updated "[redacted]", [redacted], [redacted], [redacted], and '
            "https://example.com/review?a=1;b=2&next=/docs/guide.",
        )
        memory_dir = watch.watch_directory(config.resolve(), self.url)
        memory = (memory_dir / "watch_memory.md").read_text(encoding="utf-8")
        self.assertNotIn("Research and Development", memory)
        self.assertNotIn("Team Project Files", memory)
        self.assertNotIn("results for private client.tex", memory)
        self.assertNotIn("private client.tex", memory)
        self.assertNotIn("copy.tex", memory)
        self.assertNotIn("/home/example/private-paper", memory)
        self.assertNotIn(str(self.root), memory)

    def test_cli_requires_an_explicit_sync_key_or_token(self):
        result = self.run_cli("pull", success=False)
        self.assertIn("Set SYNC_API_KEY or FINELEAF_TOKEN", result.stderr)
