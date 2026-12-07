// All offsets are UTF-16 indices in normalized source text. A formula contributes
// its source TeX once, independent of the layout and accessibility trees in KaTeX.
export function projection(raw) {
  let text = '';
  const starts = [], ends = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (/[\u200b\ufeff]/.test(ch)) continue;
    if (/\s/.test(ch)) {
      if (!text) continue;
      if (text.endsWith(' ')) { ends[ends.length - 1] = i + 1; continue; }
      text += ' ';
    } else {
      text += ch;
    }
    starts.push(i);
    ends.push(i + 1);
  }
  if (text.endsWith(' ')) { text = text.slice(0, -1); starts.pop(); ends.pop(); }
  return { text, starts, ends };
}

export function describe(text, start, end) {
  const exact = text.slice(start, end);
  const plain = projection(exact.replace(/\$[^$]*\$/g, '')).text || exact;
  return { anchorExact: exact, anchorStart: plain.slice(0, 80), anchorEnd: plain.slice(-60),
    prefix: text.slice(Math.max(0, start - 48), start), suffix: text.slice(end, end + 48),
    anchorOffset: start, quote: exact };
}

function candidates(text, comment) {
  const found = [];
  if (comment.anchorExact) {
    const exact = comment.anchorExact;
    for (let at = text.indexOf(exact); at !== -1; at = text.indexOf(exact, at + 1)) {
      found.push([at, at + exact.length]);
    }
    return found;
  }
  // Older reviews use two snippets and often put an explanatory paraphrase in quote.
  // Match both endpoints on prose, mapping the range back across the math gaps.
  const stripped = text.replace(/\$[^$]*\$/g, m => '\u200b'.repeat(m.length));
  const p = projection(stripped);
  const clean = s => projection((s || '').replace(/\$[^$]*\$/g, '')).text;
  const first = clean(comment.anchorStart || comment.quote), last = clean(comment.anchorEnd);
  if (!first) return [];
  for (let at = p.text.indexOf(first); at !== -1; at = p.text.indexOf(first, at + 1)) {
    let end = at + first.length;
    if (last && !first.endsWith(last)) {
      const stop = p.text.indexOf(last, at);
      if (stop < 0 || stop + last.length < end) continue;
      end = stop + last.length;
    }
    found.push([p.starts[at], p.ends[end - 1]]);
  }
  return found;
}

export function locate(blocks, comment, sameDocument = false) {
  let best = null, bestScore = -1, tied = false;
  // Keep paper updates within the same kind of source when prose is repeated in a note.
  const footnote = /^fn-\d+$/.test(comment.blockId);
  for (const { id, text } of blocks) {
    if (/^fn-\d+$/.test(id) !== footnote) continue;
    if (sameDocument && id !== comment.blockId) continue;
    for (const [start, end] of candidates(text, comment)) {
      let score = 0;
      const prefix = comment.prefix || '', suffix = comment.suffix || '';
      for (let i = 1; i <= prefix.length && text[start-i] === prefix[prefix.length-i]; i++) score++;
      for (let i = 0; i < suffix.length && text[end+i] === suffix[i]; i++) score++;
      if (sameDocument && comment.anchorOffset === start) score += 100;
      if (score > bestScore) { bestScore = score; best = { id, text, start, end }; tied = false; }
      else if (score === bestScore) tied = true;
    }
  }
  return tied ? null : best;
}

export function domProjection(block) {
  const parts = [];
  let raw = '';
  function visit(node) {
    let value;
    if (node.nodeType === 3) value = node.data;
    else if (node.dataset?.sourceText !== undefined) value = node.dataset.sourceText;
    else if (node.matches?.('.math-inline, .paper-eq-body')) value = '$' + node.dataset.latex + '$';
    else { node.childNodes.forEach(visit); return; }
    parts.push({ node, from: raw.length, to: raw.length + value.length });
    raw += value;
  }
  visit(block);
  return { ...projection(raw), parts };
}

export function selectionAnchor(block, range) {
  const p = domProjection(block);
  let lo, hi;
  for (const {node, from, to} of p.parts) {
    if (!range.intersectsNode(node)) continue;
    const left = node.nodeType === 3 && node === range.startContainer ? from + range.startOffset : from;
    const right = node.nodeType === 3 && node === range.endContainer ? from + range.endOffset : to;
    if (right <= left) continue;
    lo ??= left;
    hi = right;
  }
  if (lo === undefined) return null;
  let start = p.ends.findIndex(n => n > lo), end = p.starts.findLastIndex(n => n < hi) + 1;
  while (p.text[start] === ' ') start++;
  while (end > 0 && p.text[end-1] === ' ') end--;
  return start >= 0 && end > start ? describe(p.text, start, end) : null;
}

export function domRange(p, start, end) {
  const lo = p.starts[start], hi = p.ends[end - 1];
  const a = p.parts.find(part => part.to > lo), b = p.parts.find(part => part.to >= hi);
  if (!a || !b) return null;
  const range = document.createRange();
  if (a.node.nodeType === 3) range.setStart(a.node, lo - a.from);
  else range.setStartBefore(a.node);
  if (b.node.nodeType === 3) range.setEnd(b.node, hi - b.from);
  else range.setEndAfter(b.node);
  return range;
}
