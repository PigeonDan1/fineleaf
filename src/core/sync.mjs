import { describe, locate } from './anchors.mjs';
import { paperBlocks, validId } from './paper.mjs';

import { fail, sha256 } from './http.mjs';
import { aiAuthor, invalidateAcceptance } from './mutate.mjs';

const invalid = message => fail('ERR_SYNC_INPUT', message);

function attach(comment, match) {
  if (!match) { comment.anchorStatus = 'orphaned'; return; }
  const fields = describe(match.text, match.start, match.end);
  // Model reviews display the author's original quotation, sometimes including notation.
  if (comment.author?.type === 'ai') delete fields.quote;
  Object.assign(comment, fields, { blockId: match.id, anchorStatus: 'anchored' });
}

function matchHere(blocks, c) {
  return locate(blocks, c, true);
}

export function checkOverlap(blocks, comment, comments) {
  const match = matchHere(blocks, comment);
  if (!match) fail('ERR_ANCHOR_CHANGED', 'The selected text changed. Select it again.', 409);
  for (const other of comments) {
    if (other.id === comment.id || other.blockId !== match.id ||
        other.status === 'dismissed' || other.anchorStatus === 'orphaned') continue;
    const span = matchHere(blocks, other);
    if (span && match.start < span.end && span.start < match.end) {
      fail('ERR_OVERLAP', 'A comment already covers this selection', 409, { commentId: other.id });
    }
  }
  attach(comment, match);
}

export async function syncPaper(db, state, body, previousPaper, user) {
  const document = body.paper_data ?? body.paper;
  let blocks;
  try { blocks = paperBlocks(document); } catch (e) { fail('ERR_PAPER', e.message); }
  const ids = body.appliedCommentIds ?? [];
  if (!Array.isArray(ids) || !ids.every(validId)) invalid('Invalid appliedCommentIds');
  const applied = new Set(ids);
  if (ids.length) {
    const rows = await db.prepare('SELECT id FROM review_comments WHERE id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(ids)).all();
    if (rows.results.length !== applied.size) invalid('Unknown applied comment ID');
  }
  const serialized = JSON.stringify(document);
  const hash = await sha256(serialized);
  const samePaper = state.paperHash === hash;
  const previous = paperBlocks(previousPaper);
  const oldText = new Map(previous.map(b => [b.id,b.text]));
  const entries = [], archived = [], occupied = new Map();
  const ts = new Date().toISOString(), actor = {type:'user', name:user.username};
  for (const c of state.comments) {
    if (applied.has(c.id)) {
      archived.push(c.id);
      entries.push({ts, actor, action:'apply_comment', commentId:c.id, title:c.title, subsection:c.subsection});
      continue;
    }
    if (!c.anchorExact) attach(c, matchHere(previous, c));
    if (samePaper) continue;
    // Only trust positional offsets if the source block itself is unchanged.
    const stable = blocks.find(b => b.id === c.blockId && b.text === oldText.get(c.blockId));
    const found = (stable && matchHere([stable], c)) || locate(blocks,c);
    const spans = occupied.get(found?.id) || [];
    if (found && c.status !== 'dismissed') {
      if (spans.some(s => s.start < found.end && found.start < s.end)) {
        c.anchorStatus = 'orphaned';
        continue;
      }
      spans.push(found);
      occupied.set(found.id,spans);
    }
    attach(c,found);
  }
  const statements = [];
  if (!samePaper) {
    statements.push(db.prepare(`INSERT INTO review_paper(id,document,hash,updated_at) VALUES(1,?,?,?)
      ON CONFLICT(id) DO UPDATE SET document=excluded.document,hash=excluded.hash,updated_at=excluded.updated_at`)
      .bind(serialized,hash,ts));
    entries.push({ts,actor,action:'sync_paper',title:'Paper updated',paperHash:hash});
  }
  if (archived.length) statements.push(db.prepare('UPDATE review_comments SET archived=1 WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(archived)));
  return {statements, entries, data:{paperHash:hash, archived:archived.length,
    orphaned:state.comments.filter(c => !applied.has(c.id) && c.anchorStatus==='orphaned').map(c=>c.id)}};
}

const editable = ['blockId','section','subsection','category','title','comment','suggestion','severity','quote',
  'anchorStart','anchorEnd','anchorExact','prefix','suffix'];
export async function syncComments(db, state, body, paper, user) {
  if (!Array.isArray(body.comments)) invalid('Expected comments array');
  const blocks = paperBlocks(paper), ts = new Date().toISOString(), entries = [];
  const seen = new Set();
  const archived = new Set((await db.prepare('SELECT id FROM review_comments WHERE archived=1').all()).results.map(r=>r.id));
  for (const input of body.comments) {
    if (!validId(input?.id) || seen.has(input.id)) invalid('Invalid or duplicate comment ID');
    seen.add(input.id);
    if (archived.has(input.id)) continue;
    let target = state.comments.find(c => c.id === input.id);
    if (target && target.author?.type !== 'ai') invalid('Comment ID belongs to a user');
    const root = target ? {...target} : {id:input.id, replies:[], status:'open', acceptedSource:null,
      author:aiAuthor(input.author, user.actorId), createdAt:ts};
    for (const key of editable) if (Object.hasOwn(input,key)) {
      if (typeof input[key] !== 'string') invalid('Invalid comment field: ' + key);
      root[key] = input[key];
    }
    if (!root.comment?.trim() && !root.suggestion?.trim()) invalid('Missing comment or suggestion');
    invalidateAcceptance(root, 'root', target?.suggestion, root.suggestion);
    const sourceChanged = !target || ['blockId','anchorStart','anchorEnd','quote','anchorExact']
      .some(key => key in input && input[key] !== target[key]);
    const contextChanged = target && ['prefix','suffix','anchorOffset'].some(key => key in input && input[key] !== target[key]);
    if (sourceChanged || contextChanged) {
      if (sourceChanged && !input.anchorExact) delete root.anchorExact;
      if (sourceChanged || 'anchorOffset' in input) delete root.anchorOffset;
      if (Number.isSafeInteger(input.anchorOffset)) root.anchorOffset = input.anchorOffset;
      const match = matchHere(blocks,root) || locate(blocks,root);
      attach(root,match);
      if (match && root.status !== 'dismissed') checkOverlap(blocks,root,state.comments);
    }
    if (target && JSON.stringify(root) === JSON.stringify(target)) continue;
    root.updatedAt=ts;
    if (target) Object.assign(target,root); else state.comments.push(root);
    entries.push({ts,actor:{type:'user',name:user.username},action:'sync_comment',commentId:root.id,title:root.title});
  }
  return {statements:[], entries, data:{updated:entries.length}};
}
