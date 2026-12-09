---
name: fineleaf-review
description: >-
  Run and synchronize a local Fineleaf 4-pane LaTeX/PDF review workspace inside
  Antigravity's native side pane. Use when setting up Fineleaf for a manuscript,
  pulling reviewer comments, applying accepted edits to LaTeX sources, or
  pushing updated HTML and PDF snapshots back to the review pane.
---

# Fineleaf Paper Review Workflow

This skill coordinates local LaTeX editing with the **Fineleaf Paper Review**
Antigravity sidecar pane (`sidecar://fineleaf/fineleaf/`).

## Prerequisites

1. A local Fineleaf checkout with `paper.config.json` and `.env` initialized for
   the user's manuscript (`python3 src/cli/fineleaf.py init --tex ... --pdf ...`).
2. Node.js `>= 24` (for built-in `node:sqlite`) and Python `>= 3.10` with
   `pymupdf` (plus a local LaTeX compiler such as `tectonic` or `latexmk`).
3. Classic sidecar bundles built via `integrations/antigravity/scripts/setup.sh`.

## Privacy & Safety Rules

- **Never** send unpublished `.tex` manuscripts to public remote TeX APIs; use a
  local compiler (`tectonic`, `latexmk`, `pdflatex`, `xelatex`, or `lualatex`).
- **Never** print or commit `.env`, `SYNC_API_KEY`, `AUTH_TOKEN_SECRET`, or
  `config.local.json`.
- Always set `NO_PROXY=127.0.0.1,localhost` when calling the local CLI bridge in
  environments that configure an outbound HTTP proxy.

## Standard Human–Agent Polishing Loop

1. **Open the side pane**: When the `fineleaf/fineleaf` sidecar is enabled and
   running, surface a one-click pill to the user:
   `[Fineleaf Paper Review](sidecar://fineleaf/fineleaf/)`
2. **Pull latest comments**:
   ```bash
   NO_PROXY=127.0.0.1,localhost python3 src/cli/fineleaf.py pull
   ```
   Inspect `data/live_pull.json` for open threads, user replies, and
   `status: "accepted"` proposals.
3. **Edit or reply**:
   - For discussion threads that need clarification or a rewrite proposal, post
     an AI-attributed reply:
     ```bash
     NO_PROXY=127.0.0.1,localhost python3 src/cli/fineleaf.py reply <comment_id> \
       --text "Rationale..." --suggestion "Proposed replacement..."
     ```
   - For accepted proposals or explicit edit instructions, update the local
     `.tex` manuscript directly.
4. **Recompile & push back**:
   - Compile the manuscript locally (`tectonic --keep-intermediates main.tex` or
     `latexmk -pdf main.tex`).
   - Rebuild Fineleaf's HTML blocks and PDF coordinate map, then push both and
     archive applied threads:
     ```bash
     NO_PROXY=127.0.0.1,localhost python3 src/cli/fineleaf.py build --pdf /path/to/main.pdf
     NO_PROXY=127.0.0.1,localhost python3 src/cli/fineleaf.py push-paper --paper public/paper_data.json --apply <id1,id2>
     NO_PROXY=127.0.0.1,localhost python3 src/cli/fineleaf.py push-pdf /path/to/main.pdf --map data/pdf_map.json
     ```
   - The side pane polls `/api/state` automatically and refreshes in place.
