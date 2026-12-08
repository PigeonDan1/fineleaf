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

function candidates(text, comment, spansBlocks) {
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
    if (last && spansBlocks) {
      // An earlier occurrence of the end snippet can fall inside the first block.
      for (let stop = p.text.indexOf(last, Math.max(at, end - last.length)); stop !== -1;
        stop = p.text.indexOf(last, stop + 1)) {
        const endOffset = p.ends[stop + last.length - 1];
        if (!spansBlocks(p.starts[at], endOffset)) continue;
        found.push([p.starts[at], endOffset]);
        break;
      }
      continue;
    }
    if (last && !first.endsWith(last)) {
      const stop = p.text.indexOf(last, at);
      if (stop < 0 || stop + last.length < end) continue;
      end = stop + last.length;
    }
    found.push([p.starts[at], p.ends[end - 1]]);
  }
  return found;
}

function scoreCandidate(text, start, end, comment, sameDocument) {
  let score = 0;
  const prefix = comment.prefix || '', suffix = comment.suffix || '';
  for (let i = 1; i <= prefix.length && text[start-i] === prefix[prefix.length-i]; i++) score++;
  for (let i = 0; i < suffix.length && text[end+i] === suffix[i]; i++) score++;
  if (sameDocument && comment.anchorOffset === start) score += 100;
  return score;
}

const isFootnote = id => /^fn-\d+$/.test(id);
const isBodyId = id => !isFootnote(id) && id !== 'references';

export function locate(blocks, comment, sameDocument = false) {
  if (comment.endBlockId && comment.endBlockId !== comment.blockId) {
    return locateSpan(blocks, comment, sameDocument);
  }
  let best = null, bestScore = -1, tied = false;
  // Keep paper updates within the same kind of source when prose is repeated in a note.
  const footnote = isFootnote(comment.blockId);
  for (const { id, text } of blocks) {
    if (isFootnote(id) !== footnote) continue;
    if (sameDocument && id !== comment.blockId) continue;
    for (const [start, end] of candidates(text, comment)) {
      const score = scoreCandidate(text, start, end, comment, sameDocument);
      if (score > bestScore) { bestScore = score; best = { id, text, start, end }; tied = false; }
      else if (score === bestScore) tied = true;
    }
  }
  return tied ? null : best;
}

function* spanCandidates(blocks, comment, fixedEndpoints) {
  const offsets = [];
  let offset = 0;
  for (const block of blocks) {
    offsets.push(offset);
    offset += block.text.length + 1;
  }
  const text = blocks.map(block => block.text).join('\n');
  const spansBlocks = (start, end) => fixedEndpoints
    ? start < blocks[0].text.length && end > offsets.at(-1)
    : end > offsets[offsets.findLastIndex(offset => offset <= start) + 1];
  for (const [start, end] of candidates(text, comment, spansBlocks)) {
    const first = offsets.findLastIndex(offset => offset <= start);
    const last = offsets.findLastIndex(offset => offset < end);
    if (first >= last || start >= offsets[first] + blocks[first].text.length) continue;
    if (fixedEndpoints && (first !== 0 || last !== blocks.length - 1)) continue;
    const window = blocks.slice(first, last + 1);
    const startInFirst = start - offsets[first], endInLast = end - offsets[last];
    const segments = window.map(({ id, text }, index) => ({ id, text,
      start: index === 0 ? startInFirst : 0,
      end: index === window.length - 1 ? endInLast : text.length }));
    yield { id: window[0].id, endBlockId: window.at(-1).id, segments,
      text: window.map(block => block.text).join('\n'), start: startInFirst, end: end - offsets[first] };
  }
}

function bestSpan(windows, comment, sameDocument, fixedEndpoints) {
  let best = null, bestScore = -1, tied = false;
  for (const blocks of windows) {
    for (const match of spanCandidates(blocks, comment, fixedEndpoints)) {
      const score = scoreCandidate(match.text, match.start, match.end, comment, sameDocument);
      if (score > bestScore) { bestScore = score; best = match; tied = false; }
      else if (score === bestScore) tied = true;
    }
  }
  return tied ? null : best;
}

function locateSpan(blocks, comment, sameDocument) {
  if (!isBodyId(comment.blockId) || !isBodyId(comment.endBlockId)) return null;
  const first = blocks.findIndex(block => block.id === comment.blockId);
  const last = blocks.findIndex(block => block.id === comment.endBlockId);
  if (first >= 0 && last > first) {
    const window = blocks.slice(first, last + 1);
    if (window.every(block => isBodyId(block.id))) {
      const match = bestSpan([window], comment, sameDocument, true);
      if (match) return match;
    }
  }
  if (sameDocument) return null;
  const windows = [];
  let start = 0;
  for (let i = 0; i <= blocks.length; i++) {
    if (i < blocks.length && isBodyId(blocks[i].id)) continue;
    if (i - start >= 2) windows.push(blocks.slice(start, i));
    start = i + 1;
  }
  return bestSpan(windows, comment, false, false);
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

function selectionOffsets(p, range) {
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
  return start >= 0 && end > start ? { start, end } : null;
}

export function selectionAnchor(block, range) {
  const p = domProjection(block);
  const offsets = selectionOffsets(p, range);
  return offsets && describe(p.text, offsets.start, offsets.end);
}

export function selectionAnchorSpan(blocks, range) {
  const first = blocks[0], last = blocks.at(-1);
  const idOf = block => block.dataset.blockId ?? block.dataset.blockGroup;
  if (blocks.length < 2 || blocks.some(block => !isBodyId(idOf(block)))) return null;
  const projections = blocks.map(domProjection);
  const start = selectionOffsets(projections[0], range)?.start;
  const end = selectionOffsets(projections.at(-1), range)?.end;
  if (start === undefined || end === undefined) return null;
  const texts = projections.map(p => p.text);
  const precedingLength = texts.slice(0, -1).reduce((length, text) => length + text.length + 1, 0);
  return { blockId: idOf(first), endBlockId: idOf(last),
    ...describe(texts.join('\n'), start, precedingLength + end) };
}

export function domRange(p, start, end) {
  const lo = p.starts[start], hi = p.ends[end - 1];
  const a = p.parts.find(part => part.to > lo), b = p.parts.find(part => part.to >= hi);
  if (!a?.node.parentNode || !b?.node.parentNode) return null;
  const range = document.createRange();
  if (a.node.nodeType === 3) range.setStart(a.node, lo - a.from);
  else range.setStartBefore(a.node);
  if (b.node.nodeType === 3) range.setEnd(b.node, hi - b.from);
  else range.setEndAfter(b.node);
  return range;
}
