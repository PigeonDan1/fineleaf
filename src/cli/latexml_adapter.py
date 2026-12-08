"""Convert local LaTeXML-oxide output to Fineleaf's review document."""
from collections import Counter
from contextlib import ExitStack
from dataclasses import dataclass, field, replace
from hashlib import sha256
from html import escape
from html.parser import HTMLParser
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import unquote, urlsplit
import xml.etree.ElementTree as ET

from latex_parser import (
    GRAPHIC_EXTENSIONS, Parser, SPACE, TableCell, TableRow, group, image_size, inline_math, merge_header_lines, plain,
    css_color, phantom_html, read_aux, render_table_head, skip_space, slugify, write_json,
)


VERSION = "0.8.0"
RELEASE = f"https://github.com/dginev/latexml-oxide/releases/tag/{VERSION}"
RELEASE_ASSETS = f"https://github.com/dginev/latexml-oxide/releases/download/{VERSION}"
XML_ID = "{http://www.w3.org/XML/1998/namespace}id"
LATEXML_NS = "{http://dlmf.nist.gov/LaTeXML}"
VOID_TAGS = set("area base br col embed hr img input link meta param source track wbr".split())
IGNORED_TAGS = {"script", "style", "template", "nav"}
HEADINGS = {"section": "sec", "subsection": "subsec", "subsubsection": "subsubsec"}


def find_binary():
    candidates = (os.environ.get("FINELEAF_LATEXML_BIN"), "latexml_oxide",
                  str(Path.home() / ".local/bin/latexml_oxide"))
    for candidate in filter(None, candidates):
        if path := shutil.which(os.path.expanduser(candidate)):
            return str(Path(path).absolute())
    return None


def install_recommendation():
    arch = {"amd64": "x86_64", "arm64": "aarch64"}.get(platform.machine().lower(),
                                                       platform.machine().lower())
    target = {"Linux": "unknown-linux-gnu", "Darwin": "apple-darwin"}.get(platform.system())
    if not target or arch not in {"aarch64", "x86_64"}:
        return f"Download the release for your platform and verify its SHA-256 checksum: {RELEASE}"
    bundle = f"latexml-oxide-{VERSION}-{arch}-{target}"
    asset = bundle + ".tar.gz"
    check = "sha256sum -c" if target == "unknown-linux-gnu" else "shasum -a 256 -c"
    return (
        '(set -eu; scratch=$(mktemp -d); trap \'rm -rf "$scratch"\' EXIT; cd "$scratch"; '
        f"curl -fLO {RELEASE_ASSETS}/{asset}; curl -fLO {RELEASE_ASSETS}/{asset}.sha256; "
        f"{check} {asset}.sha256; tar -xzf {asset}; "
        f'mkdir -p "$HOME/.local/bin"; install -m 755 {bundle}/latexml_oxide "$HOME/.local/bin/latexml_oxide")'
    )


@dataclass
class Node:
    tag: str
    attrs: dict = field(default_factory=dict)
    children: list = field(default_factory=list)

    def has(self, cls):
        return cls in self.attrs.get("class", "").split()

    def elements(self):
        return (child for child in self.children if isinstance(child, Node))

    def descendants(self):
        for child in self.elements():
            yield child
            yield from child.descendants()

    def first(self, cls):
        return next((child for child in self.descendants() if child.has(cls)), None)


class HTMLTree(HTMLParser):
    def __init__(self, source):
        super().__init__(convert_charrefs=True)
        self.root = Node("")
        self.stack = [self.root]
        self.feed(source)
        self.close()

    def handle_starttag(self, tag, attrs):
        node = Node(tag, {key: value or "" for key, value in attrs})
        self.stack[-1].children.append(node)
        if tag not in VOID_TAGS:
            self.stack.append(node)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in VOID_TAGS:
            self.stack.pop()

    def handle_endtag(self, tag):
        for index in range(len(self.stack) - 1, 0, -1):
            if self.stack[index].tag == tag:
                del self.stack[index:]
                break

    def handle_data(self, data):
        self.stack[-1].children.append(data)


def text(node, omit=()):
    if node is None:
        return ""
    if isinstance(node, str):
        return node
    if node.tag in {"annotation", "annotation-xml"} or any(node.has(cls) for cls in omit):
        return ""
    if node.tag == "math":
        return node.attrs.get("alttext") or "".join(text(child, omit) for child in node.children)
    if node.tag == "br":
        return " "
    return "".join(text(child, omit) for child in node.children)


def compact(value):
    return SPACE.sub(" ", value).strip()


def ident(value):
    return re.sub(r"[^\w.:-]", "-", value, flags=re.ASCII)[:130].strip("-")


def number(node):
    value = compact(text(node.first("ltx_tag")))
    value = re.sub(r"^(?:appendix|chapter|section|fig(?:ure)?\.?|table|algorithm)\s+", "", value,
                   flags=re.I).strip(" .:()[]")
    return value if re.fullmatch(r"[\w .-]+", value, flags=re.ASCII) else ""


def fragment(href):
    # Only same-document links survive the conversion.
    return unquote(href[1:]) if href.startswith("#") else ""


def bibliography_anchor(key, index, used):
    base = ident(key) or str(index)
    while base in used:
        base = f"{base}-{index}"
    used.add(base)
    return base


def math_source(node):
    annotation = next((n for n in node.descendants() if n.tag == "annotation" and
                       n.attrs.get("encoding") == "application/x-tex"), None)
    value = (annotation and "".join(n for n in annotation.children if isinstance(n, str))) or node.attrs.get("alttext")
    return compact(value or "")


def normalize_math(source):
    source = re.sub(r"\\(?:nicefrac|mbox|text\{\\times\})(?![A-Za-z])",
                    lambda match: {r"\nicefrac": r"\frac", r"\mbox": r"\text",
                                   r"\text{\times}": r"\times"}[match[0]], source)
    # Some bindings leave TeX boxes in the annotation. Keep their math content.
    source = re.sub(r"\\lx@scalerel@block\s*\{\$([^$]*)\$\}", r"{\1}", source)
    source = re.sub(r"\\vbox\s*\{\s*\\hbox\s*\{\$([^$]*)\$\}\s*\}", r"{\1}", source)
    source = re.sub(r"\\begin\{array\}\s*\[\s*\]", r"\\begin{array}", source)

    def rgb(match):
        values = [max(0, min(255, round(float(part) * 255))) for part in match.groups()]
        return r"\color{#" + "".join(f"{value:02x}" for value in values) + "}"

    channel = r"\s*([0-9]*\.?[0-9]{1,10})\s*"
    source = re.sub(r"\\color\[rgb\]\{" + ",".join([channel] * 3) + r"\}", rgb, source)

    # Translate physics package delimiters to KaTeX's scalable delimiters.
    output, pos = [], 0
    delimiters = {"(": (")", "(", ")"), "[": ("]", "[", "]"), "{": ("}", r"\{", r"\}")}
    pattern = re.compile(r"\\(quantity|qty|order)\b")
    while match := pattern.search(source, pos):
        start = skip_space(source, match.end())
        opening = source[start:start + 1]
        output.append(source[pos:match.start()])
        closing, left, right = delimiters.get(opening, ("", "", ""))
        content, end = group(source, start, opening, closing, tolerant=True) if closing else (None, start)
        if content is None or not source[:end].endswith(closing):
            output.append(match[0])
            pos = match.end()
            continue
        prefix = ""
        if match[1] == "order":
            prefix, left, right = r"\mathcal{O}", "(", ")"
        output.append(prefix + r"\left" + left + normalize_math(content) + r"\right" + right)
        pos = end
    return "".join(output) + source[pos:]


def source_index(xml):
    graphics, keys, labels = {}, {}, {}
    with xml.open("rb") as stream:
        for _, element in ET.iterparse(stream, events=("end",)):
            tag = element.tag.removeprefix(LATEXML_NS)
            if node_id := element.get(XML_ID):
                if tag == "graphics":
                    graphics[node_id] = (element.get("graphic", ""), element.get("options", ""))
                elif tag in {"bibitem", "bibentry"}:
                    keys[node_id] = element.get("key", "")
                if label := element.get("labels"):
                    labels[node_id] = label.split()
            element.clear()
    return graphics, keys, labels


class Graphics:
    def __init__(self, config, output_dir, metadata, warnings):
        self.root = config["tex"].parent
        self.output_dir = output_dir
        self.metadata = metadata
        self.warnings = warnings
        self.overrides = config.get("figure_map", {})
        # Reuse Fineleaf's image sizing, naming and PDF trimming implementation.
        self.renderer = Parser({"figure_map": self.overrides}, config["tex"], "", config["figures_dir"], [], None, None)
        self.renderer.warnings = warnings
        self.renderer.graphic_dirs = [self.root, self.output_dir]

    def image(self, node):
        name, options = self.metadata.get(node.attrs.get("id"), ("", ""))
        src = urlsplit(node.attrs.get("src", ""))
        candidates = []
        if name in self.overrides:
            candidates.append(self.overrides[name])
        if not (src.scheme or src.netloc) and src.path:
            path = unquote(src.path)
            candidates.extend([self.output_dir / path, self.root / path])
        if name:
            candidates.append(self.root / name)
        path = next((path.resolve() for candidate in candidates
                     for path in self.paths(Path(candidate)) if path.is_file() and
                     (path.resolve().is_relative_to(self.root) or path.resolve().is_relative_to(self.output_dir) or
                      str(candidate) in self.overrides.values())), None)
        if path is None:
            self.warnings.append(f"Missing LaTeXML graphic: {name or node.attrs.get('id', 'unnamed image')}")
            return None
        if path.suffix.lower() == ".svg":
            try:
                return self.svg(ET.parse(path).getroot())
            except (ET.ParseError, ValueError) as error:
                self.warnings.append(f"Could not read SVG graphic {path.name}: {error}")
                return None
        try:
            return self.renderer.figure_asset(str(path), options if path.suffix.lower() == ".pdf" else "")
        except (OSError, RuntimeError, ValueError) as error:
            self.warnings.append(f"Could not render LaTeXML graphic {path.name}: {error}")
            return None

    @staticmethod
    def paths(path):
        yield path
        if path.suffix.lower() not in GRAPHIC_EXTENSIONS:
            yield from (Path(str(path) + ext) for ext in GRAPHIC_EXTENSIONS)

    def svg(self, node):
        namespace = "http://www.w3.org/2000/svg"
        xlink = "{http://www.w3.org/1999/xlink}"

        def sanitize(element):
            tag = element.tag.removeprefix("{" + namespace + "}")
            if tag not in {
                "svg", "g", "defs", "title", "desc", "symbol", "use", "path", "line", "rect", "circle",
                "ellipse", "polygon", "polyline", "text", "tspan", "textPath", "clipPath", "mask",
                "pattern", "marker", "linearGradient", "radialGradient", "stop", "image",
            }:
                return None
            attrs = {}
            for key, value in element.attrib.items():
                key = key.removeprefix(xlink)
                if key == "href":
                    if re.fullmatch(r"#[\w.:-]+|data:image/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=\s]+", value):
                        attrs[key] = value
                elif (re.fullmatch(r"[\w-]+", key) and not key.lower().startswith("on") and
                      key not in {"style", "xmlns", "src"} and "\\" not in value and
                      all(re.fullmatch(r"#[\w.:-]+", url.strip()) for url in re.findall(r"url\(([^)]*)\)", value, re.I))):
                    attrs[key] = value
            safe = ET.Element(tag, attrs)
            safe.text, safe.tail = element.text, element.tail
            safe.extend(child for item in element if (child := sanitize(item)) is not None)
            return safe

        svg = sanitize(node)
        if svg is None or svg.tag != "svg":
            raise ValueError("Expected an SVG element")
        svg.set("xmlns", namespace)
        data = ET.tostring(svg, encoding="utf-8")
        filename = "graphic-" + sha256(data).hexdigest()[:16] + ".svg"
        path = self.renderer.figures_dir / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        if not path.exists():
            path.write_bytes(data)
        asset = {"src": f"figures/{filename}"}
        if dimensions := image_size(path):
            asset.update(zip(("width", "height"), dimensions))
        return asset


def xml_svg(node):
    # HTMLParser folds SVG tag and attribute names. Restore the camel-case names
    # that affect geometry before serializing the image.
    names = {name.lower(): name for name in (
        "viewBox", "preserveAspectRatio", "clipPath", "clipPathUnits", "linearGradient", "radialGradient",
        "gradientTransform", "gradientUnits", "textPath", "startOffset", "patternUnits", "patternTransform",
        "patternContentUnits", "markerWidth", "markerHeight", "refX", "refY", "markerUnits", "maskUnits",
    )}
    attrs = {names.get(key, key).replace("xlink:href", "href"): value for key, value in node.attrs.items()
             if key != "xmlns"}
    element = ET.Element(names.get(node.tag, node.tag), attrs)
    previous = None
    for child in node.children:
        if isinstance(child, Node):
            previous = xml_svg(child)
            element.append(previous)
        elif previous is None:
            element.text = (element.text or "") + child
        else:
            previous.tail = (previous.tail or "") + child
    return element


class Adapter:
    def __init__(self, config, output_dir, graphics=None, keys=None, labels=None):
        self.config = config
        self.warnings = []
        self.graphics = Graphics(config, output_dir, graphics or {}, self.warnings)
        self.keys, self.labels = keys or {}, labels or {}
        tex = config["tex"]
        self.aux = read_aux(config.get("aux") or tex.with_suffix(".aux"))
        self.ids = Counter()
        self.used_ids = set()
        self.blocks, self.footnotes, self.references = [], [], []
        self.targets, self.notes, self.note_targets, self.citations = {}, {}, {}, {}
        self.reference_numbers = {}
        self.events = []

    def render(self, source):
        tree = HTMLTree(source).root
        document = tree.first("ltx_document")
        if not document:
            raise ValueError("LaTeXML-oxide did not produce a document")
        self.index_entries(document)
        self.walk(document, "", "")
        self.render_events()
        for node, note in self.notes.values():
            content = node.first("ltx_note_content") or node
            omit = {"ltx_note_mark", "ltx_note_type"}
            if content is node:
                omit.add("ltx_sup")
            note["html"] = self.contents(content, omit)
        if not self.blocks:
            raise ValueError("LaTeXML-oxide did not produce any reviewable blocks")

        title = compact(text(document.first("ltx_title_document"), {"ltx_note"}))
        names = (compact(text(n, {"ltx_note"})) for n in document.descendants() if n.has("ltx_personname"))
        affiliations = (compact(text(n, {"ltx_contact_name", "ltx_note"})) for n in document.descendants()
                        if n.has("ltx_role_affiliation") or n.has("ltx_affiliation"))
        metadata = {"title": title, "authors": ", ".join(dict.fromkeys(filter(None, names))),
                    "affiliation": "; ".join(dict.fromkeys(filter(None, affiliations)))}
        metadata = {key: self.config.get(key, value) for key, value in metadata.items()}
        return {
            **metadata, "slug": self.config.get("slug") or slugify(metadata["title"]) or "paper",
            "defaultLang": self.config.get("defaultLang", self.config.get("default_lang", "en")),
            "blocks": self.blocks, "footnotes": self.footnotes, "references": self.references,
        }

    def render_events(self):
        with ExitStack() as stack:
            artwork = None
            for block, node, heading in self.events:
                self.render_block(block, node, heading)
                if block.pop("missing_artwork", False):
                    if artwork is None:
                        artwork = self.pdf_artwork(stack)
                    if asset := artwork(block):
                        block.update(asset)
                        self.warnings.append(f"Recovered {block['id']} from the compiled PDF")
                    else:
                        self.warnings.append(f"No rendered artwork for {block['id']}")
                        number, caption = block.pop("number"), block.pop("caption")
                        block.update(type="paragraph", html=f"<strong>Figure {escape(number)}.</strong> {caption}".strip())

    def pdf_artwork(self, stack):
        path = self.config.get("pdf")
        if not path or not path.is_file():
            return lambda block: None
        try:
            import pymupdf
            from pdf_map import locate_float, read_lines
        except ImportError:
            return lambda block: None
        try:
            pdf = stack.enter_context(pymupdf.open(path))
        except (OSError, RuntimeError, ValueError) as error:
            self.warnings.append(f"Could not open compiled PDF for figure recovery: {error}")
            return lambda block: None
        pages = [list(read_lines(page)) for page in pdf]
        drawings = {}

        def recover(block):
            found = locate_float(pdf, pages, block, drawings, artwork_only=True)
            if not found:
                return None
            page, rect = found
            pixmap = pdf[page].get_pixmap(dpi=160, clip=rect, alpha=False)
            if not pixmap.width or not pixmap.height:
                return None
            directory = self.config["figures_dir"]
            directory.mkdir(parents=True, exist_ok=True)
            data = pixmap.tobytes("png")
            name = f'{block["id"]}-{sha256(data).hexdigest()[:10]}.png'
            (directory / name).write_bytes(data)
            return {"src": f"figures/{name}", "width": pixmap.width, "height": pixmap.height}

        return recover

    def index_entries(self, document):
        used_keys = set()
        for node in document.descendants():
            node_id = node.attrs.get("id", "")
            if node.has("ltx_bibitem"):
                index = len(self.references) + 1
                key = bibliography_anchor(self.keys.get(node_id) or node_id, index, used_keys)
                label = compact(text(node.first("ltx_role_refnum"))).strip("[]")
                num = int(label) if label.isdecimal() and len(label) < 10 and int(label) > 0 else index
                value = compact(text(node, {"ltx_tag", "ltx_bib_cited"}))
                self.references.append({"key": key, "num": num, "text": value})
                self.citations[node_id] = key
            if node.has("ltx_note") and (node.first("ltx_note_content") or node.has("ltx_role_footnotetext")):
                if node.has("ltx_role_footnotemark"):
                    continue
                note = {"num": len(self.footnotes) + 1, "html": ""}
                self.footnotes.append(note)
                self.notes[id(node)] = (node, note)
                if node_id:
                    self.note_targets[node_id] = note

    def contents(self, node, omit=()):
        if node is None:
            return ""
        return "".join(self.inline(child, omit) for child in node.children).strip()

    def math(self, node):
        def reference(match):
            value = self.reference_numbers.get(match[2])
            if not value:
                return match[0]
            return f"({value})" if match[1] == "eqref" else value

        source = re.sub(r"\\(eqref|ref)\{([^{}]+)\}", reference, math_source(node))
        return normalize_math(source)

    def inline(self, node, omit=(), *, table=False):
        if isinstance(node, str):
            return escape(re.sub(r"[ \t\r\n\f]+", " ", node), quote=False)
        if node.tag in IGNORED_TAGS or any(node.has(cls) for cls in omit):
            return ""
        if node.tag == "math":
            source = self.math(node)
            return inline_math(source) if source else escape(compact(text(node)))
        if node.has("ltx_note"):
            mark = node.first("ltx_note_mark")
            link = next((n for n in mark.descendants() if n.tag == "a"), None) if mark else None
            note = self.note_targets.get(fragment(link.attrs.get("href", ""))) if link else self.notes.get(id(node), (None, None))[1]
            if note and not node.has("ltx_note_unmarked"):
                num = note["num"]
                return f'<sup class="fn-ref" data-fn="{num}"><a href="#fn-{num}">{num}</a></sup>'
            return ""
        if node.tag == "br":
            return "<br>"
        if node.has("ltx_inline-block") and not any(isinstance(c, str) and c.strip() for c in node.children):
            lines = list(node.elements())
            if lines and all(line.has("ltx_p") for line in lines):
                return "<br/> ".join(self.inline(line, omit, table=table) for line in lines)
        if node.tag in {"ul", "ol", "dl"}:
            lines = [self.contents(item, omit={"ltx_tag"}) for item in node.elements()
                     if item.has("ltx_item") or item.tag == "li"]
            return "".join(f'<br>{i}. {line}' if node.tag == "ol" else f'<br>• {line}'
                           for i, line in enumerate(lines, 1))
        value = "".join(self.inline(child, omit, table=table) for child in node.children)
        if node.has("ltx_phantom") or node.has("ltx_hphantom"):
            return phantom_html(value)
        if node.tag == "a":
            target = fragment(node.attrs.get("href", ""))
            if key := self.citations.get(target):
                return f'<a class="cite-link" href="#ref-{key}" data-cite-key="{key}">{value}</a>'
            if anchor := self.targets.get(target):
                return f'<a href="#{anchor}">{value}</a>'
            return value
        if node.tag == "cite" or node.has("ltx_cite"):
            return f'<span class="cite-group">{value}</span>'
        if node.has("ltx_listingline"):
            return "<br>" + value.strip() + " "
        tag = node.tag if node.tag in {"em", "strong", "sup", "sub", "b", "i", "u"} else ""
        if node.has("ltx_font_bold") or node.has("ltx_font_bolditalic"):
            tag = "strong"
        elif node.has("ltx_font_italic") or node.has("ltx_emph"):
            tag = "em"
        if tag:
            value = f"<{tag}>{value}</{tag}>"
        if table and node.has("ltx_inline-block") and (alignment := horizontal_alignment(node)):
            width = style_value(node, "--ltx-box-width")
            if re.fullmatch(r"(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:pt|px|em|ex|rem|%)", width):
                return f'<span class="tex-box {alignment}" style="width:{width}">{value}</span>'
        if tag:
            return value
        if node.tag == "p" or node.has("ltx_para"):
            return " " + value + " "
        return value

    def add(self, kind, node, section, subsection, *, label="", heading=None):
        prefix = subsection or section or "front"
        if kind in HEADINGS or kind in {"equation", "figure", "table"}:
            for key in self.labels.get(node.attrs.get("id"), []):
                value = self.aux.get(key.removeprefix("LABEL:"), ("",))[0]
                if re.fullmatch(r"[\w .-]+", value, flags=re.ASCII):
                    label = value
                    break
        base = HEADINGS.get(kind, {"itemize": "list", "equation": "eq"}.get(kind, kind))
        if kind in HEADINGS:
            base += "-" + (ident(label) or slugify(text(heading, {"ltx_tag"}))[:110] or "untitled")
        elif kind in {"equation", "figure", "table"}:
            base += "-" + (ident(label) or ("star" if kind == "equation" else "unnumbered"))
        elif kind == "paragraph":
            base = f"p-{prefix}"
        while True:
            self.ids[base] += 1
            suffix = f"-{self.ids[base]}" if kind == "paragraph" or self.ids[base] > 1 else ""
            block_id = base[:160 - len(suffix)] + suffix
            if block_id not in self.used_ids:
                self.used_ids.add(block_id)
                break
        if kind == "section":
            section, subsection = block_id, ""
        elif kind in HEADINGS:
            subsection = block_id
        block = {"id": block_id, "type": kind, "section": section, "subsection": subsection}
        if kind in HEADINGS or kind in {"abstract", "figure", "table", "equation"}:
            block.update(anchor=block_id, number=label)
        self.record_number(node, label)
        self.bind(node, block_id)
        self.events.append((block, node, heading))
        return block

    def bind(self, node, block_id):
        if node_id := node.attrs.get("id"):
            self.targets.setdefault(node_id, block_id)

    def record_number(self, node, label):
        if label:
            for key in self.labels.get(node.attrs.get("id"), []):
                self.reference_numbers[key.removeprefix("LABEL:")] = label

    def walk(self, parent, section, subsection, heading=None):
        pending = []
        first = len(self.events)

        def flush():
            if any(compact(text(child)) or isinstance(child, Node) and child.tag == "math" for child in pending):
                node = Node("p", children=pending[:])
                self.add("paragraph", node, section, subsection)
            pending.clear()

        for node in parent.children:
            if isinstance(node, str):
                if section or subsection:
                    pending.append(node)
                continue
            if node.tag in IGNORED_TAGS or any(node.has(cls) for cls in (
                "ltx_authors", "ltx_author", "ltx_date", "ltx_title_document", "ltx_pagination",
                "ltx_tag", "ltx_ERROR", "ltx_note",
            )):
                continue

            kind = next((kind for kind in HEADINGS if node.has(f"ltx_{kind}")), "")
            if node.has("ltx_appendix") or node.has("ltx_chapter"):
                kind = "section"
            if kind:
                flush()
                section_heading = node.first("ltx_title")
                if section_heading is not None:
                    label = number(section_heading)
                    block = self.add(kind, node, section, subsection,
                                     label=label, heading=section_heading)
                    section, subsection = block["section"], block["subsection"]
                self.walk(node, section, subsection)
                continue
            if node.has("ltx_title"):
                continue
            if node.has("ltx_abstract") or node.has("ltx_keywords") or node.has("ltx_bibliography"):
                flush()
                kind = "abstract" if node.has("ltx_abstract") else ("keywords" if node.has("ltx_keywords") else "references")
                if kind != "references" or not self.ids[kind]:
                    self.add(kind, node, "", "")
                continue
            if node.has("ltx_equation") or node.has("ltx_equationgroup") or (
                node.tag == "math" and node.attrs.get("display") == "block"
            ):
                flush()
                block = self.add("equation", node, section, subsection, label=number(node))
                for row in node.descendants():
                    if row.has("ltx_equation"):
                        self.bind(row, block["id"])
                        self.record_number(row, number(row))
                continue
            if node.tag == "figure" or node.has("ltx_figure") or node.has("ltx_table") or node.has("ltx_tabular"):
                flush()
                self.float_blocks(node, section, subsection)
                continue
            if node.tag in {"ul", "ol", "dl"}:
                flush()
                self.add("itemize", node, section, subsection)
                continue
            if any(node.has(cls) for cls in (
                "ltx_theorem", "ltx_proof", "ltx_algorithm", "ltx_listing", "ltx_paragraph", "ltx_subparagraph",
                "ltx_acknowledgements", "ltx_acknowledgments",
            )):
                flush()
                self.walk(node, section, subsection, node.first("ltx_title"))
                continue
            if node.tag in {"p", "pre"} or node.has("ltx_listingline"):
                if pending:
                    node = Node(node.tag, node.attrs, pending[:] + node.children)
                    pending.clear()
                if text(node).strip() or node.first("ltx_note"):
                    self.add("paragraph", node, section, subsection)
                continue
            if node.tag in {"div", "section", "article", "blockquote", "header", "main", "aside"}:
                flush()
                self.walk(node, section, subsection)
                continue
            pending.append(node)
        flush()
        if len(self.events) > first:
            self.bind(parent, self.events[first][0]["id"])
            if heading and self.events[first][0]["type"] == "paragraph":
                block, node, _ = self.events[first]
                self.events[first] = block, node, heading

    def float_blocks(self, node, section, subsection):
        captions = [child for child in node.elements() if child.has("ltx_caption") or child.tag == "figcaption"]
        caption = captions[0] if captions else None
        if caption is not None and re.match(r"Algorithm\s", compact(text(caption)), re.I):
            block = self.add("paragraph", node, section, subsection, heading=caption)
            block["role"] = "algorithm"
            for line in node.descendants():
                if line.has("ltx_listingline"):
                    self.bind(line, block["id"])
            return
        panels = [child for child in node.descendants() if child.tag == "figure" and
                  (child.has("ltx_table") or any(
                      c.tag == "figcaption" and re.match(r"Table\s", compact(text(c)), re.I)
                      for c in child.elements()))]
        is_table = (node.has("ltx_table") or node.has("ltx_tabular") or
                    caption is not None and bool(re.match(r"Table\s", compact(text(caption)), re.I)))
        if not caption and panels and not is_table:
            for panel in panels:
                self.float_blocks(panel, section, subsection)
            return
        if not is_table and not caption and not any(child.tag in {"img", "svg"} for child in node.descendants()):
            self.walk(node, section, subsection)
            return
        label = number(caption) if caption is not None else ""
        block = self.add("table" if is_table else "figure", node, section, subsection, label=label, heading=caption)
        for child in node.descendants():
            if child.tag == "figure":
                self.bind(child, block["id"])

    def render_block(self, block, node, heading):
        kind = block["type"]
        if kind in HEADINGS:
            title = self.contents(heading, omit={"ltx_tag"})
            block.update(title=title, plain_title=plain(title))
        elif kind == "references":
            pass
        elif kind in {"abstract", "keywords", "paragraph"}:
            omit = {"ltx_title"}
            if block.get("role") == "algorithm":
                omit.add("ltx_caption")
            elif not node.has("ltx_listingline"):
                omit.add("ltx_tag")
            content = self.contents(node, omit)
            if heading:
                content = f"<strong>{self.contents(heading)}</strong> {content}"
            block["html"] = content
            if kind == "paragraph":
                block["anchor"] = block["id"]
        elif kind == "itemize":
            block.update(items=[self.contents(child, omit={"ltx_tag"}) for child in node.elements()
                                if child.tag in {"li", "dd", "dt"}], ordered=node.tag == "ol", anchor=block["id"])
        elif kind == "equation":
            self.equation(block, node)
            if not block["latex"]:
                return
        elif kind in {"table", "figure"}:
            block["caption"] = self.contents(heading, omit={"ltx_tag"})
            if kind == "table":
                block["caption"] = re.sub(r"^(?:<br\s*/?>\s*)+", "", block["caption"])
                tables = [node] if node.has("ltx_tabular") else [
                    n for n in node.descendants() if n.has("ltx_tabular")]
                block["html"] = "".join(self.table(table) for table in tables)
                if note := node.first("ltx_tablenotes"):
                    block["note"] = self.contents(note)
            else:
                images = self.figure(node)
                if not images:
                    block["missing_artwork"] = True
                else:
                    block.update(images[0])
                    if len(images) > 1:
                        block["images"] = images
        self.blocks.append(block)

    def equation(self, block, node):
        rows = [n for n in node.descendants() if n.has("ltx_equation") and n.tag == "tr"] or [node]
        lines = []
        for row in rows:
            maths = [row] if row.tag == "math" else [n for n in row.descendants() if n.tag == "math"]
            parts = [self.math(math) for math in maths]
            if any(parts):
                lines.append(" & ".join(parts))
        source = " \\\\ ".join(lines)
        if len(lines) > 1 or any(" & " in line for line in lines):
            source = r"\begin{aligned}" + source + r"\end{aligned}"
        block["latex"] = source
        numbers = [value for row in rows if (value := number(row))]
        if len(numbers) > 1:
            block["numbers"] = numbers

    def figure(self, node):
        images = []
        for child in node.elements():
            if child.tag == "img":
                asset = self.graphics.image(child)
                if asset:
                    images.append(asset)
            elif child.tag == "svg":
                try:
                    images.append(self.graphics.svg(xml_svg(child)))
                except (OSError, ValueError) as error:
                    self.warnings.append(f"Could not convert generated SVG: {error}")
            elif child.tag != "figcaption":
                images.extend(self.figure(child))
        return images

    def table(self, node):
        groups = []
        loose = []
        for child in node.elements():
            if child.tag in {"thead", "tbody", "tfoot"}:
                groups.append((child.tag, self.table_rows(child.elements())))
            elif child.tag == "tr" or child.has("ltx_tr"):
                loose.append(child)
        if loose:
            rows = self.table_rows(loose)
            boundary = next((i for i, row in enumerate(rows)
                             if not all(cell.scope for cell in row.cells)), len(rows))
            if boundary:
                groups.append(("thead", rows[:boundary]))
            groups.append(("tbody", rows[boundary:]))
        if groups and groups[0][0] == "tbody":
            rows = groups[0][1]
            if count := ruled_header_count(rows):
                groups[:1] = [("thead", rows[:count]), ("tbody", rows[count:])]

        parts = ['<table class="academic-table">']
        for index, (tag, rows) in enumerate(groups):
            if not rows:
                continue
            if tag == "thead":
                head = header_lines(rows)
                if index + 1 < len(groups) and groups[index + 1][0] == "tbody":
                    body = groups[index + 1][1]
                    count = 0
                    for row in body:
                        filled = [cell for cell in row.cells if plain(cell.html).strip()]
                        if (not filled or len(filled) == len(row.cells) or any(c.top_rule for c in row.cells)
                                or any(c.scope != "col" for c in filled)):
                            break
                        count += 1
                    if count and len(combined := header_lines(rows + body[:count])) == 1:
                        head = combined
                        del body[:count]
                parts.append(render_table_head(head))
                continue

            parts.append(f"<{tag}>")
            span_end = 0
            for i, row in enumerate(rows):
                # Splitting a tbody clips every active rowspan at the boundary.
                rule = row.cells[0].top_rule
                divider = rule and all(c.top_rule == rule for c in row.cells) and i >= span_end
                if divider and i and tag == "tbody":
                    parts.append("</tbody><tbody>")
                if divider:
                    row.classes.add("dashed-divider" if rule == "dashed" else "group-divider")
                parts.append(row.open_tag())
                for cell in row.cells:
                    if divider:
                        cell.top_rule = ""
                    parts.append(cell.render())
                    span_end = max(span_end, i + cell.rowspan)
                parts.append("</tr>")
            parts.append(f"</{tag}>")
        return "".join(parts) + "</table>"

    def table_rows(self, nodes):
        rows = []
        physical_spans, logical_spans = {}, {}
        decorations = {}
        for physical, row in enumerate(nodes):
            cells = [c for c in row.elements() if c.tag in {"th", "td"} or c.has("ltx_td")]
            if not cells:
                continue
            positioned = []
            column = 0
            for node in cells:
                while physical_spans.get(column, 0) > physical:
                    column += 1
                width, height = cell_span(node, "colspan"), cell_span(node, "rowspan")
                positioned.append((column, width, node))
                if height > 1:
                    physical_spans.update({j: physical + height for j in range(column, column + width)})
                column += width

            # A TeX leader can occupy a separate alignment row. Carry its paint
            # to the covered columns of the next data row.
            empty_span = (len(cells) == 1 and positioned[0][1] > 1
                          and cell_span(cells[0], "rowspan") == 1
                          and not background_color(cells[0]) and not background_color(row)
                          and not any(cell_border(cells[0], side) for side in ("t", "b")))
            leader_row = any(c.first("ltx_leader") or c.first("ltx_leaderfill") for c in cells)
            if (empty_span or leader_row) and all(layout_only(c) for c in cells):
                for start, width, node in positioned:
                    rule = node.first("ltx_rule")
                    if rule is None:
                        continue
                    if rule.has("ltx_leader") and re.fullmatch(r"0(?:\.0+)?(?:pt|px)?", style_value(rule, "height")):
                        decoration = {"background": background_color(rule)}
                    else:
                        decoration = {"top_rule": "dashed" if node.first("ltx_leaderfill") else "solid"}
                    for j in range(start, start + width):
                        decorations.setdefault(j, {}).update(decoration)
                continue

            line = []
            for start, width, node in positioned:
                # Oxide counted the decorative row and may have emitted a
                # placeholder for a multirow label that still covers this cell.
                if logical_spans.get(start, 0) > len(rows) and not list(node.elements()) and not text(node).strip():
                    continue
                cell = self.table_cell(node)
                cell.start = start
                cell.background = background_color(node)
                paint = decorations.get(start, {})
                if all(decorations.get(j, {}) == paint for j in range(start, start + width)):
                    cell.background = cell.background or paint.get("background", "")
                    cell.top_rule = paint.get("top_rule", cell.top_rule)
                if cell.rowspan > 1:
                    logical_spans.update({j: len(rows) + cell.rowspan for j in range(start, start + width)})
                line.append(cell)
            if line:
                rows.append(TableRow(line, background_color(row)))
            decorations.clear()
        return rows

    def table_cell(self, node):
        align = horizontal_alignment(node)
        # Oxide 0.8 leaves an undefined makecell marker before the rendered lines.
        children = list(node.children)
        for i, child in enumerate(children):
            if isinstance(child, Node) and child.has("ltx_ERROR") and text(child) == r"\makecell":
                children[i] = ""
                if i + 1 < len(children) and isinstance(children[i + 1], str):
                    children[i + 1] = re.sub(r"^\s*\[[tcbrl ]*\]", "", children[i + 1])
        content = "".join(self.inline(child, table=True) for child in children).strip().replace("<br>", "<br/> ")
        scope = node.attrs.get("scope") if node.tag == "th" else None
        width, height = cell_span(node, "colspan"), cell_span(node, "rowspan")
        if node.tag == "th" and scope not in {"row", "col", "rowgroup", "colgroup"}:
            scope = ("colgroup" if width > 1 else "col") if node.has("ltx_th_column") else (
                "rowgroup" if height > 1 else "row")
        return TableCell(0, width, height, align, content, partial_rule=node.has("partial-rule"),
                         scope=scope, top_rule=cell_border(node, "t"), bottom_rule=cell_border(node, "b"))


def layout_only(node):
    return (not text(node).strip() and all(c.tag == "span" for c in node.descendants()))


def style_value(node, key):
    for declaration in reversed(node.attrs.get("style", "").split(";")):
        prop, _, value = declaration.partition(":")
        if prop.strip() == key:
            return value.strip()
    return ""


def background_color(node):
    return css_color(style_value(node, "background-color") or style_value(node, "--ltx-bg-color")
                     or node.attrs.get("bgcolor", "") or node.attrs.get("backgroundcolor", "")
                     or node.attrs.get("background-color", ""))


def horizontal_alignment(node):
    names = {"left": "text", "center": "center", "right": "metric"}
    explicit = style_value(node, "text-align") or node.attrs.get("align")
    if explicit in names:
        return names[explicit]
    return next((align for name, align in names.items() if node.has("ltx_align_" + name)), "")


def cell_border(cell, side):
    edge = "top" if side == "t" else "bottom"
    style = style_value(cell, f"border-{edge}-style") or style_value(cell, f"border-{edge}")
    if cell.has(f"ltx_border_{side}_dashed") or "dashed" in style.split():
        return "dashed"
    if cell.has(f"ltx_border_{side}") or cell.has(f"ltx_border_{side * 2}") or "solid" in style.split():
        return "solid"
    return ""


def cell_span(cell, key):
    value = cell.attrs.get(key) or next((cls.removeprefix(f"ltx_{key}_")
                                        for cls in cell.attrs.get("class", "").split()
                                        if cls.startswith(f"ltx_{key}_")), "")
    return int(value) if re.fullmatch(r"[1-9][0-9]{0,3}", value) else 1


def ruled_header_count(rows):
    grid = [row.cells for row in rows]
    span_end = 0
    for i, (upper, lower) in enumerate(zip(grid, grid[1:]), 1):
        span_end = max(span_end, i - 1 + max(c.rowspan for c in upper))
        # A spanning heading is subdivided when a child starts inside its span.
        child_starts = {c.start for c in lower}
        subdivided = any(c.rowspan == 1 and any(c.start < j < c.start + c.colspan for j in child_starts)
                         for c in upper if c.colspan > 1)
        full = all(c.bottom_rule == "solid" for c in upper) or all(c.top_rule == "solid" for c in lower)
        if full and span_end <= i:
            # Adjacent cmidrules can cover every column. Look for the closing
            # rule below the subheadings before committing to the longer header.
            if not (subdivided and i + 1 < len(rows) and (
                    all(c.bottom_rule == "solid" for c in lower) or all(c.top_rule == "solid" for c in grid[i + 1]))):
                return i
        if not subdivided:
            break
    return 0


def header_lines(rows):
    ruled = False
    grid = []
    for row in rows:
        cells = []
        for cell in row.cells:
            scope = cell.scope if cell.scope in {"col", "colgroup"} else None
            cells.append(replace(cell, top_rule="", bottom_rule="", scope=scope))
        grid.append(replace(row, cells=cells))
    for i in range(len(rows) - 1):
        upper, lower = rows[i].cells, rows[i + 1].cells
        columns = {j for c in lower if c.top_rule for j in range(c.start, c.start + c.colspan)}
        if columns or any(c.bottom_rule for c in upper):
            ruled = True
            for source, cell in zip(upper, grid[i].cells):
                if source.rowspan == 1 and (source.bottom_rule or
                        columns.issuperset(range(cell.start, cell.start + cell.colspan))):
                    cell.partial_rule = True
    return grid if ruled else merge_header_lines(grid)


def convert(binary, args, directory, cwd, stage, warnings):
    log = directory / f"{stage}.log"
    command = [binary, "--log", str(log), "--timeout", "120", *map(str, args)]
    env = {**os.environ, "LATEXML_DISABLE_SHELL_ESCAPE": "1"}
    try:
        result = subprocess.run(command, cwd=cwd, env=env, stdout=subprocess.DEVNULL,
                                stderr=subprocess.PIPE, text=True, errors="replace", timeout=180)
    except subprocess.TimeoutExpired as error:
        raise ValueError(f"LaTeXML-oxide timed out during {stage}") from error
    diagnostics = [line for line in result.stderr.splitlines()
                   if line.startswith(("Warning:", "Error:", "Fatal:", "Conversion complete:"))]
    if result.returncode:
        detail = next((line for line in reversed(diagnostics) if line.startswith(("Fatal:", "Error:"))),
                      next(iter(result.stderr.splitlines()), "No diagnostics"))
        raise ValueError(f"LaTeXML-oxide {stage} failed (exit {result.returncode}): {detail}")
    warnings.extend(f"LaTeXML-oxide {stage}: {line}" for line in diagnostics)


def build(config, binary):
    tex = config.get("tex")
    if tex is None:
        raise ValueError("Set tex in paper.config.json or supply --tex")
    if not tex.is_file():
        raise FileNotFoundError(tex)
    with TemporaryDirectory(prefix="fineleaf-latexml-") as scratch:
        output = Path(scratch)
        xml, html = output / "paper.xml", output / "paper.html"
        source = tex
        warnings = []
        paths = dict.fromkeys([tex.parent, *(bib.parent for bib in config["bib"])])
        if bbl := config.get("bbl"):
            staged = output / "input"
            staged.mkdir()
            source = staged / tex.name
            shutil.copyfile(tex, source)
            shutil.copyfile(bbl, source.with_suffix(".bbl"))
        bibliography = ["--nobibtex"] if source.with_suffix(".bbl").is_file() else []
        search = [item for path in paths for item in ("--path", path)]
        convert(binary, ["--dest", xml, *bibliography, *search, "--", source],
                output, tex.parent, "TeX conversion", warnings)
        try:
            graphics, keys, labels = source_index(xml)
        except (OSError, ET.ParseError) as error:
            raise ValueError(f"LaTeXML-oxide did not produce readable XML: {error}") from error
        convert(binary, ["--dest", html, "--mathtex", "--nodefaultresources", "--nocache",
                         "--nographicimages", "--sourcedirectory", tex.parent, *search, "--", xml],
                output, tex.parent, "HTML conversion", warnings)
        adapter = Adapter(config, output, graphics, keys, labels)
        paper = adapter.render(html.read_text(encoding="utf-8"))
        write_json(config["out"], paper)
        return paper, warnings + adapter.warnings
