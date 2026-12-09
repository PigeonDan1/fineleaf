import { projection } from './anchors.mjs';

const safeId = /^[\w.:-]+$/;
export const validId = id => typeof id === 'string' && safeId.test(id) && id.length <= 160;
const tags = new Set('span a em strong sup sub table colgroup thead tbody tfoot tr td th br i b u'.split(' '));
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function plain(html = '') {
  if (typeof html !== 'string') throw Error('Invalid paper markup');
  const text = html.replace(/<\/?([a-z]+)((?:\s+[\w-]+="[^"]*")*)\s*\/?>|</gi, (tag, name, attributes) => {
    if (!tags.has(name?.toLowerCase())) throw Error('Unsupported paper markup');
    for (const [, key, value] of attributes.matchAll(/\s+([\w-]+)="([^"]*)"/g)) {
      if (!['class','title','data-latex','data-fn','data-cite-key','colspan','rowspan','span','scope','href'].includes(key) ||
          (key === 'href' && !/^#[\w.:-]+$/.test(value))) throw Error('Unsupported paper attribute');
    }
    return '';
  });
  return text.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (match, key) => {
    if (key[0] !== '#') return entities[key] ?? match;
    const point = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    if (point > 0x10ffff) throw Error('Invalid character reference');
    return String.fromCodePoint(point);
  });
}

export function paperBlocks(paper) {
  if (!Array.isArray(paper?.blocks) || !Array.isArray(paper.footnotes ?? []) ||
      !Array.isArray(paper.references ?? [])) throw Error('Invalid paper document');
  if (!['title','authors','affiliation'].every(k => typeof paper[k] === 'string')) throw Error('Invalid paper metadata');
  if (!['slug','defaultLang'].every(k => paper[k] === undefined || typeof paper[k] === 'string')) throw Error('Invalid paper metadata');
  for (const r of paper.references ?? []) if (!Number.isInteger(r?.num) || typeof r.key !== 'string' || typeof r.text !== 'string') throw Error('Invalid reference');
  const ids = new Set();
  const blocks = paper.blocks.map(b => {
    if (!validId(b?.id) || ids.has(b.id) || (b.anchor && !validId(b.anchor)) ||
        (b.number !== undefined && (typeof b.number !== 'string' || !/^[\w .-]*$/.test(b.number)))) throw Error('Invalid paper block');
    if (['section','subsection','subsubsection'].includes(b.type) && (typeof b.number !== 'string' || typeof b.title !== 'string' ||
        typeof b.plain_title !== 'string' || !validId(b.anchor))) throw Error('Invalid section');
    if (b.type === 'equation' && typeof b.latex !== 'string') throw Error('Invalid equation');
    ids.add(b.id);
    let value;
    switch (b.type) {
      case 'abstract': value = 'Abstract' + plain(b.html); break;
      case 'references': value = 'References'; break;
      case 'keywords': value = 'Index Terms—' + plain(b.html); break;
      case 'section': case 'subsection': case 'subsubsection': value = (b.number ? b.number + '.' : '') + plain(b.title); break;
      case 'paragraph': value = plain(b.html); break;
      case 'itemize':
        if (!Array.isArray(b.items) || (b.ordered !== undefined && typeof b.ordered !== 'boolean')) throw Error('Invalid list');
        value = b.items.map(plain).join(''); break;
      case 'equation': value = '$' + b.latex + '$' + (b.number ? ' (' + b.number + ')' : ''); break;
      case 'figure':
        validateImage(b);
        if (b.images !== undefined) {
          if (!Array.isArray(b.images) || !b.images.length) throw Error('Invalid figure images');
          for (const image of b.images) validateImage(image);
        }
        value = 'Fig. ' + b.number + '. ' + plain(b.caption); break;
      case 'table': value = 'TABLE ' + b.number + '. ' + plain(b.caption) + ' ' + plain(b.html) +
          (b.note === undefined ? '' : ' ' + plain(b.note)); break;
      default: throw Error('Unknown block type');
    }
    return {id: b.id, text: projection(value).text};
  });
  for (const footnote of paper.footnotes ?? []) {
    const id = `fn-${footnote?.num}`;
    if (!Number.isSafeInteger(footnote?.num) || footnote.num < 1 || ids.has(id) ||
        typeof footnote.html !== 'string') throw Error('Invalid footnote');
    ids.add(id);
    blocks.push({id, text: projection(plain(footnote.html)).text});
  }
  return blocks;
}

function validateImage(image) {
  if (typeof image?.src !== 'string' || !/^figures\/[\w.-]+\.(png|jpe?g|webp|svg)$/.test(image.src)) {
    throw Error('Invalid figure source');
  }
  for (const dimension of ['width', 'height']) {
    if (image[dimension] !== undefined && (!Number.isSafeInteger(image[dimension]) || image[dimension] <= 0)) {
      throw Error('Invalid figure dimensions');
    }
  }
}

export const emptyPaper = { title: '', authors: '', affiliation: '', blocks: [], footnotes: [], references: [] };
