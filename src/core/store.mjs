import { paperBlocks, validId } from './paper.mjs';
import { flushState, flushStateQueries, restoreFlushes, unpackFlush } from './flushes.mjs';
import { decode64, encode64, fail, sha256, unhex } from './http.mjs';
import { pdfStatements, checkMap } from './pdf.mjs';
import { isRole } from './roles.mjs';

export const snapshotEpoch = "(SELECT value FROM review_config WHERE name='snapshot_epoch')";
const presenceReady = new WeakSet();
const jsonValue = value => JSON.stringify(value);
const sqliteFold = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());
const optionalStrings = (object, keys) => keys.every(key => object[key] == null || typeof object[key] === 'string');

async function ensurePresenceTable(db) {
  if (presenceReady.has(db)) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS review_presence_actors (
    actor_id TEXT PRIMARY KEY, username TEXT NOT NULL, seen_at INTEGER NOT NULL
  )`).run();
  presenceReady.add(db);
}

export async function touchPresence(db, user) {
  if (!user || user.sync) return;
  await ensurePresenceTable(db);
  const now = Date.now(), cutoff = now - 12_000;
  await db.batch([
    db.prepare('DELETE FROM review_presence_actors WHERE seen_at < ?').bind(cutoff),
    db.prepare(`INSERT INTO review_presence_actors VALUES(?,?,?) ON CONFLICT(actor_id)
      DO UPDATE SET username=excluded.username, seen_at=excluded.seen_at`).bind(user.actorId, user.username, now),
  ]);
}

export async function listPresence(db, user) {
  await ensurePresenceTable(db);
  const now = Date.now(), cutoff = now - 12_000;
  if (user && !user.sync) {
    const [, , { results }] = await db.batch([
      db.prepare('DELETE FROM review_presence_actors WHERE seen_at < ?').bind(cutoff),
      db.prepare(`INSERT INTO review_presence_actors VALUES(?,?,?) ON CONFLICT(actor_id)
        DO UPDATE SET username=excluded.username, seen_at=excluded.seen_at`).bind(user.actorId, user.username, now),
      db.prepare('SELECT DISTINCT username FROM review_presence_actors WHERE seen_at >= ? ORDER BY username').bind(cutoff),
    ]);
    return results.map(row => row.username);
  }
  if (user) {
    const { results } = await db.prepare('SELECT DISTINCT username FROM review_presence_actors WHERE seen_at >= ? ORDER BY username')
      .bind(cutoff).all();
    return results.map(row => row.username);
  }
  const { results } = await db.prepare('SELECT DISTINCT actor_id FROM review_presence_actors WHERE seen_at >= ? ORDER BY actor_id')
    .bind(cutoff).all();
  return results.map(row => row.actor_id);
}

export async function initialize(db, seedPaper, seedComments = []) {
  if (await db.prepare('SELECT version FROM review_revision WHERE id=1').first()) return;
  const absent = 'NOT EXISTS (SELECT 1 FROM review_revision WHERE id=1)';
  const now = new Date().toISOString();
  const statements = [];
  if (seedPaper) {
    paperBlocks(seedPaper);
    const document = jsonValue(seedPaper);
    statements.push(db.prepare(`INSERT OR IGNORE INTO review_paper(id,document,hash,updated_at)
      SELECT 1,?,?,? WHERE ${absent}`).bind(document, await sha256(document), now));
  }
  if (seedComments.length) {
    const roots = seedComments.map(({ replies, ...root }) => ({
      status: 'open', author: { type: 'ai', name: 'AI Reviewer', model: '' }, ...root,
    }));
    const replies = seedComments.flatMap(root => (root.replies ?? []).map(reply => [root.id, reply]));
    statements.push(db.prepare(`INSERT INTO review_comments(id,payload)
      SELECT value->>'$.id',value FROM json_each(?) WHERE ${absent}`).bind(jsonValue(roots)));
    statements.push(db.prepare(`INSERT INTO review_replies(comment_id,id,payload)
      SELECT value->>'$[0]',value->>'$[1].id',value->'$[1]' FROM json_each(?) WHERE ${absent}`).bind(jsonValue(replies)));
  }
  statements.push(db.prepare("INSERT OR IGNORE INTO review_config VALUES ('snapshot_epoch',?)").bind(crypto.randomUUID()));
  statements.push(db.prepare('INSERT OR IGNORE INTO review_revision VALUES (1,1)'));
  await db.batch(statements);
}

export async function readState(db, { includePaper = false, flushDetails, knownState } = {}) {
  // LIMIT 0 skips the comment and reply scans together in the same D1 batch.
  const conditionalRows = sql => knownState ? db.prepare(sql + ` LIMIT (SELECT CASE
    WHEN ${snapshotEpoch} || ':' || version = ? THEN 0 ELSE -1 END FROM review_revision WHERE id=1)`).bind(knownState)
    : db.prepare(sql);
  const [meta, roots, replies, active, last] = await db.batch([
    db.prepare(`SELECT version, ${snapshotEpoch} AS epoch, hash AS paperHash ${includePaper ? ',document' : ''}
      FROM review_revision LEFT JOIN review_paper USING(id) WHERE review_revision.id=1`),
    conditionalRows('SELECT payload FROM review_comments WHERE archived=0 ORDER BY rowid'),
    conditionalRows(`SELECT r.comment_id,r.payload FROM review_replies r JOIN review_comments c
      ON c.id=r.comment_id WHERE c.archived=0 ORDER BY r.rowid`),
    ...(flushDetails === undefined ? [] : flushStateQueries(db)),
  ]);
  const comments = roots.results.map(row => ({...JSON.parse(row.payload), replies: []}));
  const byId = new Map(comments.map(c => [c.id, c]));
  for (const r of replies.results) byId.get(r.comment_id).replies.push(JSON.parse(r.payload));
  const revision = meta.results[0];
  return { ...revision, comments: knownState === revision.epoch + ':' + revision.version ? undefined : comments,
    ...(active && flushState(active.results[0], last.results[0], flushDetails)) };
}

// A single-block selection can overlap another root in that block or any
// multi-block annotation. Spanning selections need all candidate roots.
export async function readAnchorContext(db, {blockId, endBlockId}) {
  const [meta, roots] = await db.batch([
    db.prepare(`SELECT version, ${snapshotEpoch} AS epoch, document
      FROM review_revision LEFT JOIN review_paper USING(id) WHERE review_revision.id=1`),
    db.prepare(`SELECT payload FROM review_comments WHERE archived=0 AND
      (? OR payload->>'$.blockId'=? OR payload->>'$.endBlockId' IS NOT NULL) ORDER BY rowid`)
      .bind(endBlockId && endBlockId !== blockId ? 1 : 0, blockId),
  ]);
  return {...meta.results[0], anchors: roots.results.map(row => JSON.parse(row.payload))};
}

// Read the revision and one active thread from the same SQLite snapshot.
export async function readThread(db, id) {
  const row = await db.prepare(`SELECT v.version, ${snapshotEpoch} AS epoch, c.payload,
      (SELECT json_group_array(json(payload)) FROM (
        SELECT payload FROM review_replies WHERE comment_id=c.id ORDER BY rowid
      )) AS replies
    FROM review_revision v LEFT JOIN review_comments c ON c.id=? AND c.archived=0
    WHERE v.id=1`).bind(id).first();
  if (!row) return null;
  const comments = row.payload ? [{...JSON.parse(row.payload), replies: JSON.parse(row.replies)}] : [];
  return {version: row.version, epoch: row.epoch, comments};
}

export function changeRows(db, before, after) {
  const updates = [], replyUpdates = [], deletions = [], replyDeletions = [];
  const old = new Map(before.map(c => [c.id,c]));
  for (const {replies, ...root} of after) {
    const prior = old.get(root.id);
    old.delete(root.id);
    const {replies: prevReplies, ...prevRoot} = prior || {};
    if (JSON.stringify(root) !== JSON.stringify(prevRoot)) updates.push(root);
    const previous = new Map((prevReplies || []).map(r => [r.id,r]));
    for (const r of replies) {
      if (JSON.stringify(previous.get(r.id)) !== JSON.stringify(r)) replyUpdates.push([root.id,r]);
      previous.delete(r.id);
    }
    for (const id of previous.keys()) replyDeletions.push([root.id,id]);
  }
  deletions.push(...old.keys());
  const statements = [];
  function add(rows, sql) {
    if (rows.length) statements.push(db.prepare(sql).bind(JSON.stringify(rows)));
  }
  add(updates, `INSERT INTO review_comments(id,payload) SELECT value->>'$.id',value FROM json_each(?) WHERE true
    ON CONFLICT(id) DO UPDATE SET payload=excluded.payload`);
  add(replyUpdates, `INSERT INTO review_replies(comment_id,id,payload)
    SELECT value->>'$[0]',value->>'$[1].id',value->'$[1]' FROM json_each(?) WHERE true
    ON CONFLICT(comment_id,id) DO UPDATE SET payload=excluded.payload`);
  add(replyDeletions, `DELETE FROM review_replies WHERE (comment_id,id) IN
    (SELECT value->>'$[0]',value->>'$[1]' FROM json_each(?))`);
  add(deletions, 'DELETE FROM review_comments WHERE id IN (SELECT value FROM json_each(?))');
  return statements;
}

export async function commit(db, state, statements, entries) {
  // A stale writer violates the named CHECK, rolling back its entire D1 batch.
  try {
    await db.batch([
      db.prepare(`UPDATE review_revision SET version=CASE WHEN version=? AND ${snapshotEpoch}=? THEN version+1 ELSE -1 END WHERE id=1`).bind(state.version, state.epoch),
      ...statements,
      db.prepare('INSERT INTO review_audit(entry) SELECT value FROM json_each(?)').bind(JSON.stringify(entries)),
    ]);
    return true;
  } catch (err) {
    if (String(err).includes('current_revision') || String(err.cause).includes('current_revision')) return false;
    throw err;
  }
}

export async function exportSnapshot(db) {
  const [revision, paper, comments, replies, audit, users, pdf, chunks, flushes] = await db.batch([
    db.prepare('SELECT version FROM review_revision WHERE id=1'),
    db.prepare('SELECT document,hash,updated_at FROM review_paper WHERE id=1'),
    db.prepare('SELECT payload,archived FROM review_comments ORDER BY rowid'),
    db.prepare('SELECT comment_id,payload FROM review_replies ORDER BY rowid'),
    db.prepare('SELECT id,entry FROM review_audit ORDER BY id'),
    db.prepare('SELECT * FROM review_users ORDER BY rowid'),
    db.prepare('SELECT hash,sync_map FROM review_pdf WHERE id=1'),
    db.prepare('SELECT hex(data) AS data FROM review_pdf_chunks ORDER BY part'),
    db.prepare('SELECT * FROM review_flushes ORDER BY rowid'),
  ]);
  const p = paper.results[0], f = pdf.results[0];
  const data = f && new Uint8Array(chunks.results.reduce((size, row) => size + row.data.length / 2, 0));
  if (data) {
    let offset = 0;
    for (const chunk of chunks.results) {
      unhex(chunk.data, data, offset);
      offset += chunk.data.length / 2;
    }
  }
  return {
    schemaVersion: 2, revision: revision.results[0].version,
    paper: p ? { ...p, document: JSON.parse(p.document) } : null,
    comments: comments.results.map(row => ({ ...JSON.parse(row.payload), archived: Boolean(row.archived) })),
    replies: replies.results.map(row => ({ commentId: row.comment_id, ...JSON.parse(row.payload) })),
    audit: audit.results.map(row => ({ id: row.id, entry: JSON.parse(row.entry) })),
    users: users.results,
    flushes: flushes.results.map(unpackFlush),
    pdf: f ? { hash: f.hash, syncMap: JSON.parse(f.sync_map), data: encode64(data) } : null,
  };
}

export async function importSnapshot(db, snapshot) {
  const { schemaVersion, revision, paper, comments, replies, audit, users, pdf, flushes } = snapshot;
  const invalid = () => fail('ERR_SNAPSHOT', 'Invalid Fineleaf snapshot');
  if (schemaVersion !== 2 || !Number.isSafeInteger(revision) || revision < 0 ||
      ![comments, replies, audit, users].every(Array.isArray)) invalid();
  await ensurePresenceTable(db);
  const writes = ['replies', 'comments', 'audit', 'paper', 'pdf', 'pdf_chunks', 'presence_actors', 'flushes']
    .map(table => db.prepare('DELETE FROM review_' + table));
  writes.push(...restoreFlushes(db, flushes, revision, invalid));
  function insert(sql, rows) {
    for (const row of rows) writes.push(db.prepare(sql).bind(...row));
  }
  if (paper != null) {
    try { paperBlocks(paper.document); } catch { invalid(); }
    const document = jsonValue(paper.document);
    if (paper.hash !== await sha256(document) || typeof paper.updated_at !== 'string') invalid();
    insert('INSERT INTO review_paper VALUES(1,?,?,?)', [[document, paper.hash, paper.updated_at]]);
  }
  const roots = new Set();
  for (const comment of comments) {
    if (!validId(comment?.id) || roots.has(comment.id) ||
        (comment.archived !== undefined && typeof comment.archived !== 'boolean') ||
        !optionalStrings(comment, ['blockId', 'title', 'comment', 'suggestion', 'anchorStart',
          'anchorEnd', 'anchorExact', 'quote', 'prefix', 'suffix'])) invalid();
    roots.add(comment.id);
  }
  insert('INSERT INTO review_comments(id,payload,archived) VALUES(?,?,?)',
    comments.map(({ archived, ...root }) => [root.id, jsonValue(root), archived ? 1 : 0]));
  const replyKeys = new Set();
  for (const reply of replies) {
    if (!roots.has(reply?.commentId) || !validId(reply.id) || !optionalStrings(reply, ['text', 'suggestion'])) invalid();
    const key = jsonValue([reply.commentId, reply.id]);
    if (replyKeys.has(key)) invalid();
    replyKeys.add(key);
  }
  insert('INSERT INTO review_replies VALUES(?,?,?)',
    replies.map(({ commentId, ...reply }) => [commentId, reply.id, jsonValue(reply)]));
  const auditIds = new Set();
  for (const row of audit) {
    if (!Number.isSafeInteger(row?.id) || row.id <= 0 || auditIds.has(row.id) || !row.entry ||
        typeof row.entry !== 'object' || Array.isArray(row.entry)) invalid();
    auditIds.add(row.id);
  }
  insert('INSERT INTO review_audit VALUES(?,?)', audit.map(row => [row.id, jsonValue(row.entry)]));
  {
    const ids = new Set(), emails = new Set(), names = new Set();
    let hasOwner = false;
    for (const user of users) {
      if (!validId(user?.id) || ids.has(user.id) ||
          (user.email !== null && (typeof user.email !== 'string' || emails.has(sqliteFold(user.email)))) ||
          typeof user.username !== 'string' || user.username.length < 2 || user.username.length > 40 ||
          names.has(sqliteFold(user.username)) || !isRole(user.role) || (hasOwner && user.role === 'owner') ||
          !Number.isSafeInteger(user.token_version) || user.token_version < 1 ||
          typeof user.created_at !== 'string' ||
          !/^pbkdf2_sha256\$100000\$[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=$/.test(user.password_hash)) invalid();
      ids.add(user.id);
      if (user.email !== null) emails.add(sqliteFold(user.email));
      names.add(sqliteFold(user.username));
      hasOwner ||= user.role === 'owner';
    }
    writes.push(db.prepare('DELETE FROM review_users'));
    insert('INSERT INTO review_users VALUES(?,?,?,?,?,?,?)',
      users.map(u => [u.id, u.email, u.username, u.password_hash, u.role, u.token_version, u.created_at]));
  }
  if (pdf != null) {
    let data;
    try { data = decode64(pdf.data); } catch { invalid(); }
    if (new TextDecoder().decode(data.subarray(0, 5)) !== '%PDF-' || pdf.hash !== await sha256(data) ||
        pdf.syncMap?.hash !== pdf.hash || typeof pdf.syncMap.paperHash !== 'string') invalid();
    // A PDF published before the current paper is retained for a lossless migration.
    checkMap(pdf.syncMap, pdf.syncMap.paperHash === paper?.hash ? paper.document : null);
    writes.push(...pdfStatements(db, data, pdf.syncMap));
  }
  writes.push(db.prepare('UPDATE review_revision SET version=? WHERE id=1').bind(revision));
  writes.push(db.prepare("UPDATE review_config SET value=? WHERE name='snapshot_epoch'").bind(crypto.randomUUID()));
  writes.push(db.prepare("INSERT INTO review_config VALUES('users_version',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value").bind(crypto.randomUUID()));
  writes.push(db.prepare("DELETE FROM review_config WHERE name='passcode_versions'"));
  await db.batch(writes);
  return { revision };
}
