#!/usr/bin/env python3
"""Convert a local LaTeX manuscript into Fineleaf's review document."""
import argparse
from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
import hashlib
import html
import json
import os
from pathlib import Path
import re
import shutil
import struct
import sys
import unicodedata


COMMAND = re.compile(r"\\([a-zA-Z@]+|.)", re.S)
PARAGRAPH = re.compile(r"\n[ \t]*\n|\\par\b")
SPACE = re.compile(r"\s+")
HEADING = {"section": 0, "subsection": 1, "subsubsection": 2}
MATH_ENVS = {"equation", "align", "gather", "multline", "displaymath", "eqnarray"}
FLOAT_ENVS = {"figure", "table"}
WRAP_FLOATS = {"wrapfigure": "figure", "wraptable": "table"}
STYLES = {"emph": "em", "textit": "em", "textsl": "em", "textbf": "strong", "texttt": "span",
          "underline": "u", "textsuperscript": "sup", "textsubscript": "sub"}
UNWRAP = {"text": 1, "textrm": 1, "textsf": 1, "textsc": 1, "mbox": 1,
          "url": 1, "href": 2, "textcolor": 2, "colorbox": 2, "foreignlanguage": 2}
DROP = {"label": 1, "hspace": 1, "vspace": 1, "rule": 2, "marginpar": 1, "color": 1,
        "footnotemark": 0, "index": 1, "citeindex": 1, "smallskip": 0, "medskip": 0,
        "bigskip": 0, "noindent": 0, "ignorespaces": 0, "centering": 0, "maketitle": 0, "newpage": 0,
        "clearpage": 0, "pagebreak": 0, "boldmath": 0, "unboldmath": 0, "and": 0,
        "tiny": 0, "scriptsize": 0, "small": 0, "large": 0, "Large": 0,
        "LARGE": 0, "huge": 0, "Huge": 0, "normalsize": 0, "footnotesize": 0,
        "bf": 0, "bfseries": 0, "it": 0, "em": 0, "rm": 0, "sf": 0, "tt": 0}
ACCENTS = {"'": "\u0301", "\x60": "\u0300", '"': "\u0308", "^": "\u0302", "~": "\u0303",
           "=": "\u0304", ".": "\u0307", "c": "\u0327", "v": "\u030c", "u": "\u0306",
           "H": "\u030b", "r": "\u030a", "k": "\u0328", "d": "\u0323", "b": "\u0331"}
CHARS = {"%": "%", "&": "&", "$": "$", "_": "_", "#": "#", "{": "{", "}": "}",
         " ": " ", ",": "\u2009", ";": " ", ":": " ", "!": "", "/": "", "\\": " ",
         "L": "Ł", "l": "ł", "o": "ø", "O": "Ø", "ss": "ß", "ae": "æ", "AE": "Æ",
         "oe": "œ", "OE": "Œ", "i": "ı", "j": "ȷ", "textbackslash": "\\",
         "LaTeX": "LaTeX", "TeX": "TeX", "ldots": "…", "dots": "…", "newblock": " ",
         "quad": " ", "qquad": " ", "enspace": " ", "space": " "}
REF_KINDS = {"section": "Section", "subsection": "Section", "subsubsection": "Section",
             "figure": "Figure", "table": "Table", "equation": "Equation"}
CITES = {"cite", "citep", "citet", "citealp", "citealt", "citeauthor", "citeyear"}
REFS = {"ref", "eqref", "autoref", "cref", "Cref", "pageref"}
INLINE_BUILTINS = CHARS.keys() | ACCENTS.keys() | STYLES.keys() | UNWRAP.keys() | DROP.keys() | CITES | REFS | {
    "footnote", "footnotetext", "thanks", "nicefrac", "frac", "makecell", "shortstack",
    "phantom", "hphantom", "begin", "end", "verb",
}
MACRO_DEFINITIONS = {"newcommand", "renewcommand", "providecommand"}
GRAPHIC_EXTENSIONS = (".pdf", ".png", ".jpg", ".jpeg", ".webp", ".svg")

REGISTER_NUMBER = r"[+-]?\s*(?:\d+(?:\.\d*)?|\.\d+)"
REGISTER_UNIT = r"\s*(?:true\s*)?(?:pt|pc|in|bp|cm|mm|dd|cc|sp|em|ex|mu|fil{1,3})\b"
REGISTER = re.compile(rf"\s*=?\s*{REGISTER_NUMBER}(?:{REGISTER_UNIT}"
                      rf"(?:\s+(?:plus|minus)\s+{REGISTER_NUMBER}{REGISTER_UNIT})*)?")
REGISTER_NAMES = set("""
    looseness widowpenalty clubpenalty displaywidowpenalty interlinepenalty
    brokenpenalty exhyphenpenalty hyphenpenalty pretolerance tolerance
    hbadness vbadness linepenalty emergencystretch parskip parindent tabcolsep
    arraycolsep baselineskip lineskip lineskiplimit hsize vsize hfuzz vfuzz
    abovedisplayskip belowdisplayskip abovedisplayshortskip belowdisplayshortskip
    textwidth textheight columnsep columnwidth linewidth
""".split())
PARAMETER = re.compile(r"#([1-9])")
CONTROL_SPACE = re.compile(r"[ \t]*(?:\n(?![ \t]*\n)[ \t]*)?")
PRIMITIVE_IFS = set("""
    if ifx ifcat ifnum ifdim ifodd ifvmode ifhmode ifmmode ifinner ifvoid ifhbox
    ifvbox ifeof ifcase ifdefined ifcsname iffontchar ifincsname
""".split())


def skip_space(source, pos):
    while pos < len(source) and source[pos].isspace():
        pos += 1
    return pos


def group(source, pos, opening="{", closing="}", *, tolerant=False):
    """Read a balanced group, allowing the end of a sliced prose block in tolerant mode."""
    pos = skip_space(source, pos)
    if pos >= len(source) or source[pos] != opening:
        return None, pos
    start = pos + 1
    depth, braces = 1, 0
    pos += 1
    while pos < len(source):
        ch = source[pos]
        if ch == "\\":
            pos += 2
            continue
        if opening != "{" and ch in "{}":
            braces += 1 if ch == "{" else -1
        if not braces:
            if ch == opening:
                depth += 1
            if ch == closing:
                depth -= 1
                if not depth:
                    return source[start:pos], pos + 1
        pos += 1
    if tolerant:
        return source[start:], len(source)
    raise ValueError(f"Unclosed LaTeX group near {source[start:start + 45]!r}")


def arguments(source, pos, count, option_limit=None, *, tolerant=False):
    options, args = [], []
    while option_limit is None or len(options) < option_limit:
        option, end = group(source, pos, "[", "]", tolerant=tolerant)
        if option is None:
            break
        options.append(option)
        pos = end
    for _ in range(count):
        value, end = group(source, pos, tolerant=tolerant)
        if value is None:
            break
        args.append(value)
        pos = end
    return options, args, pos


def expand_macro(source, pos, macro, *, tolerant=False):
    arity, defaults, replacement = macro
    options, args, end = arguments(source, pos, arity - bool(defaults), int(bool(defaults)),
                                   tolerant=tolerant)
    if defaults:
        args.insert(0, options[0] if options else defaults[0])
    if len(args) != arity:
        return None, pos
    return PARAMETER.sub(lambda m: args[int(m[1]) - 1] if int(m[1]) <= arity else m[0],
                         replacement), end


def calls(source, names, count=1):
    for match in re.finditer(r"\\(?:[a-zA-Z@]+|.)", source, re.S):
        name = match[0][1:]
        if name not in names:
            continue
        end = match.end() + (source[match.end():match.end() + 1] == "*")
        opts, args, end = arguments(source, end, count)
        if len(args) == count:
            yield name, opts, args, match.start(), end


def top_split(source, delimiter):
    parts = []
    start = pos = depth = 0
    while pos < len(source):
        char = source[pos]
        if depth == 0 and source.startswith(delimiter, pos):
            parts.append(source[start:pos])
            pos += len(delimiter)
            if delimiter == r"\\":
                if source[pos:pos + 1] == "*":
                    pos += 1
                _, pos = group(source, pos, "[", "]")
            start = pos
        elif char == "\\":
            pos += 2
        else:
            if char in "{}":
                depth += 1 if char == "{" else -1
            pos += 1
    return [*parts, source[start:]]


TABLE_ALIGNMENT = dict.fromkeys("lpmbX", "text") | dict.fromkeys("rS", "metric") | {"c": "center"}
TABLE_RULE = re.compile(r"\\(toprule|midrule|bottomrule|hline|specialrule|cmidrule|cline|hdashline|"
                        r"noalign|addlinespace|rule|vspace)\b\*?")


def phantom_html(content):
    return f'<span class="tex-phantom" aria-hidden="true">{content}</span>'


def css_color(value):
    # Only carry a color literal into the generated style attribute.
    value = value.strip()
    if re.fullmatch(r"#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|[a-zA-Z]{1,24}", value):
        return value
    if re.fullmatch(r"(?:rgb|hsl)a?\([0-9.,% /]+\)", value, re.I):
        return value
    return ""


def table_columns(spec):
    columns, pos = [], 0
    while pos < len(spec):
        token = spec[pos]
        pos += 1
        if token in "*pmb@!><{":
            value, pos = group(spec, pos - (token == "{"))
            if token == "*":
                repeated, pos = group(spec, pos)
                if value and repeated and re.fullmatch(r"\s*[0-9]{1,3}\s*", value):
                    columns.extend(table_columns(repeated) * min(int(value), 100))
        elif token == "S":
            _, pos = group(spec, pos, "[", "]")
        if token in TABLE_ALIGNMENT:
            columns.append(TABLE_ALIGNMENT[token])
    return columns


@dataclass
class TableCell:
    start: int
    colspan: int
    rowspan: int
    alignment: str
    html: str
    indented: bool = False
    partial_rule: bool = False
    scope: str | None = None
    background: str = ""
    top_rule: str = ""
    bottom_rule: str = ""

    def render(self, scope=None):
        scope = scope or self.scope
        styles = [self.alignment or ("center" if scope == "colgroup" else "text")]
        if self.partial_rule:
            styles.append("partial-rule")
        if self.top_rule:
            styles.append(self.top_rule + "-top")
        if self.bottom_rule:
            styles.append(self.bottom_rule + "-bottom")
        if self.background:
            styles.append("shaded")
        if self.indented and scope not in {"col", "colgroup"}:
            styles.append("indented-label")
        attrs = [f'class="{" ".join(styles)}"']
        if self.background:
            attrs.append(f'style="--table-fill:{self.background}"')
        if scope:
            attrs.append(f'scope="{scope}"')
        if self.rowspan > 1:
            attrs.append(f'rowspan="{self.rowspan}"')
        if self.colspan > 1:
            attrs.append(f'colspan="{self.colspan}"')
        tag = "th" if scope else "td"
        return f'<{tag} {" ".join(attrs)}>{self.html}</{tag}>'


@dataclass
class TableRow:
    cells: list[TableCell]
    background: str = ""
    classes: set = field(default_factory=set)

    def open_tag(self):
        classes = self.classes | ({"shaded"} if self.background else set())
        label = f' class="{" ".join(sorted(classes))}"' if classes else ""
        fill = f' style="--table-fill:{self.background}"' if self.background else ""
        return f"<tr{label}{fill}>"


def merge_header_lines(rows):
    """Join a rectangular header only when each later line continues the one above."""
    if len(rows) < 2 or any(row.background or row.classes for row in rows):
        return rows
    grid = [row.cells for row in rows]
    if any(cell.colspan != 1 or cell.rowspan != 1 or cell.partial_rule
           or cell.background or cell.scope not in {None, "col"} for row in grid for cell in row):
        return rows
    for above, line in zip(grid, grid[1:]):
        filled = [i for i, cell in enumerate(line) if plain(cell.html).strip()]
        if len(line) != len(above) or not filled or len(filled) == len(line):
            return rows
        if any(not plain(above[i].html).strip() or above[i].alignment != line[i].alignment for i in filled):
            return rows
    cells = [replace(column[0], html="<br/> ".join(cell.html for cell in column if plain(cell.html).strip()))
             for column in zip(*grid)]
    return [TableRow(cells)]


def table_colgroups(row):
    if any(cell.colspan > 1 for cell in row):
        return "".join(f'<colgroup span="{cell.colspan}"></colgroup>' for cell in row)
    return ""


def render_table_head(rows):
    if not rows:
        return ""
    parts = [table_colgroups(rows[0].cells), "<thead>"]
    for row in rows:
        parts.append(row.open_tag())
        for cell in row.cells:
            parts.append(cell.render("colgroup" if cell.colspan > 1 or cell.scope == "colgroup" else "col"))
        parts.append("</tr>")
    return "".join(parts) + "</thead>"


def table_color(model, value, palette):
    value = value.strip()
    if model == "HTML":
        return "#" + value if re.fullmatch(r"[0-9a-fA-F]{6}", value) else ""
    if model in {"rgb", "RGB", "gray"}:
        parts = [part.strip() for part in value.split(",")]
        if len(parts) != (1 if model == "gray" else 3) or not all(
                re.fullmatch(r"(?:[0-9]{1,3}(?:\.[0-9]*)?|\.[0-9]+)", part) for part in parts):
            return ""
        maximum = 255 if model == "RGB" else 1
        if any(float(part) > maximum for part in parts):
            return ""
        channels = parts * 3 if model == "gray" else parts
        return "#" + "".join(f"{round(float(part) * 255 / maximum):02x}" for part in channels)
    if model not in {"", "named"}:
        return ""
    base, *mix = value.split("!")
    color = palette.get(base) or css_color(base)
    if not mix:
        return color
    if len(mix) > 2 or not re.fullmatch(r"\d{1,3}", mix[0]) or int(mix[0]) > 100:
        return ""
    other = (palette.get(mix[1]) or css_color(mix[1])) if len(mix) == 2 and mix[1] else "white"
    if color and other:
        return f"color-mix(in srgb, {color} {int(mix[0])}%, {other})"
    return ""


def table_cell_source(source, macros, palette):
    width = height = 1
    alignment = None
    fills = {}
    expansions = 0
    while source := source.strip():
        if source.startswith("{"):
            value, end = group(source, 0)
            if end == len(source):
                source = value
                continue
        command = COMMAND.match(source)
        if (command and expansions < 20 and (macro := macros.get(command[1]))
                and re.match(r"\\(?:cell|row)color\b", macro[2])):
            replacement, end = expand_macro(source, command.end(), macro)
            if replacement is not None:
                expansions += 1
                source = replacement + source[end:]
                command = COMMAND.match(source)
        if command and command[1] in {"rowcolor", "cellcolor"}:
            options, args, end = arguments(source, command.end(), 1)
            if not args:
                break
            fills[command[1]] = table_color(options[0] if options else "", args[0], palette)
            _, _, end = arguments(source, end, 0, option_limit=2)
            source = source[end:]
            continue
        match = re.match(r"\\(multicolumn|multirow)\b", source)
        if not match:
            break
        args, end = [], match.end()
        for _ in range(3):
            _, arg, end = arguments(source, end, 1)
            args.extend(arg)
        if len(args) != 3:
            break
        count, spec, value = args
        if re.fullmatch(r"\s*[0-9]{1,3}\s*", count) and 0 < int(count) <= 100:
            if match[1] == "multicolumn":
                width = int(count)
                alignment = next(iter(table_columns(spec)), None)
            else:
                height = int(count)
        source = value + source[end:]
    return source, width, height, alignment, fills


def split_paragraphs(source):
    start = pos = depth = 0
    while pos < len(source):
        if depth == 0 and (separator := PARAGRAPH.match(source, pos)):
            yield source[start:pos]
            start = pos = separator.end()
        elif source[pos] == "\\":
            pos += 2
        else:
            if source[pos] in "{}":
                depth = max(0, depth + (1 if source[pos] == "{" else -1))
            pos += 1
    yield source[start:]


def strip_comments(source):
    return re.sub(r"\\(?:[A-Za-z@]+|[^\n])|%[^\n]*(?:\n[ \t]*|$)",
                  lambda m: "" if m[0].startswith("%") else m[0], source)


def read_source(path, main_dir=None, stack=(), *, missing_inputs=None):
    path = path.resolve()
    if path in stack:
        raise ValueError(f"Circular LaTeX input: {path}")
    root = main_dir or path.parent
    source = strip_comments(path.read_text(encoding="utf-8-sig"))
    output, cursor = [], 0
    for _, _, (name,), start, end in calls(source, {"input", "include"}):
        if start < cursor:
            continue
        name = name.strip()
        target = root / name
        if not target.suffix:
            target = target.with_suffix(".tex")
        if not target.is_file() and path.parent != root:
            nested = path.parent / name
            target = nested if nested.suffix else nested.with_suffix(".tex")
        try:
            contents = read_source(target, root, (*stack, path), missing_inputs=missing_inputs)
        except FileNotFoundError as error:
            if missing_inputs is None:
                raise
            contents = source[start:end]
            missing_inputs[contents] = error
        output.extend((source[cursor:start], contents))
        cursor = end
    return "".join((*output, source[cursor:]))


def resolve_conditionals(source, reserved=()):
    r"""Select branches for literal tests and switches declared with \newif."""
    values = {"iftrue": True, "iffalse": False}
    switches, macros = {}, {}
    builtins = INLINE_BUILTINS | set(reserved)

    def resolve(source, depth=0):
        stack, output = [], []
        active = True
        pos = 0

        def append(piece):
            # A removed token may have separated a control word from literal letters.
            if piece and re.match(r"[A-Za-z@]", piece) and output and re.search(r"\\[A-Za-z@]+$", output[-1]):
                output.append(" ")
            if piece:
                output.append(piece)

        while match := COMMAND.search(source, pos):
            if active:
                append(source[pos:match.start()])
            name, pos = match[1], match.end()
            if active and name in MACRO_DEFINITIONS and (definition := macro_definition(source, pos)):
                target, macro, pos = definition
                # Test conditional macro bodies at the call, when the switch values are known.
                if target not in builtins and any(test[1] in values or test[1] in macros
                                                 for test in COMMAND.finditer(macro[2])):
                    macros[target] = macro
                else:
                    macros.pop(target, None)
                append(source[match.start():pos])
                continue
            if active and name in macros and depth < 20:
                arity, defaults, body = macros[name]
                body = resolve(body, depth + 1)
                expansion, end = expand_macro(source, pos, (arity, defaults, body))
                if expansion is not None:
                    replacement = resolve(expansion, depth + 1)
                    pos = end
                    if replacement.strip() == r"\ignorespaces":
                        pos = skip_space(source, pos)
                    else:
                        append(replacement)
                    continue
            if name == "newif" and (declaration := COMMAND.match(source, skip_space(source, pos))) and (
                declaration[1].startswith("if") and len(declaration[1]) > 2
            ):
                if active:
                    condition = declaration[1]
                    values[condition] = False
                    switches[condition[2:] + "true"] = (condition, True)
                    switches[condition[2:] + "false"] = (condition, False)
                pos = declaration.end()
            elif name in switches:
                if active:
                    condition, value = switches[name]
                    values[condition] = value
            elif name in values or name in PRIMITIVE_IFS:
                value = values.get(name)
                stack.append((active, value))
                if value is None:
                    if active:
                        append(match[0])
                    continue
                active = active and value
            elif stack and name in {"else", "fi"}:
                outer, value = stack[-1]
                if name == "fi":
                    stack.pop()
                    active = outer
                else:
                    active = outer and value is not True
                if value is None:
                    if active:
                        append(match[0])
                    continue
            else:
                if active:
                    append(match[0])
                continue
            pos = CONTROL_SPACE.match(source, pos).end()
        if active:
            append(source[pos:])
        return "".join(output)

    return resolve(source)


def load_source(path, reserved=()):
    missing_inputs = {}
    source = resolve_conditionals(read_source(path, missing_inputs=missing_inputs), reserved)
    if missing_inputs:
        for _, _, _, start, end in calls(source, {"input", "include"}):
            if error := missing_inputs.get(source[start:end]):
                raise error
    return source


def first_call(source, *names, default=""):
    match = next(calls(source, set(names)), None)
    return match[2][0] if match else default


def environment(source, name, start):
    pattern = re.compile(r"(?<!\\)\\(begin|end)\s*\{" + re.escape(name) + r"\}")
    depth = 1
    for match in pattern.finditer(source, start):
        depth += 1 if match[1] == "begin" else -1
        if depth == 0:
            return source[start:match.start()], match.end()
    raise ValueError(f"Unclosed LaTeX environment: {name}")


def macro_definition(source, pos):
    pos += source[pos:pos + 1] == "*"
    name, end = group(source, pos)
    if name is None:
        command = COMMAND.match(source, end)
        if not command:
            return None
        name, end = command[0], command.end()
    options, args, end = arguments(source, end, 1, 2)
    if not args or not re.fullmatch(r"\\[A-Za-z@]+", name.strip()):
        return None
    arity = int(options[0]) if options and options[0].isdigit() else 0
    if arity <= 9 and (arity or len(options) < 2):
        return name.strip()[1:], (arity, options[1:], args[0]), end
    return None


def preamble_macros(source):
    macros = {}
    for match in COMMAND.finditer(source):
        if match[1] in MACRO_DEFINITIONS and (definition := macro_definition(source, match.end())):
            name, macro, _ = definition
            macros[name] = macro
    return macros


def configured_macros(value):
    if isinstance(value, list):
        value = dict.fromkeys(value, 1)
    return {name.lstrip("\\"): count for name, count in value.items()}


def plain(value):
    return html.unescape(re.sub(r"<[^>]+>", "", value))


def inline_math(expr):
    escaped = html.escape(expr, quote=True)
    return f'<span class="math-inline" data-latex="{escaped}">${escaped}$</span>'


def slugify(text):
    ascii_text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", "-", ascii_text).strip("-")


def roman(number):
    parts = []
    for value, numeral in ((1000, "M"), (900, "CM"), (500, "D"), (400, "CD"), (100, "C"),
                           (90, "XC"), (50, "L"), (40, "XL"), (10, "X"), (9, "IX"),
                           (5, "V"), (4, "IV"), (1, "I")):
        count, number = divmod(number, value)
        parts.append(numeral * count)
    return "".join(parts)


def bibitems(source):
    for match in re.finditer(r"\\begin\s*\{thebibliography\}\s*\{[^}]*\}", source):
        content, _ = environment(source, "thebibliography", match.end())
        markers = list(calls(content, {"bibitem"}))
        for index, (_, options, (key,), _, end) in enumerate(markers):
            stop = markers[index + 1][3] if index + 1 < len(markers) else len(content)
            yield key, options[0] if options else "", content[end:stop]


def bibtex(source):
    """Read common BibTeX fields, including nested braces and concatenated values."""
    macros = {}
    cursor = 0
    start = re.compile(r"@([a-z]+)\s*([{(])", re.I)
    while match := start.search(source, cursor):
        opener = match[2]
        entry, cursor = group(source, match.end() - 1, opener, "}" if opener == "{" else ")")
        kind = match[1].lower()
        if kind in {"comment", "preamble"}:
            continue
        key, _, fields = entry.partition(",") if kind != "string" else ("", "", entry)
        data = {}
        pos = 0
        while field := re.match(r"\s*,?\s*([a-z][\w-]*)\s*=\s*", fields[pos:], re.I):
            pos += field.end()
            values = []
            while pos < len(fields):
                if fields[pos] == "{":
                    value, pos = group(fields, pos)
                elif fields[pos] == '"':
                    end = re.search(r'(?<!\\)"', fields[pos + 1:])
                    if not end:
                        raise ValueError(f"Unclosed BibTeX field in {key}")
                    value = fields[pos + 1:pos + 1 + end.start()]
                    pos += end.end() + 1
                else:
                    bare = re.match(r"[^,\s#]+", fields[pos:])
                    if not bare:
                        break
                    value = macros.get(bare[0].lower(), bare[0])
                    pos += len(bare[0])
                values.append(value)
                pos = skip_space(fields, pos)
                if fields[pos:pos + 1] != "#":
                    break
                pos = skip_space(fields, pos + 1)
            data[field[1].lower()] = "".join(values)
        if kind == "string":
            macros.update(data)
            continue
        author = re.sub(r"\s+and\s+", ", ", data.get("author", data.get("editor", "")))
        summary = ". ".join(value.rstrip(".") for value in (
            author, data.get("title"), data.get("journal") or data.get("booktitle") or data.get("publisher"),
            data.get("year"),
        ) if value)
        if key.strip():
            yield key.strip(), "", summary + ("." if summary else key.strip())


@dataclass
class Block:
    kind: str
    raw: str
    id: str = ""
    number: str = ""
    anchor: str = ""
    labels: tuple = ()
    options: tuple = ()
    caption: str = ""


FLOAT_CONTENT = re.compile(r"\\includegraphics\b|\\begin\s*\{tabular(?:x|\*)?\}")
MINIPAGE = re.compile(r"\\(begin|end)\s*\{minipage\}")


def float_blocks(kind, raw):
    captions = []
    for match in COMMAND.finditer(raw):
        command = match[1]
        if command not in {"caption", "captionof"}:
            continue
        start = match.end() + (raw[match.end():match.end() + 1] == "*")
        count = 1 if command == "caption" else 2
        _, args, end = arguments(raw, start, count)
        if len(args) == count:
            caption_kind = kind if count == 1 else args[0].strip()
            if caption_kind in FLOAT_ENVS:
                captions.append((match.start(), end, caption_kind, args[-1]))
    if len(captions) <= 1:
        _, _, caption_kind, caption = captions[0] if captions else (0, 0, kind, "")
        yield Block(caption_kind, raw, caption=caption)
        return

    # A minipage can give adjacent captions different positions relative to their content.
    minipages, openings = [], []
    for match in MINIPAGE.finditer(raw):
        if match[1] == "begin":
            openings.append(match.start())
        elif openings:
            minipages.append((openings.pop(), match.end()))
    bounds = [next(((a, b) for a, b in minipages if a <= start < b), (0, len(raw)))
              for start, _, _, _ in captions]
    content = list(FLOAT_CONTENT.finditer(raw))
    labels = list(calls(raw, {"label"}))
    start = bounds[0][0]
    for i, (position, after, caption_kind, caption) in enumerate(captions):
        _, right = bounds[i]
        end = right
        if i + 1 < len(captions):
            following, _, next_kind, _ = captions[i + 1]
            next_left, _ = bounds[i + 1]
            if bounds[i + 1] != bounds[i]:
                end = min(max(next_left, after), right, following)
            else:
                end = following
                assets = [m for m in content if after <= m.start() < following]
                trailing = any(start <= m.start() < position for m in content)
                last_label = max((label_end for _, _, _, label_start, label_end in labels
                                  if after <= label_start < following), default=after)
                for asset in assets:
                    asset_kind = "figure" if asset[0].startswith(r"\includegraphics") else "table"
                    if asset.start() >= last_label and asset_kind == next_kind and (
                        trailing or caption_kind != next_kind
                    ):
                        end = asset.start()
                        break
        yield Block(caption_kind, raw[start:end], caption=caption)
        if i + 1 < len(captions):
            start = max(end, bounds[i + 1][0])


FLOAT_DIRECTIVE = re.compile(r"\\(counterwithin|numberwithin|setcounter|renewcommand)(\*)?(?![A-Za-z@])")


def float_directive(source, match):
    command = match[1]
    target, end = group(source, match.end())
    target = (target or "").strip()
    if command == "renewcommand" and target in {r"\thefigure", r"\thetable"}:
        kind = target[4:]
    elif command != "renewcommand" and target in FLOAT_ENVS:
        kind = target
    else:
        return None, end
    value, end = group(source, end)
    if value is None:
        return None, end
    value = value.strip()
    if command in {"numberwithin", "counterwithin"} and value != "section":
        return None, end
    if command == "setcounter" and not re.fullmatch(r"[+-]?\d+", value):
        return None, end
    return Block("float-directive", value, options=(command, kind, bool(match[2]))), end


EVENTS = re.compile(
    r"\\(section|subsection|subsubsection|paragraph|keywords|appendix|bibliography|printbibliography|begin|"
    r"counterwithin|numberwithin|setcounter|renewcommand)(\*)?(?![A-Za-z@])|"
    r"\\\[|(?<!\\)\$\$"
)


def block_events(source):
    """Yield prose and structural blocks in source order."""
    cursor = search = 0
    while match := EVENTS.search(source, search):
        search = match.end()
        command, starred = match[1], bool(match[2])
        if match[0] in (r"\[", "$$"):
            close = r"\]" if match[0] == r"\[" else "$$"
            end = source.find(close, search)
            if end == -1:
                continue
            block, end = Block("equation", source[search:end], options=(True, "displaymath")), end + len(close)
        elif command == "appendix":
            block, end = Block("appendix", ""), search
        elif command in {"counterwithin", "numberwithin", "setcounter", "renewcommand"}:
            block, end = float_directive(source, match)
            if block is None:
                continue
        elif command in {"bibliography", "printbibliography"}:
            _, args, end = arguments(source, search, int(command == "bibliography"))
            if command == "bibliography" and not args:
                continue
            block = Block("references", "")
        else:
            _, args, start = arguments(source, search, 1)
            if not args:
                continue
            text = args[0]
            if command == "begin":
                kind = text.rstrip("*")
                if kind not in MATH_ENVS | FLOAT_ENVS | WRAP_FLOATS.keys() | {
                    "thebibliography", "abstract", "keywords", "IEEEkeywords", "itemize", "enumerate", "ack", "acknowledgments"
                }:
                    continue
                if kind in WRAP_FLOATS:
                    _, _, start = arguments(source, start, 1, 1)
                    _, _, start = arguments(source, start, 1, 1)
                else:
                    _, _, start = arguments(source, start, 0, 1)
                raw, end = environment(source, text, start)
                if kind in MATH_ENVS:
                    block = Block("equation", raw, options=(text.endswith("*") or kind == "displaymath", kind))
                elif kind == "thebibliography":
                    block = Block("references", "")
                else:
                    block = Block({"IEEEkeywords": "keywords", "enumerate": "itemize"}.get(kind, kind),
                                  raw, options=(kind == "enumerate",))
            else:
                block, end = Block(command, text, options=(starred,)), start
                labels = []
                while re.match(r"\s*\\label\b", source[end:]):
                    label_start = re.match(r"\s*\\label\b", source[end:]).end() + end
                    label, next_end = group(source, label_start)
                    if label is None:
                        break
                    labels.append(label)
                    end = next_end
                block.labels = tuple(labels)
        if match.start() > cursor:
            yield Block("prose", source[cursor:match.start()])
        if block.kind in FLOAT_ENVS | WRAP_FLOATS.keys():
            yield from float_blocks(WRAP_FLOATS.get(block.kind, block.kind), block.raw)
        else:
            yield block
        search = cursor = end
    if cursor < len(source):
        yield Block("prose", source[cursor:])


def read_aux(path, seen=None):
    if not path or not path.is_file():
        return {}
    seen = set() if seen is None else seen
    path = path.resolve()
    if path in seen:
        return {}
    seen.add(path)
    labels = {}
    source = strip_comments(path.read_text(encoding="utf-8", errors="replace"))
    for _, _, (label, raw), _, _ in calls(source, {"newlabel"}, 2):
        if label.endswith("@cref"):
            continue
        number, pos = group(raw, 0)
        page, pos = group(raw, pos)
        _, pos = group(raw, pos)
        anchor, _ = group(raw, pos)
        if number:
            labels[label] = (number, page, (anchor or "").partition(".")[0])
    for _, _, (name,), _, _ in calls(source, {"@input"}):
        labels.update(read_aux(path.parent / name, seen))
    return labels


class Parser:
    def __init__(self, config, tex, source, figures_dir, bib, bbl, aux):
        self.config = config
        self.root = tex.parent
        self.figures_dir = figures_dir
        self.footnotes, self.warnings = [], []
        self.labels = {}
        self.aux = read_aux(aux)
        match = re.search(r"\\begin\s*\{document\}", source)
        self.preamble, body = (source[:match.start()], source[match.end():]) if match else ("", source)
        body = re.split(r"\\end\s*\{document\}", body, maxsplit=1)[0]
        before, marker, after = body.partition(r"\maketitle")
        self.macros = preamble_macros(self.preamble)
        self.table_colors = {"green": "#00ff00"}  # xcolor uses full-intensity green.
        for _, _, (key, model, value), _, _ in calls(self.preamble, {"definecolor"}, 3):
            self.table_colors[key] = table_color(model, value, self.table_colors)
        metadata = {"title", "author", "affiliation", "institute", "address", "email"}
        if marker:
            self.preamble += "\n" + before
            has_front_matter = re.search(r"\\(?:begin\s*\{(?:abstract|IEEEkeywords|keywords)\}|keywords\b)", before)
            if has_front_matter:
                for _, _, _, start, end in reversed(list(calls(before, metadata))):
                    before = before[:start] + before[end:]
                body = before + "\n" + after
            else:
                body = after
        self.body = body
        self.unwrap = UNWRAP | configured_macros(config.get("unwrap_macros", {}))
        self.drop = DROP | configured_macros(config.get("drop_macros", {}))
        self.math_macros = {name.lstrip("\\"): value for name, value in config.get("math_macros", {}).items()}
        self.references, self.citation_labels = {}, {}
        self.figures, self.used_filenames = {}, set()
        graphicspath = first_call(self.preamble, "graphicspath")
        self.graphic_dirs = [self.root]
        pos = 0
        while pos < len(graphicspath):
            value, pos = group(graphicspath, pos)
            if value is None:
                break
            self.graphic_dirs.append(self.root / value.strip())
        refs = {}
        if bbl:
            refs.update((key, (label, text)) for key, label, text in bibitems(load_source(bbl)))
        for key, label, text in bibitems(self.body):
            refs.setdefault(key, (label, text))
        compiled_keys = list(refs)
        for b in bib:
            for key, label, text in bibtex(strip_comments(b.read_text(encoding="utf-8-sig"))):
                refs.setdefault(key, (label, text))
        cited = [key.strip() for _, _, (keys,), _, _ in calls(self.body, CITES) for key in keys.split(",")]
        for key in dict.fromkeys(compiled_keys + cited + list(refs)):
            if not key or key == "*":
                continue
            label, raw = refs.get(key, ("", key))
            self.references[key] = {"num": len(self.references) + 1, "key": key, "text": raw}
            label_parts = re.match(r"(.*?)\s*\(([^()]*)\)", label)
            author, year = label_parts.groups() if label_parts else ("", "")
            self.citation_labels[key] = (label, author, year)
            if key not in refs:
                self.warnings.append(f"Missing bibliography entry: {key}")

    def add_footnote(self, raw):
        num = len(self.footnotes) + 1
        note = {"num": num, "html": ""}
        self.footnotes.append(note)
        note["html"] = self.inline(raw)
        return num

    def math(self, source, depth=0):
        if depth > 12:
            return source
        # KaTeX understands frac; nicefrac is provided by a separate LaTeX package.
        source = re.sub(r"\\nicefrac\b", lambda _: r"\frac", source)
        output, pos = [], 0
        while match := COMMAND.search(source, pos):
            output.append(source[pos:match.start()])
            name = match[1]
            pos = match.end()
            if name in {"boldmath", "unboldmath"}:
                pos = skip_space(source, pos)
                continue
            if name in self.math_macros:
                replacement = self.math_macros[name]
                arity = max((int(m[1]) for m in PARAMETER.finditer(replacement)), default=0)
                macro = (arity, [], replacement)
            elif name in self.macros and name not in CHARS.keys() | STYLES.keys() | UNWRAP.keys() | {"frac"}:
                macro = self.macros[name]
            else:
                output.append(match[0])
                continue
            replacement, end = expand_macro(source, pos, macro)
            if replacement is None:
                output.append(match[0])
                continue
            output.append(self.math(replacement, depth + 1))
            if macro[0] == 0 and re.search(r"\\[A-Za-z]+$", replacement) and re.match(r"\s+[A-Za-z]", source[pos:]):
                output.append("{}")
            pos = end
        output.append(source[pos:])
        return SPACE.sub(" ", "".join(output)).strip()

    def citation(self, name, keys, options, depth):
        links = []
        for key in map(str.strip, keys.split(",")):
            ref = self.references.get(key)
            if not ref:
                continue
            number = ref["num"]
            label, author, year = self.citation_labels[key]
            if name in ("citet", "citealt") and author and year:
                author = plain(self.inline(author, depth + 1))
                display = f"{author} ({year})" if name == "citet" else f"{author} {year}"
            elif name == "citeauthor" and author:
                display = author
            elif name == "citeyear" and year:
                display = year
            else:
                display = label if label.isdecimal() else str(number)
            target = key if re.fullmatch(r"[\w.:-]+", key, re.ASCII) else str(number)
            links.append(f'<a class="cite-link" href="#ref-{target}" data-cite-key="{html.escape(key)}">'
                         f'{html.escape(display)}</a>')
        if not links:
            return html.escape(keys)
        value = ", ".join(links)
        if options:
            value += ", " + self.inline(options[-1], depth + 1)
        if len(options) > 1:
            value = self.inline(options[0], depth + 1) + " " + value
        if name in ("cite", "citep"):
            value = "[" + value + "]"
        return f'<span class="cite-group">{value}</span>'

    def reference(self, command, keys):
        links = []
        for label in map(str.strip, keys.split(",")):
            number, target, kind = self.labels.get(label, ("", "", ""))
            if aux := self.aux.get(label):
                number, page, aux_kind = aux
                kind = kind or aux_kind
                if command == "pageref":
                    number = page or number
            if not number:
                links.append(html.escape(label))
                continue
            display = html.escape(number)
            if command == "eqref":
                display = "(" + display + ")"
            elif command in ("autoref", "cref", "Cref") and kind in REF_KINDS:
                prefix = REF_KINDS[kind]
                display = (prefix.lower() if command == "cref" else prefix) + " " + display
            if target:
                display = f'<a href="#{target}">{display}</a>'
            links.append(display)
        return ", ".join(links)

    def inline(self, source, depth=0):
        if depth > 20:
            return html.escape(source)
        output, pos = [], 0

        def render(raw):
            return self.inline(raw, depth + 1)

        while pos < len(source):
            char = source[pos]
            if char == "{":
                value, pos = group(source, pos, tolerant=True)
                output.append(render(value))
                continue
            if char == "}":
                pos += 1
                continue
            if char == "$" or source.startswith(r"\(", pos):
                opening = 1 if char == "$" else 2
                close = r"(?<!\\)\$" if char == "$" else r"\\\)"
                match = re.search(close, source[pos + opening:])
                if match:
                    start = pos + opening
                    output.append(inline_math(self.math(source[start:start + match.start()])))
                    pos = start + match.end()
                    continue
            command = COMMAND.match(source, pos)
            if not command:
                stop = pos + 1
                while stop < len(source) and source[stop] not in ("\\", "$", "{", "}"):
                    stop += 1
                text = source[pos:stop].replace("~", "\u00a0").replace("\x60\x60", "“").replace("''", "”")
                text = text.replace("---", "—").replace("--", "–")
                output.append(html.escape(text))
                pos = stop
                continue
            name = command[1]
            pos = command.end()
            if len(name) > 1 and source[pos:pos + 1] == "*":
                pos += 1
            if name in REGISTER_NAMES and (assignment := REGISTER.match(source, pos)):
                pos = skip_space(source, assignment.end())
                continue
            if name == "ignorespaces":
                pos = skip_space(source, pos)
                continue
            if name in ACCENTS:
                value, end = group(source, pos, tolerant=True)
                if value is None and end < len(source) and source[end].isalpha():
                    value, end = source[end], end + 1
                if value:
                    letters = plain(render(value)).replace("ı", "i").replace("ȷ", "j")
                    output.append(html.escape(unicodedata.normalize("NFC", letters + ACCENTS[name])))
                    pos = end
                    continue
            if name in CHARS:
                output.append(html.escape(CHARS[name]))
                if name.isalpha():
                    pos = skip_space(source, pos)
                continue
            if name == "verb":
                end = source.find(source[pos], pos + 1) if pos < len(source) else -1
                if end != -1:
                    output.append(html.escape(source[pos + 1:end]))
                    pos = end + 1
                continue
            if name in INLINE_BUILTINS or name in self.drop or name in self.unwrap:
                count = self.drop.get(name, self.unwrap.get(name, 2 if name in {"frac", "nicefrac"} else 1))
                options, args, pos = arguments(source, pos, count, tolerant=True)
                if name in self.drop or name in {"begin", "end"} or len(args) != count:
                    continue
                if name in STYLES:
                    tag = STYLES[name]
                    output.append(f"<{tag}>{render(args[0])}</{tag}>")
                elif name in {"phantom", "hphantom"}:
                    value = args[0]
                    content = (" " if value[:1].isspace() else "") + render(value)
                    if value.strip() and value[-1:].isspace():
                        content += " "
                    output.append(phantom_html(content))
                elif name in {"makecell", "shortstack"}:
                    output.append("<br/> ".join(render(line) for line in top_split(args[0], r"\\")))
                elif name in CITES:
                    output.append(self.citation(name, args[0], options, depth))
                elif name in REFS:
                    output.append(self.reference(name, args[0]))
                elif name in {"footnote", "footnotetext", "thanks"}:
                    num = self.add_footnote(args[0])
                    output.append(f'<sup class="fn-ref" data-fn="{num}" title="Footnote {num}">'
                                  f'<a href="#fn-{num}">{num}</a></sup>')
                elif name in {"nicefrac", "frac"}:
                    numerator, denominator = (self.math(arg) for arg in args)
                    output.append(inline_math(rf"\frac{{{numerator}}}{{{denominator}}}"))
                else:
                    output.append(render(args[-1]) if args else "")
                continue
            if name in self.macros:
                macro = self.macros[name]
                replacement, end = expand_macro(source, pos, macro, tolerant=True)
                if replacement is not None:
                    if replacement.strip() == r"\ignorespaces":
                        pos = skip_space(source, end)
                    else:
                        cooked = render(replacement)
                        if cooked and replacement[:1].isspace():
                            cooked = " " + cooked
                        if cooked and replacement[-1:].isspace():
                            cooked += " "
                        output.append(cooked)
                        pos = end if macro[0] else skip_space(source, end)
                continue
            # An unfamiliar formatting macro's braced arguments remain as prose.
        return SPACE.sub(" ", "".join(output)).strip()

    def metadata(self):
        title = plain(self.inline(first_call(self.preamble, "title", default=self.config.get("title", ""))))
        names, affiliations = [], []
        for _, _, (raw,), _, _ in calls(self.preamble, {"author"}):
            thanks = list(calls(raw, {"thanks"}))
            for _, _, (note,), _, _ in thanks:
                self.add_footnote(note)
            for _, _, _, start, end in reversed(thanks):
                raw = raw[:start] + raw[end:]
            named = [args[0] for _, _, args, _, _ in calls(raw, {"IEEEauthorblockN"})]
            addressed = [args[0] for _, _, args, _, _ in calls(raw, {"IEEEauthorblockA"})]
            if named:
                names.extend(plain(self.inline(name)) for name in named)
                affiliations.extend(plain(self.inline(address)) for address in addressed)
                continue
            for author in re.split(r"\\(?:AND|And|and)\b", raw):
                lines = [plain(self.inline(line)).strip() for line in top_split(author, r"\\")]
                lines = [line for line in lines if line and "@" not in line]
                if lines:
                    names.append(lines[0])
                    affiliations.extend(lines[1:])
        affiliations.extend(plain(self.inline(value)) for _, _, (value,), _, _ in
                            calls(self.preamble, {"affiliation", "institute", "address"}))
        return {
            "title": self.config.get("title", title),
            "authors": self.config.get("authors", ", ".join(dict.fromkeys(filter(None, names)))),
            "affiliation": self.config.get("affiliation", "; ".join(dict.fromkeys(filter(None, affiliations)))),
        }

    def number(self, blocks):
        numbering = self.config.get("numbering", "auto").lower()
        if numbering not in {"auto", "arabic", "roman", "ieee"}:
            raise ValueError(f"Unknown numbering style: {numbering}")
        ieee = numbering == "ieee" or (numbering == "auto" and
                                      "ieee" in first_call(self.preamble, "documentclass").lower())
        use_roman = ieee or numbering == "roman"
        if numbering == "auto" and re.search(r"\\(?:Roman|roman)\s*\{section\}", self.preamble):
            use_roman = True
        counters = [0, 0, 0]
        floats, ids, used_ids = Counter(), Counter(), set()
        within_section, float_formats = set(), {}
        appendix = False
        root = ""
        preamble_directives = [block for match in FLOAT_DIRECTIVE.finditer(self.preamble)
                               if (block := float_directive(self.preamble, match)[0]) is not None]
        for block in (*preamble_directives, *blocks):
            kind = block.kind
            if kind == "float-directive":
                command, target, starred = block.options
                if command in {"counterwithin", "numberwithin"}:
                    within_section.add(target)
                    if not starred:
                        float_formats[target] = rf"\thesection.\arabic{{{target}}}"
                elif command == "setcounter":
                    floats[target] = int(block.raw)
                else:
                    float_formats[target] = block.raw
                continue
            if kind == "appendix":
                appendix = True
                root = ""
                counters[:] = [0, 0, 0]
                continue
            if kind in HEADING:
                level = HEADING[kind]
                if not block.options[0]:
                    if level == 0:
                        for target in within_section:
                            floats[target] = 0
                    counters[level] += 1
                    counters[level + 1:] = [0] * (2 - level)
                    root = chr(64 + counters[0]) if appendix and 0 < counters[0] < 27 else (
                        roman(counters[0]) if use_roman and counters[0] else str(counters[0]))
                    if ieee and level:
                        block.number = chr(64 + counters[1]) if level == 1 and 0 < counters[1] < 27 else str(counters[level])
                    else:
                        block.number = ".".join([root] + list(map(str, counters[1:level + 1])))
                base = {"section": "sec", "subsection": "subsec", "subsubsection": "subsubsec"}[kind]
                block.id = f"{base}-{block.number or slugify(block.raw) or 'untitled'}"
            elif kind in FLOAT_ENVS:
                floats[kind] += 1
                value = floats[kind]
                block.number = roman(value) if ieee and kind == "table" else str(value)
                if template := float_formats.get(kind):
                    formats = {"arabic": str, "Roman": roman, "roman": lambda n: roman(n).lower(),
                               "Alph": lambda n: chr(64 + n), "alph": lambda n: chr(96 + n)}
                    number = re.sub(r"\\thesection\b\s*", lambda _: root, template)
                    number = re.sub(r"\\(arabic|Roman|roman|Alph|alph)\s*\{" + kind + r"\}",
                                    lambda m: formats[m[1]](value), number)
                    if re.fullmatch(r"[A-Za-z0-9]+(?:[.\-][A-Za-z0-9]+)*", number.strip()):
                        block.number = number.strip()
                block.id = f"{kind}-{block.number}"
            elif kind == "equation":
                starred, env = block.options
                rows = top_split(block.raw, r"\\") if env in {"align", "gather", "eqnarray"} else [block.raw]
                numbers = []
                for row in filter(str.strip, rows):
                    tag = first_call(row, "tag")
                    if not starred and not re.search(r"\\(?:notag|nonumber)\b", row) and not tag:
                        floats[kind] += 1
                        tag = str(floats[kind])
                    if tag:
                        numbers.append(tag)
                    for _, _, (label,), _, _ in calls(row, {"label"}):
                        self.labels[label] = (tag, "", kind)
                block.number = numbers[0] if numbers else ""
                block.options = (*block.options, numbers)
                safe_number = re.sub(r"[^\w.:-]", "-", block.number, flags=re.ASCII)
                block.id = "eq-" + (safe_number or "star")
            else:
                block.id = {"itemize": "list", "paragraph": "p", "prose": "p"}.get(kind, kind)
            base = block.id
            ids[base] += 1
            if ids[base] > 1:
                block.id = f"{base}-{ids[base]}"
            while block.id in used_ids:
                ids[base] += 1
                block.id = f"{base}-{ids[base]}"
            used_ids.add(block.id)
            label_values = block.labels
            if kind in FLOAT_ENVS | {"equation"}:
                label_values = tuple(args[0] for _, _, args, _, _ in calls(block.raw, {"label"}))
            block.anchor = block.id
            for label in label_values:
                previous = self.labels.get(label, (block.number, "", kind))
                self.labels[label] = (previous[0], block.anchor, kind)
            if label_values and label_values[0] in self.aux and kind in HEADING.keys() | FLOAT_ENVS | {"equation"}:
                candidate = self.aux[label_values[0]][0]
                if re.fullmatch(r"[\w .-]+", candidate, re.ASCII):
                    block.number = candidate
                    if kind == "equation":
                        block.options[2][:1] = [candidate]

    def figure_asset(self, name, options):
        name = name.strip()
        alternate = self.config.get("figure_map", {}).get(name)
        target = Path(os.path.expandvars(alternate or name))
        candidates = [base / target for base in self.graphic_dirs]
        path = next((candidate for base in candidates
                     for candidate in [base, *(Path(str(base) + ext) for ext in GRAPHIC_EXTENSIONS
                                               if base.suffix.lower() not in GRAPHIC_EXTENSIONS)]
                     if candidate.is_file()), None)
        if path is None:
            self.warnings.append(f"Missing figure: {name}")
            return None
        path = path.resolve()
        trim = re.search(r"\btrim\s*=\s*(?:\{([^}]+)\}|([^,]+))", options)
        clip = (trim[1] or trim[2]).strip() if trim and re.search(r"(?:^|,)\s*clip(?:\s*=\s*true)?\s*(?:,|$)", options) else ""
        cache_key = (path, clip)
        if cache_key in self.figures:
            return self.figures[cache_key]
        ext = path.suffix.lower()
        stem = re.sub(r"[^\w.-]", "-", path.stem, flags=re.ASCII).strip(".") or "figure"
        output_ext = ".png" if ext == ".pdf" else ext
        if ext not in GRAPHIC_EXTENSIONS:
            self.warnings.append(f"Unsupported figure format: {name}")
            return None
        filename = stem + output_ext
        if filename in self.used_filenames:
            code = hashlib.sha256((str(path) + clip).encode()).hexdigest()[:10]
            filename = f"{stem}-{code}{output_ext}"
        self.used_filenames.add(filename)
        self.figures_dir.mkdir(parents=True, exist_ok=True)
        destination = self.figures_dir / filename
        if ext == ".pdf":
            try:
                import pymupdf
            except ImportError as error:
                raise ValueError("Install PyMuPDF to render PDF figures") from error
            with pymupdf.open(path) as doc:
                page = doc[0]
                box = pymupdf.Rect(page.rect)
                if clip:
                    try:
                        left, bottom, right, top = map(length_in_points, clip.split())
                        box = pymupdf.Rect(box.x0 + left, box.y0 + top, box.x1 - right, box.y1 - bottom) & page.rect
                        if box.is_empty:
                            raise ValueError
                    except ValueError:
                        self.warnings.append(f"Invalid PDF trim for {name}; rendered the full page")
                        box = page.rect
                # Cap the raster size for artwork exported on oversized PDF pages.
                scale = min(200 / 72, 4096 / max(box.width, box.height))
                pixmap = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), clip=box, alpha=False)
                pixmap.save(destination)
                dimensions = pixmap.width, pixmap.height
        else:
            if path != destination.resolve():
                shutil.copyfile(path, destination)
            dimensions = image_size(path)
        asset = {"src": f"figures/{filename}"}
        if dimensions:
            asset.update(zip(("width", "height"), dimensions))
        self.figures[cache_key] = asset
        return asset

    def table(self, raw):
        match = re.search(r"\\begin\s*\{(tabularx|tabular\*?)\}", raw)
        if not match:
            return ""
        name = match[1]
        count = 1 if name == "tabular" else 2
        specs, start = [], match.end()
        for _ in range(count):
            _, args, start = arguments(raw, start, 1)
            specs.extend(args)
        if len(specs) != count:
            return ""
        columns = table_columns(specs[-1])
        inner, _ = environment(raw, name, start)
        rows, occupied = [], {}
        header_rows = None
        pending = set()
        for source in top_split(inner, r"\\"):
            source = source.strip()
            while match := TABLE_RULE.match(source):
                rule, pos = match[1], match.end()
                _, pos = group(source, pos, "[", "]")
                if rule in {"cmidrule", "cline"}:
                    _, pos = group(source, pos, "(", ")")
                    span, pos = group(source, pos)
                    if rows and (interval := re.fullmatch(r"\s*([0-9]+)\s*-\s*([0-9]+)\s*", span or "")):
                        first, last = map(int, interval.groups())
                        for cell in rows[-1].cells:
                            if first <= cell.start + 1 and cell.start + cell.colspan <= last:
                                cell.partial_rule = True
                elif rule == "noalign":
                    material, pos = group(source, pos)
                    if material and re.search(r"\\h?rule\b", material) and rows:
                        repeated = re.search(r"\\[cx]?leaders\s*\\hbox\b", material)
                        pending.add("dashed-divider" if repeated else "group-divider")
                elif rule in {"specialrule", "rule", "vspace"}:
                    _, _, pos = arguments(source, pos, {"specialrule": 3, "rule": 2, "vspace": 1}[rule])
                if rows and rule in {"midrule", "hline", "specialrule"}:
                    pending.add("group-divider")
                elif rows and rule == "hdashline":
                    pending.add("dashed-divider")
                elif rows and rule == "addlinespace":
                    pending.add("spaced-row")
                source = source[pos:].lstrip()
            if not source:
                continue
            if "group-divider" in pending and header_rows is None:
                header_rows = len(rows)
                pending.remove("group-divider")
            cells, column = [], 0
            row_fill = ""
            for value in top_split(source, "&"):
                value, width, height, align, fills = table_cell_source(value, self.macros, self.table_colors)
                row_fill = fills.get("rowcolor", row_fill)
                if not value and occupied.get(column, 0) > len(rows):
                    column += width
                    continue
                while any(occupied.get(i, 0) > len(rows) for i in range(column, column + width)):
                    column += 1
                align = align or (columns[column] if column < len(columns) else "text")
                cells.append(TableCell(column, width, height, align, self.inline(value),
                                       column == 0 and bool(re.match(r"\\hspace\b", value)),
                                       background=fills.get("cellcolor", "")))
                if height > 1:
                    occupied.update({i: len(rows) + height for i in range(column, column + width)})
                column += width
            rows.append(TableRow(cells, row_fill, pending))
            pending = set()

        if header_rows is None:
            header_rows = int(len(rows) > 1)
        parts = ['<table class="academic-table">']
        head = merge_header_lines(rows[:header_rows])
        if rows and not head:
            parts.append(table_colgroups(rows[0].cells))
        parts.extend((render_table_head(head), "<tbody>"))
        span_end = 0
        for i, row in enumerate(rows[header_rows:]):
            if i and i >= span_end and row.classes & {"group-divider", "dashed-divider"}:
                parts.append("</tbody><tbody>")
            parts.append(row.open_tag())
            for cell in row.cells:
                span_end = max(span_end, i + cell.rowspan)
                scope = None
                if cell.start == 0 and cell.html:
                    scope = "rowgroup" if cell.rowspan > 1 else "row"
                parts.append(cell.render(scope))
            parts.append("</tr>")
        parts.append("</tbody></table>")
        return "".join(parts)

    def parse(self):
        events = list(block_events(self.body))
        self.number(events)
        metadata = self.metadata()
        output, section, subsection, pending = [], "", "", ""
        paragraph_number = Counter()
        references_block = {"id": "references", "type": "references", "anchor": "references",
                            "section": "", "subsection": ""}
        has_references_block = False

        def append_prose(cooked):
            prefix = subsection or section or "front"
            paragraph_number[prefix] += 1
            output.append({"type": "paragraph", "id": f"p-{prefix}-{paragraph_number[prefix]}",
                           "section": section, "subsection": subsection, "html": cooked})

        def prose(source):
            nonlocal pending
            for part in split_paragraphs(source):
                cooked = self.inline(part)
                if not plain(cooked).strip():
                    continue
                append_prose((pending + " " + cooked).strip())
                pending = ""

        for block in events:
            kind, raw = block.kind, block.raw
            if kind == "prose":
                raw = re.sub(r"\\(?:bibliographystyle|addbibresource|markboth|thispagestyle)"
                             r"(?:\s*\{[^{}]*\}){1,2}|\\(?:begingroup|endgroup)\b", "", raw)
                prose(raw)
                continue
            if pending:
                append_prose(pending)
                pending = ""
            if kind == "references":
                if not has_references_block:
                    output.append(references_block)
                    has_references_block = True
                continue
            if kind in {"appendix", "float-directive"}:
                continue
            if kind == "paragraph":
                pending = "<strong>" + self.inline(raw) + "</strong>"
                continue
            if kind in HEADING:
                title = self.inline(raw)
                if kind == "section":
                    section, subsection = block.id, ""
                else:
                    subsection = block.id
                fields = {"number": block.number, "title": title, "plain_title": plain(title), "anchor": block.anchor}
            elif kind in {"abstract", "keywords", "ack", "acknowledgments"}:
                if kind in {"ack", "acknowledgments"}:
                    pending = "<strong>Acknowledgments</strong>"
                    prose(raw)
                    continue
                fields = {"html": self.inline(raw)}
            elif kind == "equation":
                cooked = re.sub(r"\\(?:label|tag)\*?\s*\{[^{}]*\}|\\(?:notag|nonumber)\b", "", raw)
                latex = self.math(cooked)
                env = block.options[1]
                if env in {"align", "gather", "eqnarray", "multline"}:
                    if latex.endswith(r"\\"):
                        latex = latex[:-2].rstrip()
                    layout = "gathered" if env == "gather" else "aligned"
                    latex = r"\begin{" + layout + "}" + latex + r"\end{" + layout + "}"
                fields = {"number": block.number, "latex": latex, "anchor": block.anchor}
                if len(block.options[2]) > 1:
                    fields["numbers"] = block.options[2]
            elif kind == "itemize":
                markers = list(calls(raw, {"item"}, 0))
                items = [self.inline(raw[end:markers[i + 1][3] if i + 1 < len(markers) else len(raw)])
                         for i, (_, _, _, _, end) in enumerate(markers)]
                fields = {"items": items, "ordered": block.options[0]}
            elif kind in FLOAT_ENVS:
                fields = {"number": block.number, "anchor": block.anchor,
                          "caption": self.inline(block.caption)}
                if kind == "figure":
                    images = [asset for _, options, (name,), _, _ in calls(raw, {"includegraphics"})
                              if (asset := self.figure_asset(name, options[0] if options else ""))]
                    if not images:
                        continue
                    fields.update(images[0])
                    if len(images) > 1:
                        fields["images"] = images
                else:
                    fields["html"] = self.table(raw)
                    note = re.search(r"\\begin\s*\{tablenotes\}(.*?)\\end\s*\{tablenotes\}", raw, re.S)
                    if note:
                        fields["note"] = self.inline(re.sub(r"\\item\b", " ", note[1]))
            output.append({"id": block.id, "type": kind, "section": section, "subsection": subsection, **fields})
        if pending:
            append_prose(pending)
        if self.references and not has_references_block:
            output.append(references_block)
        for reference in self.references.values():
            reference["text"] = plain(self.inline(reference["text"]))
        return {
            **metadata, "slug": self.config.get("slug") or slugify(metadata["title"]) or "paper",
            "defaultLang": self.config.get("defaultLang", self.config.get("default_lang", "en")),
            "blocks": output, "footnotes": self.footnotes, "references": list(self.references.values()),
        }


def length_in_points(value):
    match = re.fullmatch(r"(-?[\d.]+)(bp|pt|cm|mm|in)?", value)
    if not match:
        raise ValueError(value)
    return float(match[1]) * {None: 1, "bp": 1, "pt": 72 / 72.27, "cm": 72 / 2.54,
                              "mm": 72 / 25.4, "in": 72}[match[2]]


def image_size(path):
    with path.open("rb") as file:
        header = file.read(32)
        if header.startswith(b"\x89PNG\r\n\x1a\n") and len(header) >= 24:
            return struct.unpack(">II", header[16:24])
        if header[:2] == b"\xff\xd8":
            file.seek(2)
            while marker := file.read(2):
                if len(marker) != 2 or marker[0] != 255 or marker[1] in (217, 218):
                    break
                if marker[1] == 255:
                    file.seek(-1, 1)
                    continue
                size = int.from_bytes(file.read(2), "big")
                if size < 2:
                    break
                if marker[1] in {192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207}:
                    fields = file.read(5)
                    if len(fields) == 5:
                        height, width = struct.unpack(">HH", fields[1:])
                        return width, height
                    break
                file.seek(size - 2, 1)
        if header[:4] == b"RIFF" and header[8:12] == b"WEBP":
            if header[12:16] == b"VP8X" and len(header) >= 30:
                return tuple(int.from_bytes(header[pos:pos + 3], "little") + 1 for pos in (24, 27))
            if header[12:16] == b"VP8L" and header[20:21] == b"\x2f" and len(header) >= 25:
                bits = int.from_bytes(header[21:25], "little")
                return (bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1
            if header[12:16] == b"VP8 " and header[23:26] == b"\x9d\x01\x2a" and len(header) >= 30:
                return tuple(number & 0x3fff for number in struct.unpack("<HH", header[26:30]))
    if path.suffix.lower() == ".svg":
        source = path.read_text(encoding="utf-8-sig")
        tag = re.search(r"<svg\b[^>]*>", source, re.S)
        if tag:
            dimensions = [re.search(rf'\b{key}=["\']([\d.]+)(?:px)?["\']', tag[0]) for key in ("width", "height")]
            if all(dimensions):
                return tuple(max(1, round(float(m[1]))) for m in dimensions)
            box = re.search(r'\bviewBox=["\']([^"\']+)["\']', tag[0])
            if box:
                values = re.split(r"[\s,]+", box[1].strip())
                if len(values) == 4:
                    return tuple(max(1, round(float(v))) for v in values[2:])
    return None


def config_path(value, base):
    return (base / os.path.expandvars(os.path.expanduser(str(value)))).resolve() if value else None


def load_config(path=None, **overrides):
    path = Path(path or "paper.config.json").resolve()
    if path.is_file():
        config = json.loads(path.read_text(encoding="utf-8"))
    elif path.name == "paper.config.json":
        config = {}
    else:
        raise FileNotFoundError(path)
    for key, variable in {
        "tex": "FINELEAF_TEX", "bbl": "FINELEAF_BBL", "aux": "FINELEAF_AUX", "pdf": "FINELEAF_PDF",
        "out": "FINELEAF_PAPER_OUT", "figures_dir": "FINELEAF_FIGURES_DIR", "pdf_map": "FINELEAF_PDF_MAP",
    }.items():
        if value := os.environ.get(variable):
            config[key] = value
    config.update({key: value for key, value in overrides.items() if value is not None})
    for key in ("tex", "bbl", "aux", "pdf", "out", "figures_dir", "pdf_map"):
        config[key] = config_path(config.get(key), path.parent)
    bib = config.get("bib")
    config["bib"] = [config_path(item, path.parent) for item in (bib if isinstance(bib, list) else [bib]) if item]
    config["out"] = config["out"] or path.parent / "public/paper_data.json"
    config["figures_dir"] = config["figures_dir"] or config["out"].parent / "figures"
    config["pdf_map"] = config["pdf_map"] or config["out"].with_name("pdf_map.json")
    figure_map = config.get("figure_map", {})
    base = path.parent
    if isinstance(figure_map, (str, Path)):
        figure_map_path = config_path(figure_map, base)
        figure_map = json.loads(figure_map_path.read_text(encoding="utf-8"))
        base = figure_map_path.parent
    config["figure_map"] = {key: str(config_path(value, base)) for key, value in figure_map.items()}
    return config


@contextmanager
def atomic_text(path, private=False):
    import tempfile

    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = None
    try:
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=path.parent, delete=False) as file:
            temp = Path(file.name)
            yield file
        if not private:
            temp.chmod(0o644)
        temp.replace(path)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def write_json(path, data, private=False):
    with atomic_text(path, private) as file:
        json.dump(data, file, ensure_ascii=False, indent=2)
        file.write("\n")


def build(config):
    tex = config.get("tex")
    if not tex:
        raise ValueError("Set tex in paper.config.json or supply --tex")
    reserved = configured_macros(config.get("unwrap_macros", {})) | configured_macros(config.get("drop_macros", {}))
    source = load_source(tex, reserved)
    bbl = config["bbl"] or (tex.with_suffix(".bbl") if tex.with_suffix(".bbl").is_file() else None)
    aux = config["aux"] or (tex.with_suffix(".aux") if tex.with_suffix(".aux").is_file() else None)
    bib = config["bib"]
    if not bib:
        names = [name.strip() for _, _, (names,), _, _ in calls(source, {"bibliography", "addbibresource"})
                 for name in names.split(",") if name.strip()]
        bib = [path for name in names if
               (path := tex.parent / (name if name.endswith(".bib") else name + ".bib")).is_file()]
    parser = Parser(config, tex, source, config["figures_dir"], bib, bbl, aux)
    paper = parser.parse()
    write_json(config["out"], paper)
    return paper, parser.warnings


def add_build_flags(parser, config_default=None):
    parser.add_argument("--config", type=Path, default=config_default)
    for name in ("tex", "bbl", "aux", "out", "figures-dir", "figure-map"):
        parser.add_argument("--" + name, type=lambda value: Path(value).expanduser().resolve())
    parser.add_argument("--bib", action="append", type=lambda value: Path(value).expanduser().resolve())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_build_flags(parser)
    options = vars(parser.parse_args())
    config = load_config(options.pop("config"), **options)
    paper, warnings = build(config)
    for warning in warnings:
        print(warning, file=sys.stderr)
    print(f"{len(paper['blocks'])} blocks, {len(paper['footnotes'])} footnotes, "
          f"{len(paper['references'])} references written to {config['out']}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as error:
        sys.exit(str(error))
