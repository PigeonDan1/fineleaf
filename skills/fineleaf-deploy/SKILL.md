---
name: fineleaf-deploy
description: Deploy Fineleaf collaborative paper review for a user's LaTeX project (Local Node, Cloudflare Workers+D1, ChatGPT Sites, or Docker/Cloud Run) and run ongoing human-agent review sync loops.
---

# Fineleaf Deployment & Review Sync Skill

Use this skill when a user wants to set up **Fineleaf** for an academic paper or synchronize review threads with local LaTeX edits.

## Step 1: Clone & Detect Environment

If Fineleaf is not already present, clone `https://github.com/whk-sjtu/fineleaf.git` first, then run:
```bash
python3 src/cli/fineleaf.py doctor --json
```

Before editing infrastructure or deploying, confirm:
1. **Deployment platform**: `local` (Node 24 + `node:sqlite`), `cloudflare` (Workers + D1), `chatgpt-sites`, or `docker` / `cloud-run` / `vps`.
2. **Auth mode (`AUTH_MODE`)**:
   - `none` (local single-user, no login)
   - `passcode` uses role-specific passcodes and a display name. Recommend this mode by default for team review.
   - `accounts` uses persistent accounts and optional role-specific invite codes. Recommend this mode for long-lived multi-user deployments.
3. **Paper folder & LaTeX compilation**: ask for the paper folder (auto-detect the main `.tex`, optional `.bib`/`.bbl`/`.aux`, and compiled `.pdf`). If `doctor` detects no local compiler (`latexmk`/`pdflatex`/`xelatex`/`tectonic`), confirm whether to use Tectonic/TinyTeX, Docker, GitHub Actions (`xu-cheng/latex-action`), or Overleaf Git sync (never send unpublished manuscripts to public remote TeX APIs without consent).
4. **Agent attribution**: preferred `FINELEAF_AGENT_NAME` (e.g., `Claude`, `Codex`, `Gemini`).
5. **Manuscript parser**: if `doctor` shows `latexml_oxide` is missing, offer a simple yes/no confirmation to install it (~22 MB standalone binary, recommended by default) via the checksum-verified command from `doctor` (or fall back to the built-in parser if declined). Keep `parser` at `auto`.

## Step 2: Configure & Build Paper Locally

1. Generate `paper.config.json` and `.env`:
   ```bash
   python3 src/cli/fineleaf.py init --tex <MAIN_TEX> --pdf <MAIN_PDF>
   ```
2. Set `AUTH_MODE`, `SYNC_API_KEY`, `AUTH_TOKEN_SECRET`, and mode-specific env vars in `.env` (chmod `600 .env`).
3. Test parsing locally:
   ```bash
   python3 src/cli/fineleaf.py build --pdf <MAIN_PDF>
   ```
   Review the conversion diagnostics and check sections, equations, figures, tables, footnotes, references, and the PDF map. With the built-in parser, configure any paper-specific formatting macros under `unwrap_macros` or `drop_macros`.

## Step 3: Provision & Deploy Server

Follow the matching platform guide in Fineleaf:
- Local Node 24: `docs/deploy/local.md`
- Cloudflare Workers + D1: `docs/deploy/cloudflare.md`
- ChatGPT Sites: `docs/deploy/chatgpt-sites.md`
- Docker / Google Cloud Run / VPS: `docs/deploy/docker-cloud.md`

Then push initial paper and PDF:
```bash
python3 src/cli/fineleaf.py push-paper
python3 src/cli/fineleaf.py push-pdf <MAIN_PDF>
```

For `AUTH_MODE=accounts`, provision the owner before opening signup.
```bash
python3 src/cli/fineleaf.py user add --username <NAME> --email <EMAIL> --role owner
```

The owner can copy Author and Reviewer `#code=` links using **Share Links**. See `docs/auth-and-sync.md` for role permissions, invite settings, and ownership transfer.

## Step 4: Ongoing Polishing Loop

Run `python3 src/cli/fineleaf.py watch` in the configured paper workspace to process requests from the owner's **Flush** button. The default runner is Codex. To use Claude, pass `--runner claude`. The watcher resumes its local session across requests, saves a private history for new sessions, and reports results in the web workspace. See [Owner-triggered sync](../../docs/workflow.md#owner-triggered-sync).

On each review cycle:
1. `python3 src/cli/fineleaf.py pull` → inspect `data/live_pull.json`.
2. Apply `accepted` suggestions to local `.tex` files; keep track of applied comment IDs.
3. Recompile PDF locally (`latexmk` / `pdflatex`).
4. `python3 src/cli/fineleaf.py build && python3 src/cli/fineleaf.py push-paper --apply <IDs> && python3 src/cli/fineleaf.py push-pdf <MAIN_PDF>`.
5. Reply to `open` threads with `python3 src/cli/fineleaf.py reply <ID> --text "..." --suggestion "..."`.
