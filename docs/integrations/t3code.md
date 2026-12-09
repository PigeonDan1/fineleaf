# T3 Code Integration

Run **Fineleaf** directly inside **T3 Code**'s built-in Preview pane alongside your coding-agent threads — with full ES Module support, PDF.js web workers, Dark Mode, and shared local SQLite storage.

Because T3 Code's preview pane renders standard `http://127.0.0.1:<port>` pages in Chromium, Fineleaf runs natively with **zero bundling or WebView bridge hacks**.

---

## Prerequisites

1. Configure Fineleaf locally for your paper (see [Local Node deployment](../deploy/local.md)):
   ```bash
   python3 src/cli/fineleaf.py init --tex /abs/path/to/paper/main.tex --pdf /abs/path/to/paper/main.pdf
   python3 src/cli/fineleaf.py build --pdf /abs/path/to/paper/main.pdf
   ```
2. Set `AUTH_MODE=none` in `.env` for solo local review (or `passcode` / `accounts` if sharing over a tunnel).

---

## Option 1: Project Script (`t3.json` / Project Settings)

Add a project script matching [`integrations/t3code/t3.json.example`](../../integrations/t3code/t3.json.example) to your T3 Code project configuration:

```json
{
  "scripts": [
    {
      "id": "fineleaf",
      "name": "Fineleaf",
      "command": "npm start",
      "icon": "play",
      "runOnWorktreeCreate": false,
      "async": true,
      "previewUrl": "http://127.0.0.1:3456",
      "autoOpenPreview": true
    }
  ]
}
```

> If your T3 Code project root is your **paper repository** rather than the Fineleaf checkout, set `"command"` to `npm --prefix /abs/path/to/fineleaf start` (or point `FINELEAF_DB_PATH` / `FINELEAF_PORT` in `.env` to avoid port collisions across multiple papers).

Clicking **Fineleaf** in the project script bar starts the local Node 24 server and automatically opens `http://127.0.0.1:3456` in T3 Code's side Preview pane.

---

## Option 2: Open from an Agent Thread

If the Fineleaf server is already running locally on port `3456`, ask your T3 Code agent to open the workspace in the shared preview tab (using `preview_open` with `target: { kind: "environment-port", port: 3456 }`), then push your PDF:

```bash
python3 src/cli/fineleaf.py push-pdf /abs/path/to/paper/main.pdf
```

---

## Human–Agent Review Loop Inside T3 Code

- **Manual sync**: Leave comments and accept suggestions in the right-hand Preview pane, then ask your agent in the left-hand thread to run `python3 src/cli/fineleaf.py pull`, apply accepted edits to `.tex`, recompile, and push updates via `push-paper --apply <ids>` + `push-pdf`.
- **Owner-triggered Flush**: Run `python3 src/cli/fineleaf.py watch` in a terminal tab so clicking **Flush** in the Notes header dispatches your queued review batch automatically. See [docs/workflow.md](../workflow.md#owner-triggered-sync).

---

## Troubleshooting

- **Remote / root Linux containers**: If T3 Code's server runs as `root`, Chromium's sandbox may block the built-in preview browser from starting. Run T3 Code as a non-root user, or restart the T3 server with `T3CODE_SERVER_BROWSER_SANDBOX=0` (for example, `T3CODE_SERVER_BROWSER_SANDBOX=0 t3 serve`), or open `http://127.0.0.1:3456` in your desktop browser via SSH port forwarding.
