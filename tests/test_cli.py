import json
import os
from pathlib import Path
import select
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
import urllib.request

try:
    import pymupdf
except ImportError:
    pymupdf = None

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "src/cli/fineleaf.py"
NODE = shutil.which("node")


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
        self.assertEqual(json.loads(snapshot.read_text())["schemaVersion"], 1)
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

    def test_cli_requires_an_explicit_sync_key_or_token(self):
        result = self.run_cli("pull", success=False)
        self.assertIn("Set SYNC_API_KEY or FINELEAF_TOKEN", result.stderr)
