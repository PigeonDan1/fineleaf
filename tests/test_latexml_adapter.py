import base64
import json
from pathlib import Path
import os
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src/cli"))
import fineleaf
import latexml_adapter as adapter
from latex_parser import load_config


FIXTURE = ROOT / "tests/fixtures/latexml-paper.html"
PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j4ioAAAAASUVORK5CYII="


class AdapterTests(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.tex = self.root / "main.tex"
        self.config = load_config(self.root / "paper.config.json", tex=self.tex)

    def test_semantic_html_matches_the_review_schema(self):
        (self.root / "panel.png").write_bytes(base64.b64decode(PNG))
        converter = adapter.Adapter(self.config, self.root, {"S1.F1.g1": ("panel.png", "")},
                                    {"bib.bib1": "writer2026"}, {"S1.E1": ["LABEL:eq:demo"]})
        paper = converter.render(FIXTURE.read_text(encoding="utf-8"))
        blocks = {block["id"]: block for block in paper["blocks"]}
        self.assertEqual(list(blocks), [
            "abstract", "sec-1", "p-sec-1-1", "eq-1", "p-sec-1-2", "subsec-1.1", "p-subsec-1.1-1",
            "p-subsec-1.1-2", "p-subsec-1.1-3", "list", "table-1", "figure-1",
            "references",
        ])
        self.assertEqual(paper["title"], "Fidelity Fixture")
        self.assertEqual(paper["authors"], "Ada Example")
        self.assertEqual(paper["affiliation"], "Example University")
        self.assertEqual(paper["slug"], "fidelity-fixture")
        self.assertIn("First sentence.  Second sentence.", blocks["abstract"]["html"])
        self.assertIn('data-latex="x^{2}"', blocks["p-sec-1-1"]["html"])
        self.assertIn('href="#ref-writer2026"', blocks["p-sec-1-1"]["html"])
        self.assertIn('href="#eq-1"', blocks["p-sec-1-1"]["html"])
        self.assertIn('href="#fn-1"', blocks["p-sec-1-1"]["html"])
        self.assertNotIn("alert", blocks["p-sec-1-1"]["html"])
        self.assertEqual(blocks["eq-1"]["numbers"], ["1", "2"])
        self.assertEqual(blocks["eq-1"]["latex"], r"\begin{aligned}a & =b \\ c & =d\end{aligned}")
        self.assertIn('href="#p-subsec-1.1-1"', blocks["p-sec-1-2"]["html"])
        self.assertIn("<strong>Theorem 1.</strong>", blocks["p-subsec-1.1-1"]["html"])
        self.assertIn("<strong>Proof.</strong>", blocks["p-subsec-1.1-2"]["html"])
        self.assertIn("Algorithm 1 A search method", blocks["p-subsec-1.1-3"]["html"])
        self.assertIn(r'data-latex="\text{Equation (1)}"', blocks["p-subsec-1.1-3"]["html"])
        self.assertEqual(blocks["p-subsec-1.1-3"]["role"], "algorithm")
        self.assertTrue(blocks["list"]["ordered"])
        self.assertIn("Nested item.", blocks["list"]["items"][0])
        grid = ElementTree.fromstring(blocks["table-1"]["html"])
        self.assertEqual(grid.get("class"), "academic-table")
        self.assertEqual([c.get("span") for c in grid.findall("colgroup")], ["2", "1"])
        self.assertIn('class="group-divider"', blocks["table-1"]["html"])
        self.assertIn('scope="rowgroup" rowspan="2"', blocks["table-1"]["html"])
        self.assertIn('scope="colgroup" colspan="2"', blocks["table-1"]["html"])
        self.assertEqual(blocks["table-1"]["note"], "Higher values are better.")
        self.assertEqual(blocks["figure-1"]["images"][0], {"src": "figures/panel.png", "width": 1, "height": 1})
        svg = blocks["figure-1"]["images"][1]
        self.assertEqual((svg["width"], svg["height"]), (24, 16))
        artwork = (self.config["out"].parent / svg["src"]).read_text()
        self.assertIn('<clipPath id="bounds">', artwork)
        self.assertNotIn("alert", artwork)
        self.assertNotIn("example.org", artwork)
        self.assertEqual(len(paper["footnotes"]), 1)
        self.assertIn('data-latex="y"', paper["footnotes"][0]["html"])
        self.assertEqual(paper["references"], [{"num": 1, "key": "writer2026", "text": "A. Writer. An example reference."}])
        self.assertEqual(converter.warnings, [])

    def table(self, markup):
        converter = adapter.Adapter(self.config, self.root, {}, {}, {})
        node = next(adapter.HTMLTree("<table>" + markup + "</table>").root.elements())
        return ElementTree.fromstring(converter.table(node))

    def test_wrapped_labels_in_thead_and_at_start_of_tbody(self):
        first = '''<tr><th>Layer Type</th><th class="ltx_align_center">Complexity</th>
                   <th class="ltx_align_right">Sequential</th></tr>'''
        second = '''<tr><th class="ltx_th_row"></th><th class="ltx_align_center ltx_th_column">
                    <em>per layer</em></th><th class="ltx_align_right ltx_th_column">Operations</th></tr>'''
        math = '''<tr><th></th><td></td><th class="ltx_align_right ltx_th_column">
                  <math alttext="x&lt;y"></math></th></tr>'''
        body = '<tr><th></th><td class="ltx_align_center">sparse data</td><td></td></tr>'
        for third in ("", math):
            for boundary in ("before", "after"):
                with self.subTest(third=bool(third), boundary=boundary):
                    head_lines, body_lines = (first, second + third) if boundary == "before" else (first + second + third, "")
                    grid = self.table("<thead>" + head_lines + "</thead><tbody>" + body_lines + body + "</tbody>")
                    self.assertEqual(len(grid.findall("./thead/tr")), 1)
                    cells = grid.findall("./thead/tr/th")
                    self.assertEqual([(c.get("class"), c.get("scope")) for c in cells],
                                     [("text", "col"), ("center", "col"), ("metric", "col")])
                    self.assertEqual(["".join(c.itertext()) for c in cells],
                                     ["Layer Type", "Complexity per layer",
                                      "Sequential Operations" + (" $x<y$" if third else "")])
                    self.assertEqual([len(c.findall("br")) for c in cells], [0, 1, 2 if third else 1])
                    self.assertEqual(cells[1].find("em").text, "per layer")
                    if third:
                        self.assertEqual(cells[2].find("span").get("data-latex"), "x<y")
                    self.assertEqual(len(grid.findall("./tbody/tr")), 1)
                    self.assertEqual(grid.find("./tbody/tr/td").text, "sparse data")

    def test_ruled_group_headers_keep_spans_and_subheaders(self):
        parents = '''<tr><th class="ltx_border_tt ltx_th_row" rowspan="2">Model</th>
                     <td class="ltx_align_center ltx_border_tt ltx_colspan_2">BLEU</td></tr>'''
        children = '<tr><td class="ltx_border_t">EN-DE</td><td class="ltx_border_t">EN-FR</td></tr>'
        body = '<tr><td class="ltx_border_t">A</td><td class="ltx_border_t">1</td><td class="ltx_border_t">2</td></tr>'
        for markup in ("<tbody>" + parents + children + body + "</tbody>",
                       "<thead>" + parents + children + "</thead><tbody>" + body + "</tbody>"):
            with self.subTest(markup=markup):
                grid = self.table(markup)
                self.assertEqual([c.get("span") for c in grid.findall("colgroup")], ["1", "2"])
                rows = grid.findall("./thead/tr")
                self.assertEqual(len(rows), 2)
                model, bleu = rows[0]
                self.assertEqual((model.get("rowspan"), model.get("scope")), ("2", "col"))
                self.assertEqual((bleu.text, bleu.get("class"), bleu.get("scope"), bleu.get("colspan")),
                                 ("BLEU", "center partial-rule", "colgroup", "2"))
                self.assertEqual([c.text for c in rows[1]], ["EN-DE", "EN-FR"])
                self.assertEqual(len(grid.findall("./tbody/tr")), 1)

    def test_internal_rules_and_body_labels_block_continuation(self):
        for marker in ("ltx_border_t", "ltx_border_tt", "partial-rule", "ltx_rowspan_2", "ltx_align_right"):
            for in_body in (False, True):
                with self.subTest(marker=marker, in_body=in_body):
                    boundary = "</thead><tbody>" if in_body else ""
                    end = "</tbody>" if in_body else "</thead>"
                    grid = self.table("<thead><tr><th>A</th><th>B</th></tr>" + boundary
                                      + f'<tr><td></td><th class="ltx_th_column {marker}">C</th></tr>' + end)
                    self.assertEqual(len(grid.findall(".//tr")), 2)
                    self.assertEqual(len(grid.findall("./tbody/tr")), int(in_body))
        grid = self.table('<thead><tr><th>A</th><th scope="colgroup">B</th></tr>'
                          '<tr><td></td><th>C</th></tr></thead>')
        self.assertEqual(len(grid.findall("./thead/tr")), 2)
        self.assertEqual(grid.find("./thead/tr/th[2]").get("scope"), "colgroup")

    def test_makecell_error_marker_keeps_its_inline_lines(self):
        grid = self.table(r'''<thead><tr><th class="ltx_align_right"><span class="ltx_ERROR undefined">\makecell</span>[r]First
                           <br class="ltx_break"><strong>Line</strong></th><th><span class="ltx_inline-block">
                           <span class="ltx_p">Second</span><span class="ltx_p">Label</span></span></th></tr></thead>''')
        cell = grid.find("./thead/tr/th")
        self.assertEqual(" ".join("".join(cell.itertext()).split()), "First Line")
        self.assertEqual([c.tag for c in cell], ["br", "strong"])
        self.assertEqual(cell.get("class"), "metric")
        self.assertEqual("".join(grid.find("./thead/tr/th[2]").itertext()), "Second Label")

    def test_single_header_partial_band_and_rowspan_placeholders(self):
        grid = self.table("""
            <tbody><tr><th class="ltx_border_tt ltx_th_row">Series</th>
            <td class="ltx_border_tt" align="center">Time</td><td class="ltx_border_tt" align="right">Value</td></tr>
            <tr><th class="ltx_border_t" rowspan="2">A</th><td class="ltx_border_t">1</td>
            <td class="ltx_border_t">2</td></tr>
            <tr><th colspan="2"><span class="ltx_rule ltx_leader"
            style="height:0pt;--ltx-bg-color:#daeaff">&nbsp;</span></th></tr>
            <tr><th></th><td>3</td><td style="background-color:#eee">4</td></tr>
            <tr><th colspan="3"></th></tr>
            <tr><td colspan="3"><span class="ltx_leaderfill"><span class="ltx_rule"></span></span></td></tr>
            <tr><th>B</th><td>5</td><td>6</td></tr>
            <tr><td></td><td></td><td></td></tr></tbody>""")
        self.assertEqual([(c.get("scope"), c.get("class")) for c in grid.find("./thead/tr")],
                         [("col", "text"), ("col", "center"), ("col", "metric")])
        first, shaded, divided, blank = grid.findall("./tbody/tr")
        self.assertEqual(first[0].get("rowspan"), "2")
        self.assertIsNone(first[0].get("style"))
        self.assertEqual([(c.text, c.get("style")) for c in shaded],
                         [("3", "--table-fill:#daeaff"), ("4", "--table-fill:#eee")])
        self.assertEqual(divided.get("class"), "dashed-divider")
        self.assertEqual(len(blank), 3)

    def test_explicit_alignment_and_partial_body_rules(self):
        grid = self.table("""
            <thead><tr bgcolor="pink"><th colspan="2" style="text-align:left">Label</th>
            <th align="right">Count</th></tr></thead>
            <tbody><tr><td>A</td><td>B</td><td>C</td></tr>
            <tr><td>X</td><td class="ltx_border_t">Y</td><td class="ltx_border_t">Z</td></tr>
            <tr><td colspan="3" style="background-color:url(bad)">Other</td></tr></tbody>
            <tfoot><tr><td colspan="3">Notes</td></tr></tfoot>""")
        heading = grid.find("./thead/tr/th")
        self.assertEqual((heading.get("scope"), heading.get("class")), ("colgroup", "text"))
        self.assertEqual(grid.find("./thead/tr").get("style"), "--table-fill:pink")
        self.assertEqual([c.get("class") for c in grid.findall("./tbody/tr")[1]],
                         ["text", "text solid-top", "text solid-top"])
        self.assertIsNone(grid.find("./tbody/tr/td[@colspan]").get("style"))
        self.assertEqual(grid.findtext("./tfoot/tr/td"), "Notes")

    def test_caption_removes_only_initial_breaks(self):
        source = FIXTURE.read_text().replace("Measurements.</figcaption>",
                                             "<br><br>Measurements.<br>Units.</figcaption>")
        converter = adapter.Adapter(self.config, self.root, {}, {}, {})
        paper = converter.render(source)
        self.assertEqual(next(b["caption"] for b in paper["blocks"] if b["type"] == "table"),
                         "Measurements.<br>Units.")

    @unittest.skipUnless(adapter.find_binary(), "LaTeXML-oxide is optional")
    def test_live_ruled_and_shaded_tabular_star(self):
        self.tex.write_text(r"""
            \documentclass{article}
            \usepackage{booktabs,multirow}
            \usepackage[table]{xcolor}
            \begin{document}
            \begin{table}\caption{Grouped observations.}
            \begin{tabular*}{\columnwidth}{@{\extracolsep{\fill}}lcr}
            \toprule
             & \multicolumn{2}{c}{Readings} \\
            \cmidrule(lr){2-3}
            Name & Mean & Count \\
            \midrule
            \rowcolor{blue!10} Alpha & \cellcolor{red!20} 2 & \makebox[30pt][r]{4\phantom{ (a)}} \\
            \midrule
            Beta & 5 & \makebox[30pt][r]{7\hphantom{ (b)}} \\
            \noalign{\vskip 2pt\hbox to\columnwidth{\xleaders\hbox{\rule{3pt}{0.4pt}\hskip 2pt}\hfill}\vskip 2pt}
            Gamma & 9 & 1 \\
            \bottomrule
            \end{tabular*}\end{table}
            \end{document}
        """)
        paper, _ = adapter.build(self.config, adapter.find_binary())
        grid = ElementTree.fromstring(next(b["html"] for b in paper["blocks"] if b["type"] == "table"))
        upper, lower = grid.findall("./thead/tr")
        self.assertEqual((upper[1].get("scope"), upper[1].get("class")), ("colgroup", "center partial-rule"))
        self.assertEqual([c.get("class") for c in lower], ["text", "center", "metric"])
        first, second, third = grid.findall("./tbody/tr")
        self.assertEqual(first.get("style"), "--table-fill:#E6E6FF")
        self.assertEqual([c.get("style") for c in first], [None, "--table-fill:#FFCCCC", None])
        self.assertEqual((second.get("class"), third.get("class")), ("group-divider", "dashed-divider"))
        for row, label in [(first, " (a)"), (second, " (b)")]:
            box = row[-1].find("span")
            self.assertEqual((box.get("class"), box.get("style")), ("tex-box metric", "width:30.0pt"))
            self.assertEqual((box[0].get("aria-hidden"), box[0].text), ("true", label))

    def test_normalizes_package_commands_for_katex(self):
        source = r"\quantity{y \middle| \qty(x)}+\order{n}+{\color[rgb]{1,0,0.5}\mbox{A}}"
        self.assertEqual(adapter.normalize_math(source),
                         r"\left\{y \middle| \left(x\right)\right\}+\mathcal{O}\left(n\right)+{\color{#ff0080}\text{A}}")
        self.assertEqual(adapter.normalize_math(r"\vbox{\hbox{$\scriptstyle\circ$}}"), r"{\scriptstyle\circ}")

    def test_resolution_order_and_missing_binary(self):
        override = self.root / "wrapper"
        local = self.root / ".local/bin/latexml_oxide"
        on_path = self.root / "bin/latexml_oxide"
        for path in (override, local, on_path):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch()
            path.chmod(0o755)
        with patch.dict(os.environ, {"HOME": str(self.root), "PATH": str(on_path.parent),
                                    "FINELEAF_LATEXML_BIN": str(override)}):
            self.assertEqual(adapter.find_binary(), str(override))
            override.unlink()
            self.assertEqual(adapter.find_binary(), str(on_path))
            on_path.unlink()
            self.assertEqual(adapter.find_binary(), str(local))
            local.unlink()
            self.assertIsNone(adapter.find_binary())

    def test_selection_and_conversion_errors(self):
        with patch.object(adapter, "find_binary", return_value=None), patch.object(fineleaf, "build_builtin") as builtin:
            builtin.return_value = ("builtin", [])
            self.assertEqual(fineleaf.build_paper(self.config), "builtin")
            with self.assertRaisesRegex(ValueError, "latexml_oxide was not found"):
                fineleaf.build_paper({**self.config, "parser": "latexml"})
        with patch.object(adapter, "find_binary", return_value="fixture"), patch.object(adapter, "build") as build:
            build.return_value = ("latexml", [])
            self.assertEqual(fineleaf.build_paper(self.config), "latexml")
            build.side_effect = ValueError("conversion failed")
            with self.assertRaisesRegex(ValueError, "conversion failed"):
                fineleaf.build_paper(self.config)

    @unittest.skipUnless(adapter.find_binary(), "LaTeXML-oxide is optional")
    def test_live_conversion_expands_project_macros_and_preserves_compiled_references(self):
        self.tex.write_text(r"""
\documentclass{article}
\usepackage{amsmath,amsthm}
\input{notation}
\newtheorem{lemma}{Lemma}
\title{Local Conversion}
\author{A. Writer}
\begin{document}
\maketitle
\section{Proofs}
By \cite{source}, $\NN{2}$.
\begin{lemma}The claim holds.\end{lemma}
\begin{proof}Substitute in \begin{equation}x=2\end{equation}\end{proof}
\bibliographystyle{plain}
\bibliography{missing}
\end{document}
""")
        (self.root / "notation.tex").write_text(r"\def\NN#1{\mathbf{#1}}")
        compiled = self.root / "compiled.bbl"
        compiled.write_text(r"\begin{thebibliography}{1}\bibitem{source} A. Author. Reference text.\end{thebibliography}")
        paper, warnings = adapter.build({**self.config, "bbl": compiled}, adapter.find_binary())
        self.assertIn("sec-1", [block["id"] for block in paper["blocks"]])
        self.assertEqual(json.loads(self.config["out"].read_text()), paper)
        self.assertTrue(any(r"\mathbf{2}" in block.get("html", "") for block in paper["blocks"]))
        self.assertTrue(any("Lemma 1" in block.get("html", "") for block in paper["blocks"]))
        self.assertEqual([ref["key"] for ref in paper["references"]], ["source"], warnings)


if __name__ == "__main__":
    unittest.main()
