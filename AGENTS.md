# Fineleaf Agent Deployment & Review Protocol

This guide instructs AI coding agents (Codex, Claude Code, Gemini CLI, Cursor, etc.) on how to clone/inspect **Fineleaf**, deploy it for a user's paper, and participate in ongoing human–agent paper polishing loops.

---

## Core Boundaries (Do Not Violate)

1. **No online TeX compilation inside Fineleaf**: Fineleaf does not include a web `.tex` editor or TeX server. Edit `.tex` locally (or via the user's git-backed workflow), compile PDF using the user's chosen LaTeX toolchain, then sync artifacts to Fineleaf.
2. **Zero secrets in tracked files**: NEVER commit `.env`, passcodes, `SYNC_API_KEY`, bearer tokens, or private user databases. Keep secrets in `.env` (already gitignored) or cloud secret stores (`wrangler secret put`, Cloud Run Secret Manager).
3. **Traceable updates**: When applying accepted suggestions to `.tex`, always pass `--apply <comma-separated-ids>` during `push-paper` so applied threads archive cleanly with an audit entry.
4. **Never leak unpublished drafts to public TeX APIs**: Do not send a user's private manuscript to third-party public HTTP LaTeX endpoints (such as `texlive.net`) without explicit user consent. Prefer existing local compilers, Tectonic/TinyTeX, Docker, Overleaf Git sync, or private GitHub Actions (`xu-cheng/latex-action`).

---

## Part 1: Environment Detection & Interactive Deployment Interview

First ensure Fineleaf is cloned locally (`git clone https://github.com/whk-sjtu/fineleaf.git` if not already present) and inspect available tooling:

```bash
python3 src/cli/fineleaf.py doctor --json
```

Then ask one concise confirmation covering any unknowns:

1. **Hosting Target**:
   - `local`: Local Node 24 server with built-in `node:sqlite` (`docs/deploy/local.md`)
   - `cloudflare`: Cloudflare Workers + D1 (`docs/deploy/cloudflare.md`)
   - `chatgpt-sites`: ChatGPT Sites hosting (`docs/deploy/chatgpt-sites.md`)
   - `docker` / `cloud-run` / `vps`: Containerized Node 24 server (`docs/deploy/docker-cloud.md`)
2. **Authentication Tier (`AUTH_MODE`)**:
   - `none`: Solo local use, no login prompt (`AUTH_MODE=none`).
   - `passcode`: Role-specific passcodes and a display name (`AUTH_MODE=passcode`). Recommend this mode by default for team review.
   - `accounts`: Email/username + salted password stored in database, optional role-specific invite codes (`AUTH_MODE=accounts`). Recommended for long-lived multi-user deployments.
3. **Paper Folder & Compiler Choice**:
   - Path to the user's paper folder (auto-detect the main `.tex`, optional `.bib`/`.bbl`, `.aux`, and compiled `.pdf` inside it; ask only if ambiguous).
   - If `doctor` reports no local TeX compiler: confirm whether the user wants to install lightweight **Tectonic** / **TinyTeX**, use **Docker (`texlive/texlive`)**, or compile via **GitHub Actions (`xu-cheng/latex-action`)** / **Overleaf Git sync**.
4. **Sync Identity**:
   - Agent display name for `FINELEAF_AGENT_NAME` (e.g., `"Codex"`, `"Claude"`, `"Gemini"`).
5. **Manuscript Parser**:
   - If `doctor` reports `latexml_oxide` is missing, offer a simple default-recommended yes/no confirmation to install the standalone binary (~22 MB) using the checksum-verified command from `doctor` (or fall back to the zero-dependency built-in parser if declined). Inspect the paper folder for complex macros, local styles, theorems, algorithms, or TikZ rather than asking the user about LaTeX internals; keep `parser` set to `auto` unless a specific backend is requested.

---

## Part 2: Step-by-Step Setup Checklist

### Step A: Configure `.env` and `paper.config.json`

1. Copy `.env.example` to `.env` (chmod `600 .env`) or run `python3 src/cli/fineleaf.py init`.
2. Generate strong secrets when not provided by user:
   - `SYNC_API_KEY`: at least 24 random URL-safe chars.
   - `AUTH_TOKEN_SECRET`: random 32+ byte hex secret.
   - `AUTH_PASSCODE_OWNER`, `AUTH_PASSCODE_AUTHOR`, and `AUTH_PASSCODE_REVIEWER` for passcode login. Use a separate secret for each enabled role.
3. Create `paper.config.json` from `paper.config.example.json` pointing to the user's `.tex`, `.bib`/`.bbl`, `.aux`, and figure directories. For the built-in parser, use `"unwrap_macros"` or `"drop_macros"` to handle paper-specific formatting macros.

### Step B: Parse & Verify Locally

```bash
python3 src/cli/fineleaf.py build
```

Inspect `public/paper_data.json` output summary:
- Verify section structure, equations, figures (and generated PNGs in `public/figures/`), tables, footnotes, and references.
- If the user has a compiled PDF, test mapping:
  ```bash
  python3 src/cli/fineleaf.py build --pdf /path/to/main.pdf
  ```
  Confirm `unmatched` blocks (if any) are acceptable or fix custom figure/caption macros in `paper.config.json`.

### Step C: Deploy Target & Push Content

- **Local / Docker / Cloud Run**:
  1. Ensure Node `>= 24.0.0` is active (`node --version`).
  2. Run `npm start` (or build Docker image per `docs/deploy/docker-cloud.md`).
  3. If `AUTH_MODE=accounts`, provision the initial owner account
     ```bash
     python3 src/cli/fineleaf.py user add --username editor --email author@example.edu --role owner
     ```
- **Cloudflare Workers + D1 / ChatGPT Sites**:
  1. Run `npm run build:worker` to generate `dist/worker/`.
  2. Apply `drizzle/0000_init.sql` to D1 (see `docs/deploy/cloudflare.md`).
  3. Set `AUTH_MODE`, `SYNC_API_KEY`, and `AUTH_TOKEN_SECRET`. Configure the role passcodes or invite codes for the selected mode.
  4. Deploy worker bundle, then verify `GET /api/health` returns `200 OK`.

- **Push Paper & PDF**:
  ```bash
  python3 src/cli/fineleaf.py push-paper
  python3 src/cli/fineleaf.py push-pdf /path/to/main.pdf
  ```

---

Owners can copy Author and Reviewer `#code=` links using **Share Links**. See the [authentication guide](docs/auth-and-sync.md) for role permissions and ownership transfer.

## Part 3: Daily Human–Agent Paper Polishing Loop

Whenever the user says *"sync feedback"*, *"update paper from comments"*, or *"reply to open threads"*:

1. **Pull live review state**:
   ```bash
   python3 src/cli/fineleaf.py pull
   ```
   Read `data/live_pull.json`.
2. **Inspect threads**:
   - **Accepted threads** (`status == "accepted"`): Read `acceptedSource` (`"root"` or matching `reply.id`). Apply the accepted revision to the user's local `.tex` file faithfully, preserving surrounding LaTeX conventions.
   - **Open threads awaiting agent input** (`status == "open"` whose latest message/reply is from a human asking a question or requesting alternatives): Answer accurately against the actual `.tex` / code / data, and attach a clean `--suggestion` if proposing replacement prose.
3. **Compile local PDF** using the paper project's LaTeX toolchain (`latexmk` / `pdflatex`) and verify zero errors.
4. **Push updates atomically**:
   ```bash
   python3 src/cli/fineleaf.py build
   python3 src/cli/fineleaf.py push-paper --apply <comma-separated-applied-comment-ids>
   python3 src/cli/fineleaf.py push-pdf /path/to/main.pdf
   ```
   Check the reported `orphaned` count. If any open thread became orphaned because surrounding text changed substantially, locate its new position and update or notify the user.
5. **Post agent replies**:
   ```bash
   python3 src/cli/fineleaf.py reply <comment_id> --text "..." --suggestion "..."
   ```

### Owner-triggered Flush

Run `python3 src/cli/fineleaf.py watch` from the paper workspace with sync credentials and a local Codex installation. The owner can then queue a sync from **Flush** in the Notes header. The watcher pulls the review state, passes the captured thread IDs and owner note to the runner, and reports the outcome in Fineleaf. Follow the same local compilation and `push-paper --apply` steps during a flush.

See [the watcher workflow](docs/workflow.md#owner-triggered-sync) for runner selection, session rotation, and local files.

---

## Part 4: Repo Development Rules (Contributing to Fineleaf Itself)

- Keep `src/core/` 100% Web-Standard Fetch API compatible (Node 24 + Cloudflare Workers).
- Keep all frontend paths relative (`./...` or `import.meta.url`) so subpath hosting (e.g. GitHub Pages `/repo/`) always works.
- Add or update tests in `tests/` (`npm test`) before finishing changes.
