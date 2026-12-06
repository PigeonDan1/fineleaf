import { decode64, fail, sha256, unhex } from './http.mjs';
import { emptyPaper, validId } from './paper.mjs';

const chunkSize = 256 * 1024;
const invalid = message => fail('ERR_PDF_MAP', message);

export function checkMap(map, paper) {
  const { pages, blocks } = map ?? {};
  if (!Array.isArray(pages) || !pages.length || !pages.every(p => Array.isArray(p) && p.length === 2 &&
      p.every(n => Number.isFinite(n) && n > 0)) || !blocks || typeof blocks !== 'object' || Array.isArray(blocks)) {
    invalid('Invalid PDF map');
  }
  const types = paper && new Map(paper.blocks.map(({ id, type }) => [id, type]));
  for (const [id, entry] of Object.entries(blocks)) {
    if (!validId(id) || typeof entry?.type !== 'string' || (types && types.get(id) !== entry.type) ||
        !Array.isArray(entry.regions) || !entry.regions.length ||
        !entry.regions.every(r => Number.isInteger(r?.page) && r.page >= 1 && r.page <= pages.length &&
          Array.isArray(r.rect) && r.rect.length === 4 && r.rect.every(n => Number.isFinite(n) && n >= 0 && n <= 1) &&
          r.rect[0] < r.rect[2] && r.rect[1] < r.rect[3])) invalid('Invalid PDF region for ' + id);
  }
}

export function pdfStatements(db, data, map) {
  const writes = [db.prepare('DELETE FROM review_pdf_chunks')];
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    writes.push(db.prepare('INSERT INTO review_pdf_chunks(part,data) VALUES(?,?)')
      .bind(offset / chunkSize, data.slice(offset, offset + chunkSize).buffer));
  }
  writes.push(db.prepare('INSERT OR REPLACE INTO review_pdf(id,hash,sync_map) VALUES(1,?,?)')
    .bind(map.hash, JSON.stringify(map)));
  return writes;
}

export async function preparePdf(db, body, paperRow) {
  let data;
  try {
    if (typeof body.pdf === 'string') data = decode64(body.pdf);
  } catch { fail('ERR_PDF_ENCODING', 'Invalid PDF encoding'); }
  if (!data || new TextDecoder().decode(data.subarray(0, 5)) !== '%PDF-') fail('ERR_PDF', 'Expected a PDF');
  const paper = paperRow.document ? JSON.parse(paperRow.document) : emptyPaper;
  const paperHash = paperRow.paperHash || await sha256(JSON.stringify(paper));
  if (body.paperHash !== paperHash) fail('ERR_PDF_PAPER_VERSION', 'The PDF map targets a different paper version', 409);
  checkMap(body.map, paper);
  const { pages, blocks } = body.map;
  const hash = await sha256(data);
  const statements = pdfStatements(db, data, { hash, paperHash, pages, blocks });
  return { statements, data: { hash, mappedBlocks: Object.keys(blocks).length, totalBlocks: paper.blocks.length } };
}

export async function servePdf(db, request, mapOnly) {
  const headers = { 'Cache-Control': 'private, no-cache', Vary: 'Authorization, X-Sync-Key, X-Sync-Actor' };
  if (mapOnly) {
    const row = await db.prepare('SELECT sync_map FROM review_pdf WHERE id=1').first();
    if (!row) fail('ERR_PDF_NOT_FOUND', 'No PDF has been uploaded', 404);
    return new Response(row.sync_map, { headers: { ...headers, 'Content-Type': 'application/json' } });
  }
  const { results } = await db.prepare(`SELECT hash, hex(data) AS data,
    (SELECT document->>'$.slug' FROM review_paper WHERE id=1) AS slug
    FROM review_pdf,review_pdf_chunks ORDER BY part`).all();
  if (!results.length) fail('ERR_PDF_NOT_FOUND', 'No PDF has been uploaded', 404);
  const { hash, slug } = results[0];
  const version = new URL(request.url).searchParams.get('v');
  if (version && version !== hash) fail('ERR_PDF_VERSION', 'The PDF has been updated', 409);
  headers.ETag = '"' + hash + '"';
  const safeSlug = String(slug ?? '').replace(/[^a-zA-Z0-9_.-]+/g, '-').slice(0, 120).replace(/^\.+/, '') || 'paper';
  headers['Content-Disposition'] = 'inline; filename="' + safeSlug + '.pdf"';
  headers['Content-Type'] = 'application/pdf';
  const tags = request.headers.get('If-None-Match')?.split(',').map(tag => tag.trim().replace(/^W\//, ''));
  if (tags?.some(tag => tag === headers.ETag || tag === '*')) return new Response(null, { status: 304, headers });
  return new Response(request.method === 'HEAD' ? null : new Blob(results.map(row => unhex(row.data))), { headers });
}
