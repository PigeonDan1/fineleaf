import collections
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src/cli"))
from latex_parser import build, group, load_config, plain

try:
    import pymupdf
except ImportError:
    pymupdf = None
else:
    from pdf_map import build_map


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
        grid = ElementTree.fromstring(table["html"])
        self.assertEqual(grid.attrib, {"class": "academic-table"})
        self.assertEqual([g.get("span") for g in grid.findall("colgroup")], ["1", "2"])
        method, accuracy = grid.findall("./thead/tr[1]/th")
        self.assertEqual((method.text, method.get("scope"), method.get("rowspan")), ("Method", "col", "2"))
        self.assertEqual((accuracy.text, accuracy.get("scope"), accuracy.get("colspan")), ("Accuracy", "colgroup", "2"))
        self.assertEqual(accuracy.get("class"), "center partial-rule")
        self.assertEqual([th.text for th in grid.findall("./thead/tr[2]/th")], ["Dev", "Test"])
        self.assertEqual([th.text for th in grid.findall("./tbody/tr/th[@scope='row']")], ["One", "Two"])
        self.assertEqual(grid.find("./tbody[2]/tr").get("class"), "group-divider")
        self.assertIn("A &amp; B", table["html"])
        for unwanted in ("9pt", "specialrule", "toprule", "cmidrule", "boldmath"):
            self.assertNotIn(unwanted, table["html"])
        self.assertEqual(paper["blocks"][-1]["id"], "references")

    def test_table_color_macros_rules_and_phantoms(self):
        paper, _ = self.build(r"""
            \documentclass{article}
            \definecolor{wash}{HTML}{DBE7ED}
            \newcommand{\stripe}{\rowcolor{wash}}
            \begin{document}
            \begin{table}\begin{tabular*}{\linewidth}{lcr}
            \toprule \rowcolor[gray]{0.9} Item & \multicolumn{2}{l}{Group} \\
            \cmidrule{2-3} Name & A & B \\
            \midrule \stripe One & \cellcolor{red!20} 2 & 4\phantom{(x)} \\
            \hdashline Two & 5 & \hphantom{z}6 \\
            \noalign{\vskip 2pt} Three & 7 & 8 \\
            \noalign{\hrule} Four & 9 & 10 \\
            \bottomrule\end{tabular*}\end{table}
            \end{document}
        """)
        grid = ElementTree.fromstring(paper["blocks"][0]["html"])
        upper, lower = grid.findall("./thead/tr")
        self.assertEqual(upper[1].get("class"), "text partial-rule")
        self.assertEqual(upper.get("style"), "--table-fill:#e6e6e6")
        self.assertEqual([c.get("class") for c in lower], ["text", "center", "metric"])
        one, two, three, four = grid.findall("./tbody/tr")
        self.assertEqual(one.get("style"), "--table-fill:#DBE7ED")
        self.assertEqual([c.get("style") for c in one],
                         [None, "--table-fill:color-mix(in srgb, red 20%, white)", None])
        self.assertEqual([r.get("class") for r in [two, three, four]], ["dashed-divider", None, "group-divider"])
        self.assertEqual([(r[-1][0].get("class"), r[-1][0].get("aria-hidden")) for r in (one, two)],
                         [("tex-phantom", "true")] * 2)

    def test_wrapped_column_labels(self):
        for extra in ("", r"& & $n<k$ \\"):
            with self.subTest(extra=extra):
                paper, warnings = self.build(r"""
                    \documentclass{IEEEtran}
                    \begin{document}
                    \begin{table}\begin{tabular}{lcr}
                    \toprule
                    \makecell[l]{Layer\\Type} & Complexity & Sequential \\
                    & \emph{per layer} & Operations \\
                """ + extra + r"""
                    \hline
                    & sparse data & \\
                    A & B & C \\
                    \end{tabular}\end{table}
                    \end{document}
                """)
                self.assertEqual(warnings, [])
                grid = ElementTree.fromstring(paper["blocks"][0]["html"])
                self.assertEqual(len(grid.findall("./thead/tr")), 1)
                cells = grid.findall("./thead/tr/th")
                self.assertEqual([(c.get("class"), c.get("scope")) for c in cells],
                                 [("text", "col"), ("center", "col"), ("metric", "col")])
                self.assertEqual(["".join(c.itertext()) for c in cells],
                                 ["Layer Type", "Complexity per layer",
                                  "Sequential Operations" + (" $n<k$" if extra else "")])
                self.assertEqual([len(c.findall("br")) for c in cells], [1, 1, 2 if extra else 1])
                self.assertEqual(cells[1].find("em").text, "per layer")
                if extra:
                    self.assertEqual(cells[2].find("span").get("data-latex"), "n<k")
                self.assertEqual(len(grid.findall("./tbody/tr")), 2)

    def test_ambiguous_or_ruled_header_lines_stay_separate(self):
        for first, second in [
            ("A & B & C", r"\cline{2-2} & detail &"),
            ("A & B & C", r"& \multicolumn{1}{r}{right} &"),
            (r"A & \textbf{} & C", "& new label &"),
            ("A & B & C", "D & E & F"),
            ("A & B & C", r"& detail & \\ & & disconnected"),
        ]:
            with self.subTest(second=second):
                paper, _ = self.build(r"\begin{table}\begin{tabular}{lcc}" + first + r" \\ "
                                      + second + r" \\ \midrule A & B & C \\ \end{tabular}\end{table}")
                grid = ElementTree.fromstring(paper["blocks"][0]["html"])
                self.assertEqual(len(grid.findall("./thead/tr")), 2 + second.count(r"\\"))
                if r"\cline" in second:
                    self.assertEqual(grid.find("./thead/tr/th[2]").get("class"), "center partial-rule")

    def test_tabular_alignment_and_rules_without_an_explicit_header_boundary(self):
        paper, warnings = self.build(r"""
            \begin{table}
            \begin{tabular*}{\linewidth}[t]{@{}|>{\small}p{2em}<{!}m{1em}b{1em}Xl!{~}*{2}{cS[table-format=2.1]}r}
            \hline\rule{0pt}{2ex}
            A & B & C & D & E & F & G & H & I & J \\
            \cline{6-7}
            \hspace*{1em}Indented & 2 & 3 & 4 & 5 & \multicolumn{2}{r}{\bfseries$\boldmath x$} & 8 \\
            \addlinespace[2pt]
            Next & $y$ \\
            \hline
            \end{tabular*}
            \end{table}
        """)
        self.assertEqual(warnings, [])
        grid = ElementTree.fromstring(paper["blocks"][0]["html"])
        self.assertEqual([th.get("class") for th in grid.findall("./thead/tr/th")],
                         ["text"] * 5 + ["center partial-rule", "metric partial-rule", "center", "metric", "metric"])
        label = grid.find("./tbody/tr[1]/th")
        self.assertEqual((label.text, label.get("class")), ("Indented", "text indented-label"))
        span = grid.find("./tbody/tr[1]/td[@colspan='2']")
        self.assertEqual((span.get("class"), span[0].get("data-latex")), ("metric", "x"))
        self.assertEqual(grid.find("./tbody/tr[2]").get("class"), "spaced-row")

    def test_bibliography_commands_insert_one_references_block_before_the_appendix(self):
        self.write("refs.bib", "@article{test, title={Example}, author={A. Reader}, year={2025}}")
        for command in (r"\bibliography{refs}", r"\printbibliography[heading=bibintoc]"):
            with self.subTest(command=command):
                paper, warnings = self.build(r"""
                    \addbibresource{refs.bib}
                    \section{Conclusion}
                    See \cite{test}.
                """ + command + r"""
                    \appendix
                    \section{Extra}
                    Appendix text.
                    \bibliography{refs}
                """)
                self.assertEqual(warnings, [])
                self.assertEqual([b["id"] for b in paper["blocks"]],
                                 ["sec-1", "p-sec-1-1", "references", "sec-A", "p-sec-A-1"])
                self.assertEqual(paper["blocks"][2], {"id": "references", "type": "references",
                                                     "anchor": "references", "section": "", "subsection": ""})
        paper, warnings = self.build(r"\addbibresource{refs.bib} See \cite{test}.")
        self.assertEqual(warnings, [])
        self.assertEqual([b["id"] for b in paper["blocks"]], ["p-front-1", "references"])

    @unittest.skipUnless(pymupdf, "PyMuPDF required")
    def test_missing_pdf_references_heading_preserves_appendix_mapping(self):
        with pymupdf.open() as doc:
            page = doc.new_page()
            page.insert_text((60, 100), "See references in the companion volume.")
            page.insert_text((60, 140), "Appendix")
            data = doc.tobytes()
        mapping = build_map(data, {"blocks": [
            {"id": "references", "type": "references"},
            {"id": "appendix", "type": "section", "title": "Appendix"},
        ]})
        self.assertEqual(list(mapping["blocks"]), ["appendix"])
        self.assertEqual([b["id"] for b in mapping["unmatched"]], ["references"])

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

    def test_newif_revision_macros_and_register_assignments(self):
        self.write("switches.tex", r"\reviewtrue\reviewfalse")
        paper, warnings = self.build(r"""
            \newif\ifreview
            \newif\ifextra
            \input{switches}
            \newcommand{\rev}[1]{\ifreview{\color{revcolor}#1}\else#1\fi}
            \newcommand{\del}[1]{\ifreview{\color{delcolor}\sout{#1}}\else\ignorespaces\fi}
            \newcommand{\res}[2]{#1{\scriptsize $\pm$#2}}
            \newcommand{\pair}[2][default]{[#1: #2]}
            \newcommand{\vect}[2]{\frac{#1}{#2}}
            \newcommand{\emph}[1]{Wrong}
            \newcommand{\literal}[2]{#1/#2}
            \newcommand{\ninth}[9]{#9#1}
            \begin{document}
            \looseness=-1 \parskip=0pt plus 1pt minus 2pt \tolerance=1500
            \widowpenalty=10000 \clubpenalty10000 \tabcolsep=.5em
            \ifreview Outside \ifextra Hidden \else Also hidden\fi
            \else\ifextra Hidden \else Visible\fi\fi
            \del{Obsolete}\rev{ wording}: \res{12}{3}, \pair{value},
            \pair[chosen]{value}, $\vect{p}{q}$ and \emph{emphasis}.
            \literal{\$1\#2}{right}. \ninth{A}{B}{C}{D}{E}{F}{G}{H}{I}.
            \ifextra Never printed \input{unused}\fi
            \rev{\section*{Acknowledgments}
            Supported by the institute.}
            \reviewtrue
            \ifreview Review enabled. \fi\del{Visible in review mode.}
            \end{document}
        """)
        self.assertEqual(warnings, [])
        prose = [b["html"] for b in paper["blocks"] if b["type"] == "paragraph"]
        self.assertEqual(plain(prose[0]), r"Visible wording: 12$\pm$3, [default: value], "
                         r"[chosen: value], $\frac{p}{q}$ and emphasis. $1#2/right. IA.")
        self.assertIn("<em>emphasis</em>", prose[0])
        heading, = [b for b in paper["blocks"] if b["type"] == "section"]
        self.assertEqual(heading["plain_title"], "Acknowledgments")
        self.assertEqual(plain(prose[1]), "Supported by the institute. Review enabled. Visible in review mode.")

    def test_wrappers_across_display_and_bibliography_blocks(self):
        for bibliography in (r"\bibliography{main}", r"\begin{thebibliography}{1}"
                             r"\bibitem{sample} A reference.\end{thebibliography}"):
            with self.subTest(bibliography=bibliography):
                paper, warnings = self.build(r"""
                    \begin{document}
                    \noindent{\textbf{Before the equation
                    \begin{equation} x=1 \end{equation}
                    followed by prose with \{literal braces\}.}}

                    A distinct paragraph.
                    {\small
                """ + bibliography + r"""}
                    After the references.
                    \end{document}
                """)
                self.assertEqual(warnings, [])
                self.assertEqual([b["type"] for b in paper["blocks"]],
                                 ["paragraph", "equation", "paragraph", "paragraph", "references", "paragraph"])
                self.assertEqual([plain(b["html"]) for b in paper["blocks"] if b["type"] == "paragraph"],
                                 ["Before the equation", "followed by prose with {literal braces}.",
                                  "A distinct paragraph.", "After the references."])
        with self.assertRaisesRegex(ValueError, "Unclosed LaTeX group"):
            group("{broken", 0)

    def test_wrapped_and_multi_caption_floats_with_appendix_counters(self):
        for name in ("wrapped", "first", "second", "mixed", "appendix"):
            (self.root / f"{name}.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" '
                                                  'width="100" height="60"/>', encoding="utf-8")
        paper, warnings = self.build(r"""
            \begin{document}
            \section{Main}
            \begin{wrapfigure}[8]{r}[2pt]{.4\linewidth}
              \includegraphics{wrapped.svg}
              \caption{Wrapped figure}\label{fig:wrapped}
            \end{wrapfigure}
            \begin{wraptable}{l}{.3\linewidth}
              \caption{Wrapped table}\label{tab:wrapped}
              \begin{tabular}{l} Wrapped row \end{tabular}
            \end{wraptable}
            \begin{figure*}
              \includegraphics{first.svg}
              \caption{First plot}\label{fig:first}
              \includegraphics{second.svg}
              \caption{Second plot}\label{fig:second}
            \end{figure*}
            \begin{figure*}
              \begin{minipage}{.32\linewidth}
                \captionof{table}{Left table}\label{tab:left}
                \begin{tabular}{l} Left row \end{tabular}
              \end{minipage}
              \begin{minipage}{.32\linewidth}
                \includegraphics{mixed.svg}
                \captionof{figure}{Middle figure}\label{fig:middle}
              \end{minipage}
              \begin{minipage}{.32\linewidth}
                \captionof{table}{Right table}\label{tab:right}
                \begin{tabular}{l} Right row \end{tabular}
              \end{minipage}
            \end{figure*}
            \autoref{tab:left,fig:middle,tab:right,fig:first,fig:second}.

            \appendix
            \counterwithin{table}{section}
            \numberwithin{figure}{section}
            \renewcommand{\thetable}{\thesection\arabic{table}}
            \section{First appendix}
            \setcounter{table}{0}
            \begin{table}\caption{First appendix table}\end{table}
            \setcounter{table}{0}
            \begin{table}\caption{Reset appendix table}\end{table}
            \section{Second appendix}
            \begin{table}\caption{Second appendix table}\end{table}
            \begin{figure}
              \includegraphics{appendix.svg}\caption{Appendix figure}
            \end{figure}
            \end{document}
        """)
        self.assertEqual(warnings, [])
        floats = [b for b in paper["blocks"] if b["type"] in {"table", "figure"}]
        self.assertEqual([(b["id"], b["number"], plain(b["caption"])) for b in floats], [
            ("figure-1", "1", "Wrapped figure"), ("table-1", "1", "Wrapped table"),
            ("figure-2", "2", "First plot"), ("figure-3", "3", "Second plot"),
            ("table-2", "2", "Left table"), ("figure-4", "4", "Middle figure"), ("table-3", "3", "Right table"),
            ("table-A1", "A1", "First appendix table"), ("table-A1-2", "A1", "Reset appendix table"),
            ("table-B1", "B1", "Second appendix table"), ("figure-B.1", "B.1", "Appendix figure"),
        ])
        self.assertEqual([b["src"] for b in floats if b["type"] == "figure"],
                         [f"figures/{name}.svg" for name in ("wrapped", "first", "second", "mixed", "appendix")])
        self.assertTrue(all("images" not in b for b in floats))
        self.assertEqual([plain(b["html"]) for b in floats if b.get("html")], ["Wrapped row", "Left row", "Right row"])
        paragraph, = [b["html"] for b in paper["blocks"] if b["type"] == "paragraph"]
        self.assertEqual(plain(paragraph), "Table 2, Figure 4, Table 3, Figure 2, Figure 3.")
        self.assertIn('href="#figure-3"', paragraph)

    @unittest.skipUnless(pymupdf, "PyMuPDF required")
    def test_pdf_map_matches_appendix_floats_and_separates_neighboring_artwork(self):
        with pymupdf.open() as doc:
            page = doc.new_page(width=600, height=700)
            # The wide plot is nearly as close as the true, tall plot.
            page.draw_rect(pymupdf.Rect(70, 70, 200, 230))
            page.draw_rect(pymupdf.Rect(70, 261, 530, 308))
            page.insert_text((70, 246), "Figure B.1. Tall validation plot.", fontsize=10)
            page.insert_text((70, 321), "Figure S1. Wide validation plot.", fontsize=10)
            page.draw_rect(pymupdf.Rect(70, 348, 190, 483))
            page.insert_text((207, 395), "Figure A-1. Wrapped validation plot.", fontsize=10)
            page.insert_text((70, 520), "Table A1. Measurements from the validation", fontsize=10)
            page.insert_text((330, 530), "An unrelated line in the right-hand column.", fontsize=10)
            page.insert_text((70, 532), "run for models with different settings.", fontsize=10)
            for y in (544, 581):
                page.draw_line((70, y), (300, y))
            for y, name, value in ((556, "Method", "Accuracy"), (572, "Baseline", "0.8")):
                page.insert_text((73, y), name, fontsize=9)
                page.insert_text((240, y), value, fontsize=9)
            pdf = doc.tobytes()
        paper = {"blocks": [
            {"id": "figure-B1", "type": "figure", "number": "B1", "caption": "Tall validation plot.",
             "width": 130, "height": 160},
            {"id": "figure-S1", "type": "figure", "number": "S1", "caption": "Wide validation plot.",
             "width": 460, "height": 47},
            {"id": "figure-A1", "type": "figure", "number": "A1", "caption": "Wrapped validation plot.",
             "width": 120, "height": 135},
            {"id": "table-A1", "type": "table", "number": "A-1",
             "caption": "Measurements from the validation run for models with different settings.",
             "html": "<table><tr><th>Method</th><th>Accuracy</th></tr><tr><td>Baseline</td><td>0.8</td></tr></table>"},
        ]}
        mapping = build_map(pdf, paper)
        self.assertEqual(mapping["unmatched"], [])
        for ident, expected in (("figure-B1", 70), ("figure-S1", 261), ("figure-A1", 348), ("table-A1", None)):
            rect = mapping["blocks"][ident]["regions"][0]["rect"]
            if expected is not None:
                self.assertAlmostEqual(rect[1] * 700, expected, places=3)
            else:
                self.assertAlmostEqual(rect[3] * 700, 581, places=3)
                self.assertAlmostEqual(rect[2], 0.5, places=3)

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
        tail = ["sec-7", "p-sec-7-1", "p-sec-7-2", "p-sec-7-3", "p-sec-7-4", "references",
                "sec-attention-visualizations", "figure-3", "figure-4", "figure-5"]
        self.assertEqual([b["id"] for b in paper["blocks"][-len(tail):]], tail)
        tables = [b for b in paper["blocks"] if b["type"] == "table"]
        self.assertEqual([b["number"] for b in tables], ["1", "2", "3", "4"])
        grids = [ElementTree.fromstring(b["html"]) for b in tables]
        for grid, header_rows, row_groups in zip(grids, [1, 2, 2, 1], [1, 3, 7, 5]):
            self.assertEqual(grid.get("class"), "academic-table")
            self.assertEqual(len(grid.findall("./thead/tr")), header_rows)
            self.assertEqual(len(grid.findall("./tbody")), row_groups)
            self.assertEqual(len(grid.findall("./tbody/tr[@class='group-divider']")), row_groups - 1)
        self.assertEqual("".join(grids[0].find("./thead/tr/th[3]").itertext()), "Sequential Operations")
        self.assertEqual([th.text for th in grids[1].findall(".//th[@class='center partial-rule']")],
                         ["BLEU", "Training Cost (FLOPs)"])
        self.assertIsNotNone(grids[1].find(r".//span[@data-latex='3.3\cdot10^{18}']"))
        self.assertEqual([th.text for th in grids[2].findall("./tbody/tr/th[@scope='rowgroup']")],
                         ["(A)", "(B)", "(C)", "(D)"])
        self.assertEqual(grids[3].find("./thead/tr/th").text, "Parser")
        images = [image for b in paper["blocks"] if b["type"] == "figure" for image in b.get("images", [b])]
        self.assertEqual(len(images), 8)
        for image in images:
            self.assertTrue(image["src"].endswith(".png"))
            self.assertTrue((self.root / image["src"]).is_file())
            self.assertGreater(image["width"], 0)
            self.assertGreater(image["height"], 0)
        self.assertIn("applications", " ".join(plain(b.get("title", "")).lower() for b in paper["blocks"]))
        pdf = source / "paper.pdf"
        if pdf.is_file():
            mapping = build_map(pdf.read_bytes(), paper)
            self.assertEqual(len(mapping["pages"]), 15)
            self.assertEqual(mapping["unmatched"], [])
            self.assertEqual(set(mapping["blocks"]), {b["id"] for b in paper["blocks"]})
            self.assertEqual([mapping["blocks"][key]["regions"][0]["page"] for key in tail[-5:]],
                             [10, 13, 13, 14, 15])
