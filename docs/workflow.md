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
   - Clicking **Accept & Preview** on the root proposal or on any reply marks the thread `accepted` (`acceptedSource = "root" | replyId`) and renders the replacement inline in the manuscript without modifying `.tex` files yet.
   - Co-authors can toggle preview on/off (`Undo`) or switch between competing reply proposals at any time before syncing back to LaTeX.
4. **Status Lifecycle**:
   - `open` → waiting for decision or agent/human response
   - `accepted` → approved for the next `.tex` edit pass
   - `dismissed` → closed without editing (still searchable under the **Dismissed** filter and restorable anytime)
   - `archived` → cleanly applied to `.tex` and synced via `push-paper --apply <ids>`

---

## 2. Synchronized Reading & Layout Sharing

- **4 Independent Panes**: Toggle **TOC**, **PDF**, **Text**, and **Notes** in the top bar (PDF and Text cannot both be hidden).
- **Bidirectional PDF Sync**: When both PDF and Text are visible, scrolling either pane smoothly aligns the other. Current visible paragraphs, equations, and on-screen figures/tables are highlighted in restrained cobalt on the PDF canvas.
- **Shareable URLs (`?panes=...`)**: Toggling panes updates the browser URL via `history.replaceState` (e.g. `?panes=pdf,text,comments`). Share that link with co-authors — even first-time visitors who must pass login will land directly on your chosen pane configuration.
- **Footnote Popover Annotations**: Hover or click any footnote marker to pin its popover, then highlight text directly inside the popover to start a thread.

---

## 3. Sync Cycle With Your Local LaTeX Repo

```bash
# 1. Fetch latest review state & threads
python3 src/cli/fineleaf.py pull

# 2. Edit your local .tex files for accepted threads, then compile PDF locally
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
