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
