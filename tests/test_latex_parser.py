import collections
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src/cli"))
from latex_parser import build, load_config, plain

try:
    import pymupdf
except ImportError:
    pymupdf = None


class ParserTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def write(self, path, text):
        path = self.root / path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return path

    def build(self, source, **values):
        tex = self.write("main.tex", source)
        config = load_config(self.root / "paper.config.json", tex=tex, **values)
        return build(config)

    def test_inline_math_markup_in_prose_tables_captions_and_footnotes(self):
        paper, warnings = self.build(r"""
            \documentclass{article}
            \title{Math fixture}
            \begin{document}
            \section{Results}
            Compare $x<y$ and \(z' > 0\), with \nicefrac{1}{2} and \frac{2}{3}.
            \footnote{A quoted operator $\text{"A" \& B}$ in a note.}

            \begin{table}
            \caption{Scores for $a>b$.}
            \begin{tabular}{ll}
            Metric & Value \\
            Ratio & $r<1$ \\
            \end{tabular}
            \end{table}
            \end{document}
        """)
        self.assertEqual(warnings, [])
        paragraph, table = paper["blocks"][1:]
        cases = (
            (paragraph["html"], "x&lt;y"),
            (paragraph["html"], "z&#x27; &gt; 0"),
            (paragraph["html"], r"\frac{1}{2}"),
            (paragraph["html"], r"\frac{2}{3}"),
            (table["caption"], "a&gt;b"),
            (table["html"], "r&lt;1"),
            (paper["footnotes"][0]["html"], r"\text{&quot;A&quot; \&amp; B}"),
        )
        for markup, escaped in cases:
            with self.subTest(expr=escaped):
                self.assertIn(f'<span class="math-inline" data-latex="{escaped}">${escaped}$</span>', markup)

    def test_ieee_macros_rich_text_and_nested_inputs(self):
        self.write("parts/one.tex", r"""
            \section{Introduction}\label{sec:intro}
            \input{pieces/two}
        """)
        self.write("pieces/two.tex", r"""
            \subsection{Method}\label{sec:method}
            \subsubsection{Detail}
            Our \word{} \marked{method} is \emph{stable}, \textbf{fast} and \underline{safe}.
            See \autoref{sec:intro}, \cref{sec:method}, \Cref{sec:method}, \eqref{eq:model}, and
            \ref{sec:intro} on page \pageref{sec:intro}.
            Report rate \nicefrac{1}{2} uses \textcolor{red}{red text}, \url{https://example.org}
            and \href{https://example.org}{label}. 20\% is readable. % remove this
            Word% comment joins a word
            Break. \notehidden{REMOVE} \plaincustom{Visible}
            \footnote{A note with \emph{emphasis}.}

            \begin{align}
            x &= \vecv{x} + \replaceMe \label{eq:model} \\
            y &= 1 \notag \\
            z &= 2
            \end{align}
            \begin{enumerate}
            \item First choice.
            \item Second choice.
            \end{enumerate}
            \section*{Acknowledgments}
            We thank our collaborators.
        """)
        self.write("main.aux", r"""
            \newlabel{sec:intro}{{IV}{3}{Introduction}{section.4}{}}
            \newlabel{eq:model}{{5}{3}{}{equation.5}{}}
        """)
        paper, warnings = self.build(r"""
            \documentclass[conference]{IEEEtran}
            \title{Reliable \textbf{Methods}}
            \author{\IEEEauthorblockN{Ada Reader\thanks{Funded by a test grant.}}
                    \IEEEauthorblockA{Example University\\ada@example.org}
                    \And \IEEEauthorblockN{Anne Editor}\IEEEauthorblockA{Example Lab}}
            \newcommand{\word}{clear}
            \newcommand\marked[1]{\textit{#1}}
            \newcommand{\vecv}[1]{\mathbf{#1}}
            \begin{document}
            \maketitle
            \begin{abstract}An IEEE abstract.\end{abstract}
            \begin{IEEEkeywords}Anchors, layout.\end{IEEEkeywords}
            % \input{missing-file}
            \include{parts/one}
            \end{document}
        """, drop_macros={"notehidden": 1}, unwrap_macros={"plaincustom": 1},
            math_macros={"replaceMe": "42"})
        self.assertEqual(warnings, [])
        self.assertEqual(paper["title"], "Reliable Methods")
        self.assertEqual(paper["authors"], "Ada Reader, Anne Editor")
        self.assertIn("Example Lab", paper["affiliation"])
        self.assertEqual(len(paper["footnotes"]), 2)
        blocks = paper["blocks"]
        self.assertEqual([b["type"] for b in blocks[:2]], ["abstract", "keywords"])
        self.assertEqual([b["number"] for b in blocks if b["type"] == "section"], ["IV", ""])
        self.assertEqual(next(b["number"] for b in blocks if b["type"] == "subsection"), "A")
        paragraph = next(b["html"] for b in blocks if b["type"] == "paragraph")
        for expected in ("clear <em>method</em>", "<strong>fast</strong>", "Section IV", "section A",
                         "(5)", 'data-fn="2"', "WordBreak.", "20%", "Visible", "label",
                         r"\frac{1}{2}"):
            self.assertIn(expected, paragraph)
        self.assertNotIn("REMOVE", paragraph)
        self.assertNotIn("remove this", paragraph)
        equation = next(b for b in blocks if b["type"] == "equation")
        self.assertIn(r"\mathbf{x}", equation["latex"])
        self.assertIn("42", equation["latex"])
        self.assertEqual(equation["number"], "5")
        items = next(b for b in blocks if b["type"] == "itemize")
        self.assertEqual(items["items"], ["First choice.", "Second choice."])
        self.assertTrue(items["ordered"])

    def test_neurips_bib_bbl_and_table_spanning(self):
        bib = self.write("refs.bib", r"""
            @string{journalname = "Example Journal"}
            @article{bibonly, title = {A {Nested} Title}, author = {R. Writer and A. Author},
                       journal = journalname, year = {2024}}
        """)
        bbl = self.write("refs.bbl", r"""
            \begin{thebibliography}{1}
            \bibitem[Smith(2022)]{smith}
            Anita Smith. \emph{A compiled reference.} 2022.
            \end{thebibliography}
        """)
        paper, warnings = self.build(r"""
            \documentclass{article}
            \usepackage{neurips_2025}
            \title{Numeric Example}
            \author{Ada Reader\\Example Lab\\\texttt{ada@example.org}\And
                    Ren Editor\\Example Institute\AND Dana Writer}
            \begin{document}
            \maketitle
            \section{Overview}
            Reading \citet{smith}, \citep[see][p.~3]{bibonly}, \citealp{inline}, and \citealt{smith}.
            See \ref{tab:sample}.
            \begin{table*}
            \caption{A small test table}\label{tab:sample}
            \begin{center}\resizebox{\textwidth}{!}{
            \begin{tabularx}{\textwidth}{lXX}
            \toprule
            \multirow{2}{*}{Method} & \multicolumn{2}{c}{Accuracy} \\
            \cmidrule(lr){2-3}
            & Dev & Test\\
            \midrule
            \rule{0pt}{9pt} One & \boldmath$0.5$ & 0.6\\
            \specialrule{1pt}{0pt}{0pt}
            Two & A \& B & 0.7\\
            \hline
            \end{tabularx}}\end{center}
            \begin{tablenotes}\item A note.\end{tablenotes}
            \end{table*}
            \begin{thebibliography}{1}
            \bibitem{inline} R. Author. An inline reference. 2025.
            \end{thebibliography}
            \end{document}
        """, bib=bib, bbl=bbl)
        self.assertEqual(warnings, [])
        self.assertEqual(paper["authors"], "Ada Reader, Ren Editor, Dana Writer")
        self.assertEqual(paper["affiliation"], "Example Lab; Example Institute")
        self.assertEqual(paper["blocks"][0]["number"], "1")
        self.assertEqual({r["key"] for r in paper["references"]}, {"smith", "bibonly", "inline"})
        self.assertIn("A Nested Title", next(r["text"] for r in paper["references"] if r["key"] == "bibonly"))
        self.assertIn("Smith (2022)", paper["blocks"][1]["html"])
        self.assertIn('href="#table-1">1</a>', paper["blocks"][1]["html"])
        table = paper["blocks"][2]
        self.assertEqual(table["note"], "A note.")
        self.assertIn('<th rowspan="2">Method</th><th colspan="2">Accuracy</th>', table["html"])
        self.assertIn("<tr><td>Dev</td><td>Test</td></tr>", table["html"])
        self.assertIn("A &amp; B", table["html"])
        for unwanted in ("9pt", "specialrule", "toprule", "cmidrule", "boldmath"):
            self.assertNotIn(unwanted, table["html"])

    @unittest.skipUnless(pymupdf, "PyMuPDF required")
    def test_graphicspath_overrides_multiple_images_and_cropped_pdf(self):
        self.write("assets/illustration.svg", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 20"></svg>')
        with pymupdf.open() as doc:
            pg = doc.new_page(width=100, height=90)
            pg.draw_rect(pymupdf.Rect(5, 5, 85, 75))
            doc.save(self.root / "panel.pdf")
        mapping = self.write("graphics.json", json.dumps({"alternate": "panel.pdf"}))
        paper, warnings = self.build(r"""
            \documentclass{article}
            \title{Figures}\author{Ada Author}
            \graphicspath{{assets/}}
            \begin{document}
            \section{Illustrations}
            \begin{figure*}
            \begin{minipage}{0.4\textwidth}
            \includegraphics{illustration}
            \end{minipage}
            \begin{minipage}{0.4\textwidth}
            \includegraphics[width=\textwidth,trim=10 5 10 5,clip]{alternate}
            \end{minipage}
            \caption{Two example panels}
            \end{figure*}
            \end{document}
        """, figure_map=mapping)
        self.assertEqual(warnings, [])
        images = paper["blocks"][1]["images"]
        self.assertEqual(images[0], {"src": "figures/illustration.svg", "width": 30, "height": 20})
        self.assertEqual(images[1]["src"], "figures/panel.png")
        self.assertEqual((images[1]["width"], images[1]["height"]), (223, 224))
        self.assertTrue((self.root / "public" / images[1]["src"]).is_file())

    def test_document_metadata_and_keywords_before_maketitle(self):
        paper, warnings = self.build(r"""
            \documentclass{article}
            \begin{document}
            \title{Metadata in the Document}
            \author{T. Author}
            \affiliation{A Research Institute}
            \begin{abstract}
            The metadata appears alongside the abstract.
            \end{abstract}
            \keywords{Analysis, testing}
            \maketitle
            \section{Main}
            A {\em group with

            a paragraph break} remains readable.
            \end{document}
        """)
        self.assertEqual(warnings, [])
        self.assertEqual(paper["title"], "Metadata in the Document")
        self.assertEqual(paper["authors"], "T. Author")
        self.assertEqual(paper["affiliation"], "A Research Institute")
        self.assertEqual([b["type"] for b in paper["blocks"]], ["abstract", "keywords", "section", "paragraph"])
        self.assertIn("group with a paragraph break", paper["blocks"][-1]["html"])

    def test_circular_input_fails_with_a_path(self):
        self.write("include.tex", r"\input{main}")
        with self.assertRaisesRegex(ValueError, "Circular LaTeX input"):
            self.build(r"\input{include}")

    @unittest.skipUnless(pymupdf, "PyMuPDF required")
    def test_attention_is_all_you_need(self):
        demo = load_config(ROOT / "demo/paper.config.json")
        source = Path(os.environ.get("FINELEAF_DEMO_SOURCE_DIR", demo["tex"].parent.parent))
        tex = source / "tex/ms.tex"
        if not tex.is_file():
            self.skipTest("Attention Is All You Need source is unavailable")
        demo.update(tex=tex, out=self.root / "paper_data.json", figures_dir=self.root / "figures")
        paper, warnings = build(demo)
        self.assertEqual(warnings, [])
        self.assertEqual(paper["title"], "Attention Is All You Need")
        self.assertEqual(len(paper["references"]), 40)
        self.assertEqual(len(paper["footnotes"]), 5)
        sections = [b for b in paper["blocks"] if b["type"] == "section"]
        self.assertEqual([b["number"] for b in sections], list(map(str, range(1, 8))) + [""])
        self.assertIn("Visualizations", sections[-1]["plain_title"])
        self.assertEqual(collections.Counter(b["type"] for b in paper["blocks"])["equation"], 5)
        self.assertEqual([b["number"] for b in paper["blocks"] if b["type"] == "table"], ["1", "2", "3", "4"])
        images = [image for b in paper["blocks"] if b["type"] == "figure" for image in b.get("images", [b])]
        self.assertEqual(len(images), 8)
        for image in images:
            self.assertTrue(image["src"].endswith(".png"))
            self.assertTrue((self.root / image["src"]).is_file())
            self.assertGreater(image["width"], 0)
            self.assertGreater(image["height"], 0)
        self.assertIn("applications", " ".join(plain(b.get("title", "")).lower() for b in paper["blocks"]))
