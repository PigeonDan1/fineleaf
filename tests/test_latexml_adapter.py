import base64
import json
from pathlib import Path
import os
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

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
        self.assertIn('<table class="academic-table"><thead>', blocks["table-1"]["html"])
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
