from pathlib import Path
import os
import tempfile
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src/cli"))

try:
    import pymupdf as fitz
    from pdf_map import build_map
    from latex_parser import build, load_config
except ImportError:
    fitz = None


def paragraph(ident, text):
    return {"id": ident, "type": "paragraph", "html": text}


@unittest.skipUnless(fitz, "PyMuPDF required")
class MapTests(unittest.TestCase):
    def test_wide_single_column_does_not_split_a_title_or_paragraph(self):
        text = "A wide centered passage extends across the midpoint of the page and should remain one region."
        heading = "An Independent Heading"
        with fitz.open() as doc:
            page = doc.new_page(width=600, height=700)
            page.insert_text((220, 85), heading, fontsize=13)
            page.insert_text((75, 111), text, fontsize=10)
            page.insert_text((75, 127), "The second line belongs to the same wide passage.", fontsize=10)
            data = doc.tobytes()
        mapping = build_map(data, {"blocks": [
            {"id": "heading", "type": "section", "title": heading},
            paragraph("wide", text + " The second line belongs to the same wide passage."),
        ]})
        self.assertEqual(mapping["columns"], [1])
        self.assertEqual(mapping["unmatched"], [])
        region, = mapping["blocks"]["wide"]["regions"]
        self.assertLess(region["rect"][0], 0.5)
        self.assertGreater(region["rect"][2], 0.5)

    def test_two_columns_keep_reading_order_for_blocks_that_span_the_gutter(self):
        left = ["The left column begins with a detailed statement.",
                "The same paragraph continues on its second line.",
                "A separate paragraph is the final item on the left."]
        right = ["The passage continues at the top of the right column.",
                 "This next paragraph also belongs to the right column.",
                 "A final distinct sentence closes the right column."]
        with fitz.open() as doc:
            page = doc.new_page(width=600, height=700)
            # Insert in alternating order to exercise geometry-based reading order.
            for i, (left_line, right_line) in enumerate(zip(left, right)):
                page.insert_text((42, 100 + i * 15), left_line, fontsize=9)
                page.insert_text((340, 100 + i * 15), right_line, fontsize=9)
            data = doc.tobytes()
        mapping = build_map(data, {"blocks": [
            paragraph("left", " ".join(left[:2])),
            paragraph("spanning", left[2] + " " + right[0]),
            paragraph("right", " ".join(right[1:])),
        ]})
        self.assertEqual(mapping["columns"], [2])
        self.assertEqual(mapping["unmatched"], [])
        a, b = mapping["blocks"]["spanning"]["regions"]
        self.assertLess(a["rect"][2], 0.5)
        self.assertGreater(b["rect"][0], 0.5)
        self.assertEqual(a["page"], b["page"])

    def test_float_detection_accepts_roman_labels_multiple_panels_and_two_rules(self):
        with fitz.open() as doc:
            page = doc.new_page(width=600, height=700)
            page.draw_rect(fitz.Rect(130, 70, 240, 138), color=(0, 0, 0))
            page.draw_rect(fitz.Rect(280, 70, 390, 138), color=(0, 0, 0))
            page.insert_text((130, 155), "FIG. II. Two vector artwork panels.", fontsize=11)
            page.insert_text((150, 245), "TABLE IV: Measurements from a simulation.", fontsize=11)
            for y in (257, 300):
                page.draw_line((120, y), (435, y))
            for y, first, second in ((267, "Method", "Accuracy"), (284, "One", "0.66"), (296, "Two", "0.88")):
                page.insert_text((130, y), first, fontsize=9)
                page.insert_text((330, y), second, fontsize=9)
            page.insert_text((80, 342), "The manuscript continues past the floats.", fontsize=11)
            data = doc.tobytes()
        mapping = build_map(data, {"blocks": [
            {"id": "figure", "type": "figure", "number": "2", "caption": "Two vector artwork panels.",
             "images": [{}, {}]},
            {"id": "table", "type": "table", "number": "IV", "caption": "Measurements from a simulation.",
             "html": "<table><tr><th>Method</th><th>Accuracy</th></tr><tr><td>One</td><td>0.66</td></tr>"
                     "<tr><td>Two</td><td>0.88</td></tr></table>"},
            {"id": "missing", "type": "figure", "number": "3", "caption": "Missing figure."},
            paragraph("after", "The manuscript continues past the floats."),
        ]})
        self.assertEqual({m["id"] for m in mapping["unmatched"]}, {"missing"})
        figure, = mapping["blocks"]["figure"]["regions"]
        self.assertLessEqual(figure["rect"][1], 70 / 700)
        self.assertGreaterEqual(figure["rect"][2], 390 / 600)
        table, = mapping["blocks"]["table"]["regions"]
        self.assertAlmostEqual(table["rect"][3], 300 / 700, places=5)
        self.assertIn("after", mapping["blocks"])

    def test_unmatched_text_does_not_prevent_later_matches(self):
        available = "A reliable second paragraph remains in the published document."
        with fitz.open() as doc:
            page = doc.new_page()
            page.insert_text((60, 120), available, fontsize=10)
            data = doc.tobytes()
        mapping = build_map(data, {"blocks": [
            paragraph("missing", "An entirely unrelated sentence is absent from this document."),
            paragraph("survivor", available),
        ]})
        self.assertEqual(list(mapping["blocks"]), ["survivor"])
        self.assertEqual(mapping["unmatched"][0]["id"], "missing")

    def test_attention_demo_maps_every_block(self):
        config = load_config(ROOT / "demo/paper.config.json")
        source = Path(os.environ.get("FINELEAF_DEMO_SOURCE_DIR", config["tex"].parent.parent))
        tex, pdf = source / "tex/ms.tex", source / "paper.pdf"
        if not tex.is_file() or not pdf.is_file():
            self.skipTest("Attention Is All You Need source or PDF is unavailable")
        with tempfile.TemporaryDirectory() as temp:
            config.update(tex=tex, out=Path(temp) / "paper_data.json", figures_dir=Path(temp) / "figures")
            paper, warnings = build(config)
        self.assertEqual(warnings, [])
        mapping = build_map(pdf.read_bytes(), paper)
        self.assertEqual(len(mapping["pages"]), 15)
        self.assertEqual(len(mapping["blocks"]), len(paper["blocks"]))
        self.assertEqual(mapping["unmatched"], [])
        for prefix, expected in {
            "figure": [3, 4, 13, 14, 15],
            "table": [6, 8, 9, 10],
        }.items():
            actual = [block["regions"][0]["page"] for key, block in mapping["blocks"].items()
                      if key.startswith(prefix + "-")]
            self.assertEqual(actual, expected)
