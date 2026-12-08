# Fineleaf Polishing Workflow

Fineleaf bridges **collaborative web review** and **local LaTeX compilation** without forcing authors out of their TeX toolchain or Git repository.

---

## 1. Anatomy of a Thread

Each annotation in Fineleaf is a self-contained revision thread anchored to an exact normalized character span inside a paper block (`blockId`, `anchorExact`, `prefix`, `suffix`, `anchorOffset`):

1. **Root Comment** (created by a human co-author or an AI review pass):
   - Optional short title
   - Natural-language critique or instruction
   - Optional replacement text (`suggestion`) supporting inline `$...$` KaTeX math and `\cite{...}`
2. **Replies** (multi-turn discussion):
   - Any human collaborator or AI agent can reply with clarifications, alternative phrasings, or revised `suggestion` text.
3. **Inline Acceptance Preview**:
   - Clicking **Accept** on the root proposal or on any reply marks the thread `accepted` (`acceptedSource = "root" | replyId`) and renders the replacement inline in the manuscript without modifying `.tex` files yet.
   - Co-authors can toggle preview on/off (`Undo`) or switch between competing reply proposals at any time before syncing back to LaTeX.
4. **Status Lifecycle**:
   - `open` → waiting for decision or agent/human response
   - `accepted` → approved for the next `.tex` edit pass
   - `dismissed` → closed without editing (still searchable under the **Dismissed** filter and restorable anytime)
   - `archived` → cleanly applied to `.tex` and synced via `push-paper --apply <ids>`

---

## 2. Synchronized Reading & Layout Sharing

- **4 Independent Panes**: Toggle **TOC**, **PDF**, **HTML**, and **Notes** in the top bar (PDF and HTML cannot both be hidden).
- **Bidirectional PDF Sync**: When both PDF and Text are visible, scrolling either pane smoothly aligns the other. Current visible paragraphs, equations, and on-screen figures/tables are highlighted in restrained cobalt on the PDF canvas.
- **Shareable URLs (`?panes=...`)**: Toggling panes updates the browser URL via `history.replaceState` (e.g. `?panes=pdf,text,comments`). Share that link with co-authors — even first-time visitors who must pass login will land directly on your chosen pane configuration.
- **Footnote Popover Annotations**: Hover or click any footnote marker to pin its popover, then highlight text directly inside the popover to start a thread.

---

## 3. Sync Cycle With Your Local LaTeX Repo

```bash
# 1. Fetch latest review state & threads
python3 src/cli/fineleaf.py pull

# 2. Edit your local .tex files for accepted threads, then compile PDF
# (Use your installed TeX compiler, Tectonic, Docker, Overleaf Git sync, or GitHub Actions)
latexmk -pdf main.tex

# 3. Rebuild semantic paper_data.json, archive applied threads, and sync
python3 src/cli/fineleaf.py build
python3 src/cli/fineleaf.py push-paper --apply c-101,u-2f4a
python3 src/cli/fineleaf.py push-pdf outputs/main.pdf

# 4. Reply to open threads where co-authors asked questions
python3 src/cli/fineleaf.py reply c-105 \
  --text "Tightened the variance explanation as requested." \
  --suggestion "To restore unit variance for large $d_k$, we scale dot products by $\\frac{1}{\\sqrt{d_k}}$."
```

Unchanged blocks retain exact offsets; moved blocks re-locate via surrounding context (`prefix`/`suffix`); genuinely rewritten open targets are surfaced cleanly as **Source changed** (`orphaned`) so nothing silently misaligns.

### Owner-triggered sync

Start a watcher in the local paper workspace. Configure the paper, local compiler, and [sync credentials](auth-and-sync.md#sync-authentication) before starting it.

```bash
python3 src/cli/fineleaf.py watch
```

In the web workspace, choose **Flush** in the **Notes** header. Clicking **Flush** opens a confirmation popover showing how many accepted edits and open threads the request will include, optional instructions, active status, and a cancel action for queued requests. You can also write an instruction to send with the request or queue an instruction on its own. The **Notes** header shows when a request is queued or running, and the owner can see the last result in the popover.

The watcher claims one request at a time. Before each run it writes the current review state to `data/live_pull.json` and passes the runner the thread IDs captured when the owner clicked **Flush**. The runner checks that the threads are still eligible, applies accepted edits locally, compiles the paper, publishes the updates, and replies to relevant open threads.

The watcher defaults to Codex. Use `--runner claude` for Claude or give a local executable to `--runner custom --cmd 'review-agent {prompt_file} {pull_file}'`. A custom command can also use `{flush_id}`, `{session_id}`, and `{memory_file}`. Fineleaf substitutes the placeholders in separate arguments after splitting the command. The executable can return a JSON object with `session_id` and `summary` on standard output. If a custom runner finds that its session has expired before starting work, it can return `{"error":"session_expired"}` and exit with a nonzero status to request one fresh run.

By default, Codex and Claude resume the last session. Use `--fresh` to start a new session on each flush or `--max-turns N` to rotate after N turns. New sessions receive recent history from `watch_memory.md`. Fineleaf stores that history, `watch_state.json`, and the pending claim under `data/watch/` for each paper configuration and server. If resuming reports an unavailable session before starting work, the watcher refreshes the review state and retries once in a new session.

Set `--interval 5` to poll every five seconds, `--once` to check the queue once, `--pull-out PATH` to change the pulled-state file, or `--config PATH` to choose the paper configuration. Run one watcher per paper directory. Agent runs have no deadline. On Ctrl+C or SIGTERM, a running agent can finish and report its result before the watcher exits. If the watcher is killed while the runner is active, the runner holds the directory lock until it exits. Afterward, restarting the watcher marks that flush as failed so the owner can inspect any edits or replies it already made. A restart can also recover a lost claim response or retry a saved completion.

---

## Choosing a manuscript parser

Run `python3 src/cli/fineleaf.py doctor --json` to find the local LaTeXML-oxide binary and version. If it's missing, the report includes a checksum-verified install command for supported Linux and macOS platforms or links to the release assets. LaTeXML-oxide is an optional local binary, about 22 MB for the Linux download.

Set `parser` in `paper.config.json`. Both `build` and `push-paper` accept a `--parser` override.

| Setting | Behavior |
|---|---|
| `auto` | Checks `FINELEAF_LATEXML_BIN`, then `PATH`, then the user's local bin directory. Uses the built-in parser if no executable is found. |
| `latexml` | Requires LaTeXML-oxide and reports conversion errors. |
| `builtin` | Uses Fineleaf's Python parser. This also keeps existing block IDs consistent when a new converter is installed. |

LaTeXML-oxide is recommended for manuscripts with custom macros, local styles, theorems, algorithms, or TikZ. Review its diagnostics and the generated page before publishing. If the converter cannot render a figure, supplying the compiled PDF lets Fineleaf try to recover the artwork from the region near its caption. PyMuPDF is required for that recovery and for PDF figure files.

## 4. Choosing a LaTeX Compiler

Fineleaf leaves `.tex → .pdf` compilation to your preferred workflow instead of bundling a multi-gigabyte TeX distribution. Run `python3 src/cli/fineleaf.py doctor` to see what is already available:

| Option | Footprint | Best For | Notes |
|---|---|---|---|
| **Existing Local TeX** (`latexmk`, `pdflatex`, `xelatex`, `lualatex`) | Already installed | Repos with an existing local TeX setup | Fastest local rebuild loop. |
| **Lightweight Local Engine** ([Tectonic](https://tectonic-typesetting.github.io/) / [TinyTeX](https://yihui.org/tinytex/)) | ~15–100 MB | Fresh machines without full TeX Live | Tectonic downloads packages automatically on first compile. |
| **Git-Backed CI / Overleaf** (`xu-cheng/latex-action` on GitHub Actions, Overleaf Git Sync, or `texlive/texlive` Docker) | 0 local TeX | Teams keeping TeX off local machines | Keeps private manuscripts inside your own repository/containers. |
| **Public Remote TeX APIs** (e.g., `texlive.net`) | 0 local TeX | Public snippet experiments only | **Privacy caution**: sends source files to third-party public servers; avoid for unpublished papers. |
