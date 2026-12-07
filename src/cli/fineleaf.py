#!/usr/bin/env python3
"""Build a Fineleaf paper and synchronize it with a review server."""
import argparse
import base64
import getpass
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

import latexml_adapter
import watch
from latex_parser import add_build_flags, build as build_builtin, load_config, write_json


ROOT = Path(__file__).resolve().parents[2]
TEX_COMPILERS = ("latexmk", "pdflatex", "xelatex", "lualatex", "tectonic")
PARSERS = ("auto", "latexml", "builtin")
ROLES = tuple(json.loads((ROOT / "src" / "core" / "roles.json").read_text(encoding="utf-8")))


def detect_environment():
    def binary(path):
        version = None
        if path:
            try:
                result = subprocess.run([path, "--version"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                        text=True, errors="replace", timeout=3)
                if result.returncode == 0:
                    version = next((line.strip() for line in result.stdout.splitlines() if line.strip()), None)
            except (OSError, subprocess.TimeoutExpired):
                pass
        return {"path": path, "version": version}

    node = binary(shutil.which("node"))
    major = re.match(r"v?(\d+)\.", node["version"] or "")
    node["supported"] = bool(major and int(major[1]) >= 24)
    try:
        import pymupdf
    except (ImportError, OSError):
        pymupdf = None

    compilers = {name: binary(shutil.which(name)) for name in TEX_COMPILERS}
    docker = binary(shutil.which("docker"))
    latexml = binary(latexml_adapter.find_binary())
    latexml["recommended_install"] = None if latexml["path"] else latexml_adapter.install_recommendation()
    options = []
    if not any(compiler["path"] for compiler in compilers.values()):
        options.extend(("Install Tectonic or TinyTeX", "Compile in GitHub Actions with xu-cheng/latex-action",
                        "Compile through Overleaf Git sync"))
        if docker["path"]:
            options.append("Compile in Docker with texlive/texlive")

    return {
        "node": node,
        "python": {"path": sys.executable, "version": sys.version.split()[0]},
        "pymupdf": {"available": pymupdf is not None, "version": getattr(pymupdf, "VersionBind", None)},
        "compilers": compilers,
        "docker": docker,
        "latexml_oxide": latexml,
        "compilation_options": options,
    }


def pymupdf_status(environment):
    pymupdf = environment["pymupdf"]
    return f"available ({pymupdf['version'] or 'unknown version'})" if pymupdf["available"] else "install PyMuPDF for PDF mapping"


def doctor(environment, as_json):
    if as_json:
        print(json.dumps(environment, indent=2))
        return
    print("Fineleaf environment")
    for name, binary in (("Node.js", environment["node"]), ("Python", environment["python"]),
                         ("LaTeXML-oxide", environment["latexml_oxide"]),
                         *environment["compilers"].items(), ("Docker", environment["docker"])):
        if not binary["path"]:
            print(f"  - {name}: missing")
        else:
            print(f"  - {name}: {binary['path']} ({binary['version'] or 'version unavailable'})")
        if name == "Node.js" and not binary["supported"]:
            print("    Fineleaf's local server requires Node.js 24 or later.")
    if command := environment["latexml_oxide"]["recommended_install"]:
        print(f"  Optional LaTeXML-oxide installation: {command}")
    print(f"  - PyMuPDF: {pymupdf_status(environment)}")
    if environment["compilation_options"]:
        print("Local LaTeX compiler missing. Compilation options:")
        for option in environment["compilation_options"]:
            print(f"  - {option}")


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def load_env(path):
    if not path.is_file():
        return
    values = {}
    for raw in path.read_text(encoding="utf-8-sig").splitlines():
        line = raw.strip().removeprefix("export ").strip()
        key, sep, value = line.partition("=")
        if not sep or not key.strip().isidentifier():
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
            value = value[1:-1]
        else:
            value = value.partition(" #")[0].strip()
        values[key.strip()] = value
    for key, value in values.items():
        os.environ.setdefault(key, value)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class Client:
    def __init__(self):
        env = os.environ
        self.url = (env.get("FINELEAF_URL") or "http://127.0.0.1:3456").rstrip("/")
        url = urllib.parse.urlsplit(self.url)
        if not url.hostname or url.username or url.password or url.query or url.fragment or not (
            url.scheme in {"https", "http"}
        ):
            raise ValueError("FINELEAF_URL must be an HTTP or HTTPS URL without credentials, query, or fragment")
        actor = env.get("FINELEAF_AGENT_NAME") or "Fineleaf Sync"
        self.headers = {"User-Agent": "Fineleaf CLI/0.1", "Accept": "application/json",
                        "Content-Type": "application/json"}
        sync_key = env.get("SYNC_API_KEY")
        token = env.get("FINELEAF_TOKEN")
        if sync_key:
            self.headers["X-Sync-Key"] = sync_key
            # HTTP header field values are Latin-1.
            self.headers["X-Sync-Actor"] = actor.encode("latin-1", errors="replace").decode("latin-1")
        elif token:
            self.headers["Authorization"] = "Bearer " + token
        else:
            raise ValueError("Set SYNC_API_KEY or FINELEAF_TOKEN to connect to Fineleaf")
        self.opener = urllib.request.build_opener(NoRedirect())

    def request(self, path, body=None, method=None, include_headers=False):
        data = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode() if body is not None else None
        request = urllib.request.Request(self.url + path, data=data, headers=self.headers, method=method)
        try:
            with self.opener.open(request, timeout=60) as response:
                result = json.load(response)
                return (result, response.headers) if include_headers else result
        except urllib.error.HTTPError as error:
            try:
                response = json.load(error)
                message = response.get("error", error.reason)
                code = response.get("code")
            except (ValueError, AttributeError):
                message, code = error.reason, None
            raise ValueError(f"HTTP {error.code}: {message}" + (f" ({code})" if code else "")) from error


def init(config_path, tex, pdf):
    config = read_json(ROOT / "paper.config.example.json")
    if tex:
        config["tex"] = os.path.relpath(tex.resolve(), config_path.parent)
    if pdf:
        config["pdf"] = os.path.relpath(pdf.resolve(), config_path.parent)
    if not config_path.exists():
        write_json(config_path, config)
        print(f"Created {config_path}")
    env_path = config_path.parent / ".env"
    if not env_path.exists():
        template = (ROOT / ".env.example").read_text(encoding="utf-8")
        values = {f"AUTH_PASSCODE_{role.upper()}": secrets.token_urlsafe(18) for role in ROLES}
        values.update(AUTH_TOKEN_SECRET=secrets.token_hex(32), SYNC_API_KEY=secrets.token_urlsafe(32))
        fd = os.open(env_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            for line in template.splitlines():
                key = line.partition("=")[0]
                file.write((key + "=" + values[key] if key in values else line) + "\n")
        print(f"Created {env_path}")


def map_pdf(path, paper, layout):
    try:
        from pdf_map import build_map
    except ImportError as error:
        raise ValueError("Install PyMuPDF to map a PDF") from error
    data = path.read_bytes()
    mapping = build_map(data, paper, layout)
    for warning in mapping["unmatched"]:
        print(f"{warning['id']}: {warning['reason']}", file=sys.stderr)
    return data, mapping


def build_paper(config):
    parser = config.get("parser", "auto")
    if parser not in PARSERS:
        raise ValueError("Set parser to auto, latexml or builtin")
    binary = latexml_adapter.find_binary() if parser != "builtin" else None
    if parser == "latexml" and not binary:
        raise ValueError("latexml_oxide was not found. Install it or select --parser builtin.\n"
                         + latexml_adapter.install_recommendation())
    paper, warnings = latexml_adapter.build(config, binary) if binary else build_builtin(config)
    for warning in warnings:
        print(warning, file=sys.stderr)
    return paper


def password_for(args):
    return args.password or getpass.getpass("Password: ")


def user_command(args, client):
    path = "/api/admin/users"
    if args.action == "list":
        for user in client.request(path)["users"]:
            print(f"{user['id']}\t{user['username']}\t{user['email'] or ''}\t{user['role']}")
        return
    if args.action == "add":
        result = client.request(path, {"username": args.username, "email": args.email,
                                       "password": password_for(args), "role": args.role})
    else:
        users = client.request(path)["users"]
        matches = [u for u in users if args.identifier == u["id"] or args.identifier.casefold() in
                   (u["username"].casefold(), (u["email"] or "").casefold())]
        if len(matches) != 1:
            raise ValueError("Use an unambiguous account ID, username, or email")
        user = matches[0]
        path += "/" + urllib.parse.quote(user["id"], safe="")
        if args.action == "delete":
            client.request(path, method="DELETE")
            print(f"Deleted account {user['username']}")
            return
        if args.action == "passwd":
            changes = {"password": password_for(args)}
        elif args.action == "role":
            changes = {"role": args.role}
        else:
            changes = {"transferOwner": True}
        result = client.request(path, changes, "PATCH")
    user = result["user"]
    print(f"{user['username']} ({user['role']}) · {user['id']}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, help="paper config (default: ./paper.config.json)")
    commands = parser.add_subparsers(dest="command", required=True)
    doctor_parser = commands.add_parser("doctor", help="check local runtimes and compilation tools")
    doctor_parser.add_argument("--json", action="store_true", help="output machine-readable environment details")
    init_parser = commands.add_parser("init", help="create a local config and .env")
    init_parser.add_argument("--config", type=Path, default=argparse.SUPPRESS)
    init_parser.add_argument("--tex", type=Path)
    init_parser.add_argument("--pdf", type=Path)
    build_parser = commands.add_parser("build", help="parse LaTeX and optionally map the PDF")
    add_build_flags(build_parser, config_default=argparse.SUPPRESS)
    build_parser.add_argument("--pdf", type=lambda value: Path(value).expanduser().resolve())
    build_parser.add_argument("--layout", choices=["auto", "single", "double"], default="auto")
    pull = commands.add_parser("pull", help="download the current review state")
    pull.add_argument("--out", type=Path, default=Path("data/live_pull.json"))
    watch.add_arguments(commands.add_parser("watch", help="run a local agent when the owner queues a flush"))
    push = commands.add_parser("push-paper", help="publish a paper and archive applied threads")
    push.add_argument("--apply", default="", metavar="ID1,ID2")
    push.add_argument("--paper", type=Path, help="publish prebuilt JSON instead of rebuilding")
    for command in (build_parser, push):
        command.add_argument("--parser", choices=PARSERS, help="override the manuscript parser")
    pdf = commands.add_parser("push-pdf", help="map and publish a compiled PDF")
    pdf.add_argument("path", nargs="?", type=Path)
    pdf.add_argument("--layout", choices=["auto", "single", "double"], default="auto")
    pdf.add_argument("--map", type=Path, help="use a previously built map")
    commands.add_parser("push-comments", help="publish review comments").add_argument("file", type=Path)
    reply = commands.add_parser("reply", help="reply to a thread as a review agent")
    reply.add_argument("comment_id")
    reply.add_argument("--text", required=True)
    reply.add_argument("--suggestion", default="")
    users = commands.add_parser("user", help="manage accounts").add_subparsers(dest="action", required=True)
    users.add_parser("list")
    add = users.add_parser("add")
    add.add_argument("--username", required=True)
    add.add_argument("--email")
    add.add_argument("--password", help="omit to enter the password interactively")
    add.add_argument("--role", choices=ROLES, default="reviewer")
    passwd = users.add_parser("passwd")
    passwd.add_argument("identifier")
    passwd.add_argument("--password", help="omit to enter the password interactively")
    role = users.add_parser("role")
    role.add_argument("identifier")
    role.add_argument("role", choices=ROLES)
    users.add_parser("transfer-owner").add_argument("identifier")
    users.add_parser("delete").add_argument("identifier")
    commands.add_parser("db-export", help="export a portable review database snapshot").add_argument("file", type=Path)
    commands.add_parser("db-import", help="restore a portable review database snapshot").add_argument("file", type=Path)

    args = parser.parse_args()
    if args.command == "doctor":
        doctor(detect_environment(), args.json)
        return
    config_path = (args.config or Path("paper.config.json")).expanduser().resolve()
    if args.command == "init":
        init(config_path, args.tex, args.pdf)
        environment = detect_environment()
        compilers = ", ".join(name for name, tool in environment["compilers"].items() if tool["path"])
        tex_status = compilers or "install Tectonic or TinyTeX, or run doctor for other options"
        print(f"LaTeX: {tex_status}. PyMuPDF: {pymupdf_status(environment)}.")
        return
    for path in dict.fromkeys((config_path.parent / ".env", Path.cwd() / ".env")):
        load_env(path)
    override = {key: getattr(args, key, None)
                for key in ("tex", "bbl", "bib", "aux", "out", "figures_dir", "figure_map", "pdf")}
    if args.command == "push-paper":
        override = {"parser": args.parser}
    elif args.command != "build":
        override = {}
    else:
        override["parser"] = args.parser
    if args.command in {"build", "push-paper", "push-pdf"}:
        config = load_config(config_path, **override)
    if args.command == "build":
        paper = build_paper(config)
        print(f"{len(paper['blocks'])} blocks · {config['out']}")
        if config["pdf"]:
            _, mapping = map_pdf(config["pdf"], paper, args.layout)
            write_json(config["pdf_map"], mapping)
            print(f"{len(mapping['blocks'])}/{len(paper['blocks'])} blocks mapped · {config['pdf_map']}")
        return

    client = Client()
    if args.command == "pull":
        state = client.request("/api/state")
        write_json(args.out, state, private=True)
        print(f"Version {state['version']} · {len(state['comments'])} comments · {args.out}")
    elif args.command == "watch":
        watch.run(args, client, config_path, ROOT / "AGENTS.md")
    elif args.command == "push-paper":
        if args.paper:
            paper = read_json(args.paper)
        elif config["tex"]:
            paper = build_paper(config)
        else:
            paper = read_json(config["out"])
        ids = [item.strip() for item in args.apply.split(",") if item.strip()]
        result = client.request("/api/sync/paper", {"paper_data": paper, "appliedCommentIds": ids})
        print(f"Version {result['version']} · {result['archived']} archived · {len(result['orphaned'])} orphaned")
        if result["orphaned"]:
            print(", ".join(result["orphaned"]))
    elif args.command == "push-pdf":
        path = args.path or config["pdf"]
        if not path:
            raise ValueError("Set pdf in paper.config.json or supply a PDF path")
        paper, headers = client.request("/api/paper", include_headers=True)
        if config["out"].is_file() and read_json(config["out"]) != paper:
            raise ValueError("The local paper differs from the published version. Run push-paper first.")
        if args.map:
            data, mapping = path.read_bytes(), read_json(args.map)
        else:
            data, mapping = map_pdf(path, paper, args.layout)
            write_json(config["pdf_map"], mapping)
        result = client.request("/api/sync/pdf", {"pdf": base64.b64encode(data).decode("ascii"),
                                                  "paperHash": headers["X-Paper-Hash"], "map": mapping})
        print(f"{result['mappedBlocks']}/{result['totalBlocks']} blocks mapped · PDF {result['hash']}")
    elif args.command == "push-comments":
        value = read_json(args.file)
        result = client.request("/api/sync/comments", {"comments": value if isinstance(value, list) else value["comments"]})
        print(f"Version {result['version']} · {result['updated']} comments updated")
    elif args.command == "reply":
        path = "/api/comments/" + urllib.parse.quote(args.comment_id, safe="") + "/replies"
        author = {"type": "ai", "name": os.environ.get("FINELEAF_AGENT_NAME") or "AI Reviewer",
                  "model": os.environ.get("FINELEAF_AGENT_MODEL", "")}
        result = client.request(path, {"text": args.text, "suggestion": args.suggestion, "author": author})
        print(f"Version {result['version']} · Reply {result['reply']['id']}")
    elif args.command == "user":
        user_command(args, client)
    elif args.command == "db-export":
        snapshot = client.request("/api/db/export")
        write_json(args.file, snapshot, private=True)
        print(f"Exported version {snapshot['revision']} · {args.file}")
    elif args.command == "db-import":
        result = client.request("/api/db/import", read_json(args.file))
        print(f"Restored version {result['revision']}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, EOFError, RuntimeError) as error:
        sys.exit(str(error))
