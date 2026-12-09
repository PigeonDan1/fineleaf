# Fineleaf Host Integrations

This directory holds optional, self-contained adapters, manifests, and configuration templates for embedding or launching **Fineleaf** inside IDE and agent-workspace hosts.

- **Server hosting guides** (Local Node, Cloudflare Workers + D1, ChatGPT Sites, Docker / Cloud Run / VPS) live in [`docs/deploy/`](../docs/deploy/).
- **Host integration guides** (one file per host) live in [`docs/integrations/`](../docs/integrations/).

---

## Directory Layout

Each host integration follows a single-repository convention so host adapters stay synchronized with `public/` and `src/core/` on `main`:

```text
integrations/
  README.md                  # Integration architecture & contributor rules
  <host>/                    # Host-specific manifests, bridge code, or config templates (only when needed)
docs/
  integrations/
    <host>.md                # Dedicated setup and workflow guide for <host>
```

| Host | Guide | Adapter Directory | Notes |
|---|---|---|---|
| **T3 Code** | [`docs/integrations/t3code.md`](../docs/integrations/t3code.md) | [`integrations/t3code/`](./t3code/) | Native Chromium preview pane (`http://127.0.0.1:<port>`); project script template only |
| **Orca** | [`docs/integrations/orca.md`](../docs/integrations/orca.md) | *(docs only)* | Native Chromium split browser beside agent worktrees; no custom WebView plugin SDK required |
| **Antigravity** | [`docs/integrations/antigravity.md`](../docs/integrations/antigravity.md) | [`integrations/antigravity/`](./antigravity/) | Sidecar WebView host (`plugin://` classic IIFE bundle + dual-listener token bridge) |

---

## Contributor Contract

When contributing a new host integration (or aligning an existing plugin into this repository):

1. **Do not modify `src/core/` or `public/` for host-specific quirks** unless fixing a genuine upstream bug (submit upstream fixes as separate, minimal PRs).
2. **Keep root `package.json` zero-dependency**: If a host requires build-time bundling (for example, packaging classic IIFE assets for a custom WebView scheme), isolate its `package.json` and build script inside `integrations/<host>/` and keep generated bundles gitignored.
3. **Reference upstream source directly**: Read from `../../public/` and `../../src/core/` relative to `integrations/<host>/` rather than vendoring copies, so core features (dark mode, multi-block anchoring, PDF stability) stay automatically in sync.
4. **One host, one doc**: Pair every integration with a dedicated `docs/integrations/<host>.md` guide and link it from `README.md` and the table above.
5. **No secrets or local paths**: Never commit `.env`, passcodes, sidecar tokens, local databases, or machine-specific paths.
