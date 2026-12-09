# Antigravity Integration

Run **Fineleaf** natively inside **Google Antigravity**'s right-hand **Aux Pane** (Sidecar WebView) alongside your coding agent — with zero port forwarding, synchronized HTML/PDF review, Dark Mode, multi-block anchoring, and a shared local SQLite database for CLI sync.

---

## Why an Adapter Is Needed

Unlike Chromium-based split browsers that render `http://127.0.0.1:<port>` directly, Antigravity serves sidecar WebViews under a custom Electron `plugin://` origin with three host-specific constraints:

1. **CORS-mode ES Modules are blocked on `plugin://`**: `<script type="module">` and dynamic `import()` fail on the `plugin://` scheme. [`build-bundle.mjs`](../../integrations/antigravity/sidecars/fineleaf/build-bundle.mjs) bundles Fineleaf's unmodified `public/app.js`, `src/core/roles.mjs`, and `public/pdfjs/pdf.min.mjs` into a classic IIFE (`dist/app.bundle.js`) with `import.meta.url` mapped to `window.location.href`.
2. **PDF.js Worker loading**: Spawning `new Worker('plugin://.../pdf.worker.min.mjs', { type: 'module' })` hits the same restriction. `build-bundle.mjs` packages `public/pdfjs/pdf.worker.min.mjs` as a classic IIFE (`dist/pdf-worker.bundle.js`) exposing `globalThis.pdfjsWorker`, which PDF.js consumes in-thread.
3. **Sidecar token + CLI bridge**: [`server.mjs`](../../integrations/antigravity/sidecars/fineleaf/server.mjs) runs one Node 24 process with a single SQLite handle listening on both:
   - `127.0.0.1:${ANTIGRAVITY_SIDECAR_WEB_PORT}` (enforcing `X-Sidecar-Token` via an external CSP-safe `sidecar-bridge.js`, plus an `X-Fineleaf-Auth` fallback for proxies that strip `Authorization`), and
   - `127.0.0.1:${PORT}` (default `3456`, so `fineleaf.py pull` / `push-paper` / `push-pdf` talk directly to the live sidecar database).

All adapter logic and build-time `esbuild` dependencies are self-contained inside [`integrations/antigravity/`](../../integrations/antigravity/) — `src/core/`, `public/`, and root `package.json` remain untouched.

---

## Prerequisites

1. Initialize and build your manuscript locally (see [Local Node deployment](../deploy/local.md)):
   ```bash
   python3 src/cli/fineleaf.py init --tex /abs/path/to/paper/main.tex --pdf /abs/path/to/paper/main.pdf
   python3 src/cli/fineleaf.py build --pdf /abs/path/to/paper/main.pdf
   ```
2. Use `AUTH_MODE=none` in `.env` for solo local review (Antigravity's per-sidecar gateway authenticates requests to the sidecar port).
3. Ensure **Node.js `>= 24`** is installed (auto-detected from `.runtime/node/bin/node`, `PATH`, nvm, fnm, or Volta, or pinned via `--node-bin`).

---

## Quick Start

### 1. Build Classic Sidecar Bundles

From the Fineleaf repository root:

```bash
./integrations/antigravity/scripts/setup.sh
```

This installs `esbuild` strictly inside `integrations/antigravity/sidecars/fineleaf/`, builds `dist/app.bundle.js` and `dist/pdf-worker.bundle.js` directly from `public/` and `src/core/` (both gitignored), and writes a local gitignored `config.local.json`.

Optional flags:
- `--fineleaf-dir /abs/path/to/fineleaf` — needed only if you copied `integrations/antigravity/` outside a Fineleaf checkout.
- `--node-bin /abs/path/to/node` — pin a specific Node.js `>= 24` executable.
- `--cli-port 3456` — override the local CLI bridge port (set `0` to disable the extra CLI listener).
- `--config-scope xdg` — write config to `~/.config/fineleaf-antigravity/config.json` instead of `config.local.json`.

### 2. Link into Antigravity & Enable

Symlink the integration directory into Antigravity's plugins folder:

```bash
mkdir -p ~/.gemini/config/plugins
ln -s /abs/path/to/fineleaf/integrations/antigravity ~/.gemini/config/plugins/fineleaf
```

Enable **Fineleaf Paper Review** in Antigravity's Customizations view, then open **Fineleaf Paper Review** in the right-hand side pane (or click a `[Fineleaf Paper Review](sidecar://fineleaf/fineleaf/)` link surfaced by the bundled `fineleaf-review` skill).

### 3. Push Your Compiled PDF

Once the sidecar is running, push the compiled PDF and block map into SQLite:

```bash
NO_PROXY=127.0.0.1,localhost python3 src/cli/fineleaf.py push-paper
NO_PROXY=127.0.0.1,localhost python3 src/cli/fineleaf.py push-pdf /abs/path/to/paper/main.pdf
```

---

## Configuration Precedence

Zero paths are hardcoded. `launch.sh` and `server.mjs` resolve settings in order:

1. Environment variables: `FINELEAF_DIR`, `FINELEAF_NODE_BIN`, `FINELEAF_CLI_PORT`, `FINELEAF_PRELOAD_PATH`, `FINELEAF_SIDECAR_DEBUG=1`
2. `integrations/antigravity/sidecars/fineleaf/config.local.json` (gitignored)
3. `${ANTIGRAVITY_EXECUTABLE_DATA_DIR}/config.json`
4. `${XDG_CONFIG_HOME:-~/.config}/fineleaf-antigravity/config.json`
5. Enclosing Fineleaf repository root (`../../../../` from `server.mjs`, resolved through symlinks)

After pulling upstream updates on `main`, `launch.sh` automatically detects newer source files in `public/` or `src/core/` and rebuilds the classic bundles on the next sidecar start.

---

## Human–Agent Review Loop Inside Antigravity

- **Bundled skill**: [`integrations/antigravity/skills/fineleaf-review/SKILL.md`](../../integrations/antigravity/skills/fineleaf-review/SKILL.md) teaches the Antigravity agent how to run `pull`, `reply`, edit local `.tex`, recompile locally, and push updates via `push-paper --apply <ids>` + `push-pdf`.
- **Owner-triggered Flush**: Run `python3 src/cli/fineleaf.py watch` in a terminal so clicking **Flush** in the Notes header dispatches queued review rounds automatically. See [docs/workflow.md](../workflow.md#owner-triggered-sync).

---

## Troubleshooting

- **Setup page shown in the side pane**: If launched before `setup.sh` has been run, the sidecar serves a friendly setup page instead of crash-looping. Run `./integrations/antigravity/scripts/setup.sh` and restart the sidecar.
- **CLI returns `HTTP 400: Bad Request` behind a corporate/container HTTP proxy**: Prefix CLI commands with `NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost` so loopback traffic to `127.0.0.1:3456` is not routed through an outbound proxy.
- **No global `node` on `PATH`**: Pass `--node-bin /path/to/node24` to `setup.sh`, or place an isolated Node 24 binary at `<fineleaf>/.runtime/node/bin/node` (auto-detected by `launch.sh`).
