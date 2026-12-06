<div align="center">

<svg viewBox="0 0 64 64" width="64" height="64" fill="none" xmlns="http://www.w3.org/2000/svg">
  <rect x="6" y="6" width="52" height="52" rx="14" fill="#EFF6FF" stroke="#BFDBFE" stroke-width="2"/>
  <path d="M20 46C20 30 30 19 46 17C43.5 32.5 33 42.5 20 46Z" fill="#2563EB" fill-opacity="0.16" stroke="#2563EB" stroke-width="3.2" stroke-linejoin="round"/>
  <path d="M20 46L35.5 30" stroke="#0F172A" stroke-width="3" stroke-linecap="round"/>
  <path d="M42 40H47M39 45.5H47" stroke="#059669" stroke-width="3" stroke-linecap="round"/>
</svg>

# Fineleaf

**Overleaf writes and compiles. Fineleaf polishes — with co-authors and AI agents.**

A lightweight, zero-dependency, self-hosted collaborative workspace for turning LaTeX drafts into publication-ready manuscripts through synchronized PDF reading, threaded margin reviews, and human–agent revision loops.

[![Live Demo](https://img.shields.io/badge/Live_Demo-Attention_Is_All_You_Need-2563eb?style=flat-square)](https://whk-sjtu.github.io/fineleaf/)
[![License: MIT](https://img.shields.io/badge/License-MIT-059669?style=flat-square)](./LICENSE)
[![Runtime: Node 24](https://img.shields.io/badge/Node-%3E%3D24_(built--in_SQLite)-0f172a?style=flat-square)](./docs/deploy/local.md)
[![Deploy: Cloudflare Workers / Docker / Local](https://img.shields.io/badge/Deploy-Local_%7C_Cloudflare_%7C_Docker-4f46e5?style=flat-square)](./docs/deploy/cloudflare.md)

[**Interactive Demo (Vaswani et al., 2017)**](https://whk-sjtu.github.io/fineleaf/demo/) · [**30s Quickstart**](#-30-second-quickstart) · [**Deploy With Your Agent**](#-agent-first-deployment) · [**Auth & Sync**](./docs/auth-and-sync.md)

</div>

---

## Why Fineleaf?

Once your paper has a working structure and compiles cleanly on your machine, the hardest phase begins: **sentence-by-sentence polishing**, tightening claims, checking notation consistency, responding to co-author critiques, and iterating with AI coding agents without losing track of what changed and why.

Fineleaf separates **LaTeX editing & compilation** (which stays local, right beside your `.tex` macros, scripts, and build tools) from **collaborative review**:

- **Every revision is a thread**: Select any span in the rendered paper — or directly inside a footnote popover — to start a discussion thread with natural-language instructions and optional LaTeX replacement proposals.
- **Human ↔ Agent multi-turn refinement**: Co-authors and AI agents (Codex, Claude Code, Gemini CLI, Cursor, or custom scripts) reply inside the same thread until a proposal is ready.
- **Non-destructive inline KaTeX preview**: Click **Accept & Preview** on any proposal (root or reply) to see the exact replacement rendered inline inside the manuscript with full math, citations, and green diff underlines before touching `.tex` files.
- **4-pane Overleaf-style workspace**: Independently toggle & resize **TOC | PDF | Text | Notes**, share exact pane layouts via `?panes=toc,pdf,text,comments`, and use **bidirectional PDF sync** with restrained cobalt region highlights.
- **Complete audit trail**: Accepted changes export cleanly to Markdown, and every creation, edit, reply, acceptance, archival, and paper sync is recorded in an immutable audit log.

---

## How the Human–Agent Loop Works

```text
  ┌──────────────────────────┐         pull threads          ┌─────────────────────────────┐
  │   Fineleaf Web App       │ ────────────────────────────▶ │   Your Local Workspace      │
  │  (Local / Cloudflare /   │                               │  (.tex + .bib + Makefile)   │
  │   ChatGPT Sites / Cloud) │ ◀──────────────────────────── │   + Coding Agent            │
  └──────────────────────────┘   push-paper & push-pdf       └─────────────────────────────┘
        ▲               │                                              │
        │ review, reply │                                              ▼
        │ accept inline │                                   Edit .tex cleanly locally
        ▼               ▼                                   Compile local PDF (pdflatex)
     Co-Authors & Reviewers
```

1. **Review & Discuss**: Co-authors or an initial AI review pass highlight spans in the web app and debate wording in multi-turn threads.
2. **Pull & Apply Locally**: Your local agent runs `fineleaf.py pull`, inspects open/accepted threads, edits your `.tex` sources directly, and compiles your PDF locally.
3. **Sync & Re-Anchor**: `fineleaf.py push-paper --apply <ids>` archives applied threads and automatically re-anchors surviving open threads against the new text; `fineleaf.py push-pdf` updates the PDF and coordinate map.

Read the full workflow guide in [docs/workflow.md](./docs/workflow.md).

---

## Key Features

| Capability | Details |
|---|---|
| **4-Pane Resizable Workspace** | Toggle `TOC`, `PDF`, `Text`, and `Notes` independently; Overleaf-style draggable splitters; URL-shareable state (`?panes=...`); translucent zero-width overlay scrollbars. |
| **Bidirectional PDF Sync** | Supports both **single-column** (NeurIPS, ICLR, arXiv) and **two-column** (IEEE, ACM, ACL) PDFs. Scrolling either pane syncs the other and highlights active text/floats on the PDF. |
| **Footnote Popover Annotations** | Hover or click footnote markers to inspect content, select text *inside the popover* to annotate, and view 3-state underlines directly on in-text footnote markers. |
| **Generic LaTeX Parser** | Parses `\input`/`\include`, preamble `\newcommand` macros, equations/align, booktabs/tabularx tables, `.bib` & `.bbl` citations, `.aux` labels, and auto-rasterizes `.pdf` figures via PyMuPDF. |
| **Model-Agnostic Collaboration** | Clean attribution for human co-authors and any AI agent (`Claude`, `Codex`, `Gemini`, or custom reviewer identity) plus stacked live collaborator avatars. |
| **Bilingual UI (EN / 中文)** | Defaults to English with instant topbar switching (`EN / 中文`) across all drawers, modals, toasts, and localized server errors. |
| **3-Tier Authentication** | `none` (instant local solo), `passcode` (display name + shared team passcode), or `accounts` (email/username + salted `PBKDF2-SHA256` passwords in SQLite/D1 + optional invite codes). |
| **Zero-Dep & Portable** | Built on Web Fetch APIs + SQLite/D1. Runs on Node 24's built-in `node:sqlite`, Cloudflare Workers + D1, ChatGPT Sites, or Docker / Cloud Run, with `db-export` / `db-import` migration. |

---

## ⚡ 30-Second Quickstart (Local Node + SQLite)

**Prerequisites**: Node.js `>= 24.0.0` and Python `>= 3.10` (optional `pymupdf` for PDF sync mapping & PDF figure rasterization: `pip install pymupdf`). Zero `npm install` packages required.

```bash
# 1. Clone Fineleaf
git clone <your-repo-url> fineleaf && cd fineleaf

# 2. Initialize paper.config.json and .env
python3 src/cli/fineleaf.py init \
  --tex /path/to/your/paper/main.tex \
  --pdf /path/to/your/paper/main.pdf

# 3. Parse your LaTeX draft into public/paper_data.json (+ rasterized figures)
python3 src/cli/fineleaf.py build

# 4. Start the local server (uses built-in node:sqlite at ./data/fineleaf.db)
npm start
```

Open `http://localhost:3456`, then push your compiled PDF map when ready:

```bash
python3 src/cli/fineleaf.py push-pdf /path/to/your/paper/main.pdf
```

---

## 🤖 Agent-First Deployment

In the agent era, you should not have to wire config files by hand. Fineleaf ships with **[AGENTS.md](./AGENTS.md)** and a portable **[Deployment Skill](./skills/fineleaf-deploy/SKILL.md)** designed so any coding agent can set everything up interactively with you.

Open your project in **Codex**, **Claude Code**, **Gemini CLI**, or **Cursor** and paste:

```text
Follow AGENTS.md in the Fineleaf repository to deploy a collaborative review site for my paper.
Ask me concisely about:
1. Where to host it (Local Node, Cloudflare Workers + D1, ChatGPT Sites, or Docker / Google Cloud Run / VPS)
2. Which auth mode to use (none, passcode, or accounts)
3. Paths to my main .tex, .bib/.bbl, .aux, and compiled PDF

Then configure paper.config.json, verify the parsed paper and PDF map, deploy or start the server, push the initial paper + PDF, and configure .env for ongoing review sync.
```

---

## 🔐 Authentication & Hosting Matrix

### Authentication (`AUTH_MODE`)

| Mode | Configuration | Best For |
|---|---|---|
| `none` | `AUTH_MODE=none` | Solo local review on `localhost` |
| `passcode` *(default)* | `AUTH_MODE=passcode`, `AUTH_PASSCODE=...` | Small teams sharing one URL + passcode |
| `accounts` | `AUTH_MODE=accounts`, `AUTH_ALLOW_SIGNUP=true`, optional `AUTH_INVITE_CODE` | Long-running multi-author collaborations with email/username + `PBKDF2-SHA256` salted passwords in SQLite/D1 |

Machine sync commands (`pull`, `push-paper`, `push-pdf`, `reply`, `db-export`) authenticate independently via `SYNC_API_KEY` (`X-Sync-Key` header). See [docs/auth-and-sync.md](./docs/auth-and-sync.md).

### Deployment Targets

| Platform | Guide | Database |
|---|---|---|
| **Local Machine (Node 24)** | [docs/deploy/local.md](./docs/deploy/local.md) | Built-in `node:sqlite` (`./data/fineleaf.db`) |
| **Cloudflare Workers + D1** | [docs/deploy/cloudflare.md](./docs/deploy/cloudflare.md) | Cloudflare D1 |
| **ChatGPT Sites** | [docs/deploy/chatgpt-sites.md](./docs/deploy/chatgpt-sites.md) | Managed D1 |
| **Docker / Cloud Run (Gemini Cloud) / VPS** | [docs/deploy/docker-cloud.md](./docs/deploy/docker-cloud.md) | Volume-backed `node:sqlite` |

Move seamlessly between local and cloud anytime using `fineleaf.py db-export` and `fineleaf.py db-import`.

---

## Intentional Scope Boundaries

- **No in-browser LaTeX editor or server-side TeX compiler**: Academic projects depend on custom `.sty`/`.cls` files, TikZ scripts, build pipelines, and local references. Compiling locally ensures 100% fidelity and keeps the review server tiny, fast, and deployable on edge workers.
- **Read-only PDF auxiliary pane**: Annotations live on clean semantic HTML + KaTeX blocks where exact character offsets, multi-turn replies, and inline replacements stay crisp across recompilations, while the PDF pane provides spatial layout awareness.

---

## Project Layout

```text
fineleaf/
├── src/
│   ├── core/          # Runtime-agnostic Web Fetch API + SQLite/D1 server core
│   ├── adapters/      # Node 24 (node:sqlite) & Cloudflare Workers / ChatGPT Sites adapters
│   └── cli/           # Generic LaTeX parser, PDF mapper, and unified fineleaf.py CLI
├── public/            # Zero-build frontend (HTML, CSS, ES modules, EN/zh-CN locales, PDF.js)
├── drizzle/           # Clean SQLite / D1 schema migrations
├── demo/              # Static GitHub Pages builder + Attention Is All You Need showcase threads
├── site/              # GitHub Pages landing page & generated demo bundle
├── docs/              # Workflow, Auth & Sync, Design Spec, and Platform Deployment guides
├── skills/            # Portable Agent Skill (fineleaf-deploy/SKILL.md)
├── AGENTS.md          # Agent-first deployment & daily polishing protocol
└── tests/             # Python + Node + Playwright automated test suite
```

---

## License

[MIT](./LICENSE) © Fineleaf Contributors
