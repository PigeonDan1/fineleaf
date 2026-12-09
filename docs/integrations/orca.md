# Orca Integration

Run **Fineleaf** inside **Orca** (`orca.dev`) alongside parallel CLI coding agents using Orca's built-in Chromium browser split panel.

Orca currently uses a declarative host architecture rather than a custom third-party WebView plugin SDK, so no separate plugin manifest or bundler is required: Fineleaf's standard local Node 24 server runs natively inside Orca's embedded browser panel with full ES Module, PDF.js worker, and Dark Mode support.

---

## Prerequisites

1. Initialize and build your paper locally (see [Local Node deployment](../deploy/local.md)):
   ```bash
   python3 src/cli/fineleaf.py init --tex /abs/path/to/paper/main.tex --pdf /abs/path/to/paper/main.pdf
   python3 src/cli/fineleaf.py build --pdf /abs/path/to/paper/main.pdf
   ```
2. Use `AUTH_MODE=none` in `.env` for solo local review (or `passcode` / `accounts` when exposing the port to co-authors).

---

## Recommended Split Layout

1. **Terminal pane**: Start the local Fineleaf server (and push your compiled PDF once the server is listening):
   ```bash
   npm start
   ```
   ```bash
   python3 src/cli/fineleaf.py push-pdf /abs/path/to/paper/main.pdf
   ```
   If you are running multiple papers in parallel worktrees, assign a distinct `FINELEAF_PORT` and `FINELEAF_DB_PATH` per workspace in `.env`.
2. **Built-in browser pane**: Open `http://127.0.0.1:3456` in Orca's integrated browser panel and pin it beside your paper's agent terminal.
3. **Agent terminal pane**: Run your coding agent (Codex, Claude Code, etc.) against your paper repository to execute `fineleaf.py pull`, edit `.tex`, recompile, and run `push-paper --apply <ids>` + `push-pdf` (or run `python3 src/cli/fineleaf.py watch` for one-click **Flush** sync).

See [docs/workflow.md](../workflow.md) for the complete human–agent polishing loop.
