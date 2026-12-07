<div align="center">

<h1>
  <img src="./docs/assets/logo.svg" alt="Fineleaf logo" width="34" height="34" align="absmiddle" />
  &nbsp;Fineleaf
</h1>

**Threaded review for human–agent paper polishing.**

An open-source (MIT), self-hosted collaborative workspace for refining LaTeX manuscripts through synchronized PDF inspection, multi-turn review threads, and inline KaTeX previews.

[![Project Page](https://img.shields.io/badge/Project_Page-Overview-0f172a?style=flat-square)](https://whk-sjtu.github.io/fineleaf/)
[![Live Demo](https://img.shields.io/badge/Live_Demo-Launch_Now-2563eb?style=flat-square)](https://whk-sjtu.github.io/fineleaf/demo/)
[![Deployment: Agent First](https://img.shields.io/badge/Deployment-Agent_First-4f46e5?style=flat-square)](#agent-first-deployment)
[![License: MIT](https://img.shields.io/badge/License-MIT-059669?style=flat-square)](./LICENSE)

<br />

<a href="https://whk-sjtu.github.io/fineleaf/demo/">
  <img src="./docs/assets/preview.png" alt="Fineleaf 4-pane synchronized paper polishing workspace" width="100%" />
</a>

</div>

---

## Why Fineleaf?

Once a draft has a working structure, polishing takes dozens of small iterations: tightening claims, reconciling notation across sections, resolving co-author comments, and reviewing AI-suggested rewrites. Doing that directly in raw `.tex` diffs makes prose hard to evaluate and decisions easy to lose.

Fineleaf keeps **LaTeX editing and compilation** right beside your paper repository, while moving **review and multi-turn collaboration** into a focused web workspace where every revision is an anchored, traceable thread.

---

## Agent-First Deployment

Fineleaf ships with **[AGENTS.md](./AGENTS.md)** and **[fineleaf-deploy](./skills/fineleaf-deploy/SKILL.md)**. Paste this prompt into your coding agent:

```text
Clone https://github.com/whk-sjtu/fineleaf.git (or open my existing checkout) and follow AGENTS.md to deploy a Fineleaf review site for my paper.
First run `python3 src/cli/fineleaf.py doctor --json` to detect Node, PyMuPDF, LaTeXML-oxide, and installed LaTeX compilers, then ask me concisely about:
1. Hosting target (Local Node, Cloudflare Workers + D1, ChatGPT Sites, or Docker / Cloud Run / VPS)
2. Auth mode (none, passcode, or accounts)
3. Paths to my main .tex, .bib/.bbl, .aux, and compiled PDF (plus which LaTeX compiler option I want if none is installed locally)
4. Whether to install LaTeXML-oxide if it is missing. Recommend the standalone download (about 22 MB), especially for custom macros, local styles, theorems, algorithms, or TikZ.

Then configure paper.config.json, verify the parsed paper and PDF map, start or deploy the server, push the paper + PDF, and set up .env for ongoing review sync.
```

---

## 30-Second Quickstart

Requires **Node.js ≥ 24** for the server and **Python ≥ 3.10** for the CLI. Install PyMuPDF for PDF mapping and PDF artwork.

The default parser uses LaTeXML-oxide when installed. Run `python3 src/cli/fineleaf.py doctor` to check its version or get the checksum-verified install command. See [Choosing a manuscript parser](./docs/workflow.md#choosing-a-manuscript-parser) for parser settings.

```bash
git clone https://github.com/whk-sjtu/fineleaf.git && cd fineleaf

python3 src/cli/fineleaf.py doctor
python3 src/cli/fineleaf.py init --tex /path/to/main.tex --pdf /path/to/main.pdf
python3 src/cli/fineleaf.py build

npm start
```

Open `http://localhost:3456`, then push your compiled PDF:

```bash
python3 src/cli/fineleaf.py push-pdf /path/to/main.pdf
```

---

## How the Human–Agent Loop Works

```text
  ┌──────────────────────────┐         pull threads          ┌─────────────────────────────┐
  │   Fineleaf Web App       │ ────────────────────────────▶ │   Your Local Workspace      │
  │  (Local / Cloudflare /   │                               │  (.tex + .bib + compiler)   │
  │   ChatGPT Sites / Cloud) │ ◀──────────────────────────── │   + Coding Agent            │
  └──────────────────────────┘   push-paper & push-pdf       └─────────────────────────────┘
        ▲               │                                              │
        │ review, reply │                                              ▼
        │ accept inline │                                   Edit .tex & compile PDF
        ▼               ▼
     Co-Authors & Reviewers
```

1. **Read & Sync**: Inspect rendered prose, math, and your compiled PDF in lockstep.
2. **Annotate & Discuss**: Highlight any passage to start a thread; co-authors and AI agents iterate in multi-turn replies.
3. **Accept & Preview**: Toggle **Accept & Preview** to verify replacement phrasing and KaTeX math inline before touching `.tex`.
4. **Apply & Re-Anchor**: Your agent pulls accepted threads, edits local `.tex`, recompiles the PDF, and runs `push-paper --apply <ids>` + `push-pdf` to archive completed threads and re-anchor open ones.

See [docs/workflow.md](./docs/workflow.md) for details.

---

## Key Features

- **4-Pane Synchronized Workspace** — Independently toggle and resize **TOC · PDF · Text · Notes**, with bidirectional scrolling between text and single- or two-column compiled PDFs.
- **Threaded Human–Agent Review** — Multi-turn discussions anchored to exact text spans, with inline KaTeX previewing and model-agnostic attribution.
- **Generic LaTeX & PDF Pipeline** — Expands `\input`/`\include` and preamble macros, handles equations, `booktabs`/`tabularx` tables, `.bib`/`.bbl` citations, `.aux` references, and `.pdf` figure rasterization.
- **Flexible Deployment & Auth** — Supports `none`, shared `passcode`, or `accounts` (salted `PBKDF2-SHA256` database login) across Node 24, Cloudflare Workers + D1, ChatGPT Sites, and Docker, with bilingual **EN / 中文** UI and `db-export`/`db-import` snapshots.

---

## Documentation

- **Workflow, Thread Lifecycle & LaTeX Compilation**: [docs/workflow.md](./docs/workflow.md)
- **Authentication & DB Sync**: [docs/auth-and-sync.md](./docs/auth-and-sync.md)
- **Deployment Guides**: [Local Node](./docs/deploy/local.md) · [Cloudflare Workers + D1](./docs/deploy/cloudflare.md) · [ChatGPT Sites](./docs/deploy/chatgpt-sites.md) · [Docker / Cloud Run / VPS](./docs/deploy/docker-cloud.md)

---

## License

[MIT](./LICENSE) © Fineleaf Contributors
