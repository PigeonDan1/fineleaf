#!/usr/bin/env python3
"""Locate Fineleaf document blocks in a compiled PDF."""
import argparse
from bisect import bisect_left
from collections import defaultdict
from dataclasses import dataclass
from difflib import SequenceMatcher
from html import unescape
import json
import math
from pathlib import Path
import re
import statistics
import sys
import unicodedata

import pymupdf as fitz

from latex_parser import write_json


def normalize(text):
    return "".join(ch for ch in unicodedata.normalize("NFKD", text).casefold() if ch.isalnum())


def plain(markup):
    markup = re.sub(r'<sup\b[^>]*\bdata-fn="[^"]+"[^>]*>.*?</sup>', "", markup, flags=re.S)
    return unescape(re.sub(r"<[^>]*>", "", markup))


MATH_WORDS = set("alpha beta gamma delta epsilon varepsilon theta lambda mu nu pi rho sigma tau phi "
                 "psi omega Gamma Delta Theta Lambda Pi Sigma Phi Psi Omega".split())
MATH_FORMAT = {
    "sqrt": "√", "sum": "∑", "prod": "∏", "int": "∫", "inf": "inf", "min": "min", "max": "max",
    "infty": "∞", "log": "log", "ln": "ln", "sin": "sin", "cos": "cos", "exp": "exp",
    "begin": "", "end": "",
}


def formula(source):
    def replace(match):
        name = match[1]
        if name in MATH_WORDS:
            try:
                return unicodedata.lookup("GREEK " + ("CAPITAL" if name[0].isupper() else "SMALL") + " LETTER " +
                                          name.removeprefix("var").upper())
            except KeyError:
                return ""
        return MATH_FORMAT.get(name, "")
    source = re.sub(r"\\(?:begin|end)\{[^}]+\}", "", source)
    return re.sub(r"\\([a-zA-Z]+)", replace, source)


def normalized_markup(markup):
    return normalize(re.sub(r"\$([^$]+)\$", lambda m: formula(m[1]), plain(markup)))


def block_text(block):
    if block["type"] == "equation":
        return normalize(formula(block["latex"]))
    if block["type"] == "references":
        return "references"
    markup = block.get("html") or block.get("title") or " ".join(block.get("items", []))
    return normalized_markup(markup)


@dataclass
class Line:
    page: int
    rect: fitz.Rect
    text: str
    chars: list
    size: float
    baseline: float
    column: int = 0


def read_lines(page):
    for block in page.get_text("rawdict", flags=fitz.TEXTFLAGS_TEXT)["blocks"]:
        for line in block.get("lines", []):
            chars = [char for span in line["spans"] for char in span["chars"]]
            if not chars or abs(line["dir"][1]) > 0.3:
                continue
            text = "".join(char["c"] for char in chars)
            if text.strip():
                yield Line(page.number, fitz.Rect(line["bbox"]), text, chars,
                           max(span["size"] for span in line["spans"]),
                           statistics.median(char["origin"][1] for char in chars))


def detect_columns(lines, width):
    """Choose two columns when both halves carry prose and few lines span the gutter."""
    mid = width / 2
    prose = [line for line in lines if len(normalize(line.text)) >= 22 and line.size >= 7]
    left = [l for l in prose if l.rect.x1 <= mid + 2]
    right = [l for l in prose if l.rect.x0 >= mid - 2]
    wide = len(prose) - len(left) - len(right)
    if not prose or min(len(left), len(right)) < 2 or wide / len(prose) > 0.22:
        return 1
    shared_height = min(max(l.baseline for l in left), max(l.baseline for l in right)) - max(
        min(l.baseline for l in left), min(l.baseline for l in right))
    return 2 if shared_height > 6 else 1


def order_rows(lines):
    rows = []
    for line in sorted(lines, key=lambda l: l.baseline):
        if not rows or line.baseline - rows[-1][0].baseline >= 5:
            rows.append([])
        rows[-1].append(line)
    return [l for row in rows for l in sorted(row, key=lambda l: l.rect.x0)]


def visual_order(lines, width, columns):
    if columns == 1:
        return order_rows(lines)
    mid = width / 2
    spanning = []
    for line in lines:
        if line.rect.x0 < mid - 4 and line.rect.x1 > mid + 4:
            line.column = 2
            spanning.append(line)
        else:
            line.column = int((line.rect.x0 + line.rect.x1) / 2 >= mid)
    spanning.sort(key=lambda line: line.baseline)
    cuts = [line.baseline for line in spanning]
    bins = [[] for _ in range(len(spanning) + 1)]
    for line in lines:
        if line.column != 2:
            bins[bisect_left(cuts, line.baseline)].append(line)
    ordered = []
    for i, group in enumerate(bins):
        for col in (0, 1):
            ordered.extend(order_rows(l for l in group if l.column == col))
        if i < len(spanning):
            ordered.append(spanning[i])
    return ordered


CAPTION = re.compile(r"^\s*(fig(?:ure)?\.?|table)\s*((?:[A-Z][.-]?)?[0-9]+(?:\.[0-9]+)*|[IVXLCDM]+)\b\s*[:.\-–—]?\s*(.*)",
                     re.IGNORECASE)
ROMAN = dict(zip("IVXLCDM", (1, 5, 10, 50, 100, 500, 1000)))


def number_key(text):
    upper = str(text).strip().upper()
    if upper and all(c in ROMAN for c in upper):
        nums = [ROMAN[c] for c in upper]
        return str(sum(-n if i + 1 < len(nums) and n < nums[i + 1] else n for i, n in enumerate(nums)))
    return re.sub(r"^([A-Z])[.-](?=\d)", r"\1", upper)


def center(rect):
    return (rect.tl + rect.br) / 2


def caption_box(lines, line, caption_text, caption_index):
    box = fitz.Rect(line.rect)
    remaining = caption_text

    def consume(text):
        nonlocal remaining
        text = normalize(text)
        if not text:
            return False
        if remaining.startswith(text):
            remaining = remaining[len(text):]
            return True
        # PDF extraction can reorder subscripts and symbols within a caption line.
        matches = SequenceMatcher(None, text, remaining[:len(text) + 12], autojunk=False).get_matching_blocks()
        if matches[0].b > 12 or sum(match.size for match in matches) < len(text) * 0.75:
            return False
        last = matches[-2]
        remaining = remaining[last.b + last.size:]
        return True

    consume(CAPTION.match(line.text)[3])
    baseline, row_right = line.baseline, line.rect.x1
    for next_line in lines[caption_index + 1:]:
        if not remaining:
            break
        r = next_line.rect
        if r.y0 > box.y1 + 10:
            break
        same_row = abs(next_line.baseline - baseline) < 2.5
        if same_row:
            if not -3 <= r.x0 - row_right <= 8:
                continue
        elif abs(r.x0 - line.rect.x0) > 10:
            continue
        if CAPTION.match(next_line.text) or not consume(next_line.text):
            continue
        box |= r
        baseline, row_right = next_line.baseline, r.x1
    return box


def union(rects):
    box = fitz.Rect()
    for rect in rects:
        box |= rect
    return box


def horizontal_match(a, b, slack=20):
    return min(a.x1, b.x1) - max(a.x0, b.x0) > -slack


def table_box(page, caption, drawings, lines, table_html):
    cells = {normalized_markup(x) for x in re.findall(r"<t[dh]\b[^>]*>(.*?)</t[dh]>", table_html, re.S)}
    cells.discard("")
    expected_rows = table_html.count("<tr")
    labels = [l for l in lines if CAPTION.match(l.text) and not caption.intersects(l.rect)]
    width = page.rect.width
    rules = sorted((d["rect"] for d in drawings if d["rect"].width > width * 0.10 and
                    d["rect"].height < 3 and horizontal_match(d["rect"], caption, 0)),
                   key=lambda rect: rect.y0)
    candidates = []
    for direction in (1, -1):
        side = [r for r in rules if (r.y0 > caption.y1 - 1 if direction > 0 else r.y1 < caption.y0 + 1)]
        if direction < 0:
            side.reverse()
        for first in side:
            gap = (first.y0 - caption.y1) if direction > 0 else (caption.y0 - first.y1)
            if gap > 45:
                break
            for last in side:
                distance = direction * (last.y0 - first.y0)
                if distance < 7 or distance > page.rect.height * 0.68:
                    continue
                if any(min(caption.y0, last.y0) < label.baseline < max(caption.y1, last.y1)
                       and horizontal_match(first, label.rect, 0) for label in labels):
                    continue
                if abs(first.x0 - last.x0) > 8 or abs(first.x1 - last.x1) > 8:
                    continue
                box = fitz.Rect(min(first.x0, last.x0), min(first.y0, last.y0),
                                 max(first.x1, last.x1), max(first.y1, last.y1))
                inside = [l for l in lines if box.y0 - 1 <= l.baseline <= box.y1 + 1 and
                          box.x0 - 3 <= l.rect.x0 and l.rect.x1 < box.x1 + 3]
                if not inside:
                    continue
                matching = sum(normalize(l.text) in cells for l in inside)
                baselines = sorted(l.baseline for l in inside)
                row_count = 1 + sum(b - a > 2.5 for a, b in zip(baselines, baselines[1:]))
                if matching == 0 and (not cells or row_count < 2 or distance > 90):
                    continue
                paragraphs = sum(l.rect.width > box.width * 0.72 and len(normalize(l.text)) > 55 and
                                 normalize(l.text) not in cells for l in inside)
                grouped_rules = sum(box.y0 <= r.y0 <= box.y1 and abs(r.x0 - first.x0) <= 8 and
                                    abs(r.x1 - first.x1) <= 8 for r in side)
                rows = min(row_count, 12) if not expected_rows else expected_rows - abs(row_count - expected_rows)
                score = (matching * 0.15 + rows * 0.22 + grouped_rules * 0.4 - paragraphs * 2
                         - abs(gap) / 18 - distance / 1000)
                candidates.append((score, box))
    if candidates:
        return max(candidates, key=lambda pair: pair[0])[1] | caption
    near = [l.rect for l in lines if horizontal_match(l.rect, caption, 20) and normalize(l.text) in cells and
            min(abs(l.rect.y0 - caption.y1), abs(l.rect.y1 - caption.y0)) < 90]
    if len(near) >= 2:
        return union([caption, *near])
    return None


def figure_box(page, caption, drawings, lines, block, artwork_only=False):
    width, height = page.rect.width, page.rect.height
    images = [fitz.Rect(image["bbox"]) for image in page.get_image_info()]
    clips = [d["scissor"] for d in page.get_drawings(extended=True) if d["type"] == "clip"]
    shapes = [d["rect"] for d in drawings if d["rect"].width > width * 0.12]
    assets = block.get("images", [block])
    expected = len(assets)
    image_width, image_height = assets[0].get("width"), assets[0].get("height")
    aspect = image_width / image_height if expected == 1 and image_width and image_height else None
    candidates = [r for r in images + clips + shapes if r.width >= width * 0.06 and r.height >= 18 and
                  r.width < width * 0.97 and r.height < height * 0.87]

    def aspect_error(rect):
        return abs(math.log(rect.width / rect.height / aspect)) if aspect else 0

    def gap(rect):
        if horizontal_match(rect, caption):
            if rect.y1 <= caption.y0 + 2:
                return caption.y0 - rect.y1
            if rect.y0 >= caption.y1 - 2:
                return rect.y0 - caption.y1
        # A wrapped caption may run alongside a single piece of artwork.
        overlap = min(rect.y1, caption.y1) - max(rect.y0, caption.y0)
        side_gap = max(rect.x0 - caption.x1, caption.x0 - rect.x1)
        if aspect and aspect_error(rect) < 0.25 and overlap >= min(rect.height, caption.height) * 0.65:
            if 0 <= side_gap <= 35:
                return side_gap + 10
        return float("inf")

    candidates = sorted(candidates, key=lambda r: r.get_area(), reverse=True)
    outer = []
    for candidate in candidates:
        if not any((r & candidate).get_area() > candidate.get_area() * 0.90 for r in outer):
            outer.append(candidate)
    near = [r for r in outer if gap(r) < 55]
    if not near:
        return None
    first = min(near, key=lambda r: gap(r) - 8 * r.width / width + 32 * min(2, aspect_error(r)))
    chosen = [first]
    same_side = [r for r in outer if horizontal_match(r, caption) and
                 (r.y1 < caption.y0 + 2) == (first.y1 < caption.y0 + 2)]
    for candidate in sorted(same_side, key=lambda r: (gap(r), -r.get_area())):
        if candidate == first or len(chosen) >= expected:
            continue
        box = union(chosen)
        if candidate.y0 <= box.y1 + 36 and candidate.y1 >= box.y0 - 36:
            chosen.append(candidate)
    box = union(chosen)
    if expected > 1 and images:
        for line in lines:
            r = line.rect
            if any(panel.x0 - 45 < r.x0 and r.x1 < panel.x1 + 45 and
                   0 <= panel.y0 - r.y1 < 17 for panel in chosen):
                box |= r
    return box if artwork_only else box | caption


def locate_float(doc, pages, block, drawings_by_page, *, artwork_only=False):
    kind, number = block["type"], number_key(block.get("number", ""))
    source = normalized_markup(block.get("caption", ""))
    options = []
    for page_lines in pages:
        lines = sorted(page_lines, key=lambda line: (line.baseline, line.rect.x0))
        for i, line in enumerate(lines):
            match = CAPTION.match(line.text)
            if not match or number_key(match[2]) != number or (match[1].lower() == "table") != (kind == "table"):
                continue
            opening = normalize(match[3])[:45]
            score = SequenceMatcher(None, opening, source[:len(opening)], autojunk=False).ratio() if opening else 0
            if len(opening) >= 12 and source and score < 0.55:
                continue
            options.append((score, lines, i, line))
    for _, lines, i, line in sorted(options, key=lambda x: x[0], reverse=True):
        page = doc[line.page]
        if line.page not in drawings_by_page:
            drawings_by_page[line.page] = page.get_drawings()
        drawings = drawings_by_page[line.page]
        caption = caption_box(lines, line, source, i)
        if kind == "table":
            box = table_box(page, caption, drawings, lines, block.get("html", ""))
        else:
            box = figure_box(page, caption, drawings, lines, block, artwork_only)
        if box is not None:
            return line.page, box
    return None


class TextStream:
    def __init__(self, lines):
        self.lines = lines
        self.positions = []
        chunks = []
        for line_no, line in enumerate(lines):
            for char_no, char in enumerate(line.chars):
                value = normalize(char["c"])
                chunks.append(value)
                self.positions.extend([(line_no, char_no)] * len(value))
        self.text = "".join(chunks)

    def region(self, start, end, heading=False):
        first, first_char = self.positions[start]
        last, last_char = self.positions[end - 1]
        lines = self.lines[first:last + 1]
        selected = []
        for i, line in enumerate(lines):
            a = first_char if not i else 0
            b = last_char + 1 if i == len(lines) - 1 else len(line.chars)
            if a < b:
                if heading and i == 0 and a > 0 and re.fullmatch(r"[\s\w.]+", "".join(c["c"] for c in line.chars[:a])):
                    prefix = "".join(c["c"] for c in line.chars[:a]).strip()
                    if re.fullmatch(r"(?:[\d.]+|[A-Z]|[IVXLCDM]+)\.?", prefix):
                        a = 0
                rect = union(fitz.Rect(c["bbox"]) for c in line.chars[a:b])
                selected.append((line.page, line.column, rect))
        if heading and first > 0:
            prev, hit = self.lines[first - 1], lines[0]
            if (prev.page == hit.page and abs(prev.baseline - hit.baseline) < 2 and
                    0 <= hit.rect.x0 - prev.rect.x1 <= 32 and
                    re.fullmatch(r"(?i)(?:[\d.]+|[A-Z]|[IVXLCDM]+)\.?", prev.text.strip())):
                selected.insert(0, (prev.page, hit.column, prev.rect))
        return selected


def locate_text(stream, source, cursor, heading=False, strict_heading=False):
    text = stream.text
    if not source:
        return None
    exact = text.find(source, cursor)
    if heading:
        candidate = exact
        while candidate != -1:
            begin_line, _ = stream.positions[candidate]
            end_line, _ = stream.positions[candidate + len(source) - 1]
            if begin_line == end_line:
                text_line = normalize(stream.lines[begin_line].text)
                if text_line == source or (not strict_heading and text_line.endswith(source)
                                           and len(text_line) - len(source) <= 6):
                    return candidate, candidate + len(source)
            candidate = text.find(source, candidate + 1)
        if strict_heading:
            return None
    if exact != -1 and (exact - cursor < 900 or len(source) >= 28):
        return exact, exact + len(source)
    if len(source) < 10:
        return None
    anchors = defaultdict(int)
    length = min(20, max(10, len(source) // 3))
    offsets = sorted({0, max(0, len(source) - length), *range(0, len(source) - length + 1, max(8, len(source) // 10))})
    for offset in offsets:
        probe = source[offset:offset + length]
        match = text.find(probe, cursor)
        for _ in range(8):
            if match < 0:
                break
            expected = max(cursor, match - offset)
            anchors[expected // 18] += 1
            match = text.find(probe, match + 1)
    best = None
    for bucket, votes in sorted(anchors.items(), key=lambda pair: (-pair[1], pair[0]))[:12]:
        start = max(cursor, bucket * 18 - max(20, len(source) // 7))
        stop = min(len(text), bucket * 18 + len(source) + max(65, len(source) // 3))
        alignment = SequenceMatcher(None, source, text[start:stop], autojunk=False)
        matches = [m for m in alignment.get_matching_blocks() if m.size >= 3]
        if not matches:
            continue
        first, last = matches[0], matches[-1]
        a, b = start + first.b, start + last.b + last.size
        coverage = sum(m.size for m in matches) / len(source)
        span = b - a
        if coverage < 0.69 or first.a > min(37, len(source) * 0.30) or len(source) - last.a - last.size > min(
                45, len(source) * 0.30) or span > len(source) * 1.45 + 35:
            continue
        score = coverage - abs(span - len(source)) / max(1, len(source)) * 0.10 - min(a - cursor, 4000) / 80_000
        if best is None or score > best[0]:
            best = (score, a, b)
    return None if best is None else best[1:]


def locate_equation(stream, block, bounds):
    start, end = bounds
    first = stream.positions[start - 1][0] + 1 if start else 0
    last = stream.positions[end][0] if end < len(stream.positions) else len(stream.lines)
    lines = stream.lines[first:last]
    if not lines or len(lines) > 45:
        return []
    numbers = block.get("numbers") or ([block["number"]] if block.get("number") else [])
    markers = [i for i, line in enumerate(lines) if any(
        re.search(r"\(\s*" + re.escape(str(n)) + r"\s*\)\s*$", line.text) for n in numbers)]
    if markers:
        first_hit, last_hit = lines[markers[0]], lines[markers[-1]]
        return [(l.page, l.column, l.rect) for l in lines if l.page == first_hit.page and
                first_hit.baseline - 19 <= l.baseline <= last_hit.baseline + 15 and
                (l.column == first_hit.column or l.column == 2)]
    source = block_text(block)
    normalized = "".join(normalize(l.text) for l in lines)
    hit = SequenceMatcher(None, source, normalized, autojunk=False).find_longest_match()
    if len(source) >= 3 and (hit.size >= max(3, min(10, len(source) // 4)) or
                             (len(lines) <= 4 and hit.size >= 2)):
        return [(l.page, l.column, l.rect) for l in lines]
    return []


def build_map(pdf, paper, layout="auto"):
    if layout not in {"auto", "single", "double"}:
        raise ValueError(f"Unknown PDF layout: {layout}")
    with fitz.open(stream=pdf, filetype="pdf") as doc:
        dimensions = [[p.rect.width, p.rect.height] for p in doc]
        pages = [list(read_lines(p)) for p in doc]
        blocks = paper["blocks"]
        drawings, mapped, unmatched = {}, {}, {}
        floats = defaultdict(list)
        for block in blocks:
            if block["type"] in {"figure", "table"}:
                found = locate_float(doc, pages, block, drawings)
                if found:
                    page, rect = found
                    mapped[block["id"]] = [(page, 0, rect)]
                    floats[page].append(rect)
                else:
                    unmatched[block["id"]] = "Could not locate caption and artwork or table"

        layouts, ordered = [], []
        for i, page_lines in enumerate(pages):
            width, height = dimensions[i]
            body = [l for l in page_lines if l.rect.y0 > 14 and l.rect.y1 < height - 14 and
                    not any(r.contains(center(l.rect)) for r in floats[i])]
            cols = detect_columns(body, width) if layout == "auto" else (1 if layout == "single" else 2)
            layouts.append(cols)
            typical_size = statistics.median([line.size for line in body]) if body else 0
            main_lines = [l for l in body if not (l.rect.y0 > height * 0.72 and (
                l.size < max(6, typical_size * 0.92) or
                (l.rect.y0 > height * 0.87 and l.text.strip().isdigit())
            ))]
            ordered.extend(visual_order(main_lines, width, cols))
        stream = TextStream(ordered)
        cursor = 0
        spans = {}
        sequence = [b for b in blocks if b["type"] not in {"figure", "table"}]
        for block in sequence:
            kind, ident = block["type"], block["id"]
            if kind == "equation":
                continue
            algorithm = block.get("role") == "algorithm"
            heading = kind in {"section", "subsection", "subsubsection", "references"}
            span = locate_text(stream, block_text(block), 0 if algorithm else cursor,
                               heading, strict_heading=kind == "references")
            if span is None:
                unmatched[ident] = "Could not align text to the PDF"
                continue
            start, end = span
            if not algorithm:
                spans[ident] = span
                cursor = end
            mapped[ident] = stream.region(start, end, heading)
        for i, block in enumerate(sequence):
            if block["type"] != "equation":
                continue
            before = next((spans[b["id"]][1] for b in reversed(sequence[:i]) if b["id"] in spans), 0)
            after = next((spans[b["id"]][0] for b in sequence[i + 1:] if b["id"] in spans), len(stream.positions))
            located = locate_equation(stream, block, (before, after))
            if located:
                mapped[block["id"]] = located
            else:
                unmatched[block["id"]] = "Could not locate the display equation"

        def regions(group):
            merged = []
            for page, col, rect in group:
                width, height = dimensions[page]
                rect = rect & fitz.Rect(0, 0, width, height)
                if rect.is_empty:
                    continue
                if merged and merged[-1][:2] == (page, col) and rect.y0 <= merged[-1][2].y1 + 34:
                    merged[-1][2].include_rect(rect)
                else:
                    merged.append((page, col, fitz.Rect(rect)))
            return [{"page": page + 1, "rect": [round(value / scale, 6) for value, scale in
                     zip(rect, dimensions[page] * 2)]} for page, _, rect in merged]

        result = {}
        for block in blocks:
            ident = block["id"]
            if ident in mapped and (boxes := regions(mapped[ident])):
                result[ident] = {"type": block["type"], "regions": boxes}
            elif ident not in unmatched:
                unmatched[ident] = "Could not find a nonempty PDF region"
        return {"pages": dimensions, "columns": layouts, "blocks": result,
                "unmatched": [{"id": b["id"], "type": b["type"], "reason": unmatched[b["id"]]}
                              for b in blocks if b["id"] in unmatched]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pdf", type=Path, required=True)
    parser.add_argument("--paper", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--layout", choices=["auto", "single", "double"], default="auto")
    args = parser.parse_args()
    paper = json.loads(args.paper.read_text(encoding="utf-8"))
    mapping = build_map(args.pdf.read_bytes(), paper, args.layout)
    write_json(args.out, mapping)
    print(f"{len(mapping['blocks'])}/{len(paper['blocks'])} blocks mapped across {len(mapping['pages'])} pages")
    for entry in mapping["unmatched"]:
        print(f"{entry['id']}: {entry['reason']}", file=sys.stderr)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError) as error:
        sys.exit(str(error))
