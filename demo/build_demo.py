#!/usr/bin/env python3
"""Build the Fineleaf demo from a local LaTeX project and its compiled PDF."""

import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
DEMO = ROOT / "demo"
SITE = ROOT / "site"
CLI = ROOT / "src" / "cli"
CORE = ("anchors.mjs", "flushes.mjs", "http.mjs", "mutate.mjs", "paper.mjs", "roles.mjs", "roles.json", "sync.mjs")

sys.path.insert(0, str(CLI))
from latex_parser import load_config, write_json


def pdf_python():
    if importlib.util.find_spec("pymupdf"):
        return sys.executable
    alternate = shutil.which("python")
    if alternate and subprocess.run([alternate, "-c", "import pymupdf"], capture_output=True).returncode == 0:
        return alternate
    raise RuntimeError("Install PyMuPDF in the Python environment running the demo builder.")


def validate_seeds(paper, threads):
    program = """
      import { readFileSync } from 'node:fs';
      import { locate } from './src/core/anchors.mjs';
      import { paperBlocks } from './src/core/paper.mjs';

      const [paper, seed] = process.argv.slice(1).map(path => JSON.parse(readFileSync(path)));
      const blocks = paperBlocks(paper);
      const spans = new Map();
      const ids = new Set();
      let orphaned = 0, overlap = 0;
      for (const thread of seed.comments) {
        if (ids.has(thread.id)) throw Error('Duplicate demo thread: ' + thread.id);
        ids.add(thread.id);
        const match = locate(blocks, thread, true);
        if (!match || thread.anchorStatus === 'orphaned') {
          console.error('Orphaned demo thread: ' + thread.id);
          orphaned++;
          continue;
        }
        const others = spans.get(match.id) || [];
        for (const other of others) {
          if (match.start < other.end && other.start < match.end) {
            console.error('Overlapping demo threads: ' + other.thread + ', ' + thread.id);
            overlap++;
          }
        }
        spans.set(match.id, [...others, {...match, thread: thread.id}]);
      }
      console.log(`${seed.comments.length} seeded threads, ${orphaned} orphaned, ${overlap} overlap`);
      if (orphaned || overlap) process.exitCode = 1;
    """
    subprocess.run(["node", "--input-type=module", "-e", program, paper, threads], cwd=ROOT, check=True)


def copy_frontend(output):
    public = ROOT / "public"
    runtime_directories = {"locales", "pdfjs", "katex", "fonts"}
    for source in sorted(public.iterdir()):
        if source.is_dir() and source.name in runtime_directories:
            shutil.copytree(source, output / source.name)
        elif source.is_file() and source.suffix in {".js", ".mjs", ".html", ".css", ".svg"}:
            shutil.copy2(source, output / source.name)
    core = output / "core"
    core.mkdir()
    for name in CORE:
        shutil.copy2(ROOT / "src" / "core" / name, core / name)
    index = output / "index.html"
    marker = '<script type="module" src="./app.js"></script>'
    html = index.read_text(encoding="utf-8")
    if html.count(marker) != 1:
        raise RuntimeError("Expected one Fineleaf module entry point.")
    index.write_text(html.replace(marker, '<script>window.FINELEAF_DEMO = true;</script>\n  ' + marker), encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tex", type=Path, help="Override the configured LaTeX source")
    parser.add_argument("--pdf", type=Path, help="Override the configured compiled PDF")
    args = parser.parse_args()
    config_path = DEMO / "paper.config.json"
    config = load_config(config_path, tex=args.tex and args.tex.resolve(), pdf=args.pdf and args.pdf.resolve())
    tex, pdf = config["tex"], config["pdf"]
    if not tex or not pdf or not tex.is_file() or not pdf.is_file():
        raise RuntimeError("Demo source is missing. Set tex and pdf in demo/paper.config.json or use --tex and --pdf.")
    interpreter = pdf_python()
    with TemporaryDirectory(prefix=".fineleaf-demo-", dir=SITE) as temporary:
        output = Path(temporary) / "demo"
        output.mkdir()
        copy_frontend(output)
        paper = output / "paper_data.json"
        pdf_map = output / "pdf_map.json"
        threads = output / "demo_threads.json"
        subprocess.run([interpreter, CLI / "latex_parser.py", "--config", config_path,
                        "--tex", tex, "--out", paper, "--figures-dir", output / "figures"], check=True)
        subprocess.run([interpreter, CLI / "pdf_map.py", "--pdf", pdf, "--paper", paper, "--out", pdf_map], check=True)
        mapping = json.loads(pdf_map.read_text(encoding="utf-8"))
        mapping["hash"] = hashlib.sha256(pdf.read_bytes()).hexdigest()
        mapping["paperHash"] = hashlib.sha256(paper.read_bytes()).hexdigest()
        write_json(pdf_map, mapping)
        shutil.copy2(pdf, output / "paper.pdf")
        shutil.copy2(DEMO / "threads.json", threads)
        validate_seeds(paper, threads)
        destination = SITE / "demo"
        previous = Path(temporary) / "previous"
        if destination.exists():
            destination.rename(previous)
        try:
            output.rename(destination)
        except OSError:
            if previous.exists():
                previous.rename(destination)
            raise
    (SITE / ".nojekyll").write_bytes(b"")
    print("Built static demo in site/demo/")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
