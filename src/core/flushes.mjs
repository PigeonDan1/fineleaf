import { fail, json, readBody } from './http.mjs';
import { validId } from './paper.mjs';
import { canManageWorkspace } from './roles.mjs';

const activeStatuses = ['queued', 'running'];
const terminalStatuses = ['completed', 'failed'];
const statuses = [...activeStatuses, ...terminalStatuses];
const statusIn = values => 'status IN (' + values.map(value => "'" + value + "'").join(', ') + ')';
const active = statusIn(activeStatuses);
const columns = {
  id: 'TEXT PRIMARY KEY',
  status: 'TEXT NOT NULL CHECK (' + statusIn(statuses) + ')',
  requested_by: 'TEXT NOT NULL',
  requested_at: 'TEXT NOT NULL',
  claimed_by: 'TEXT',
  claimed_at: 'TEXT',
  finished_at: 'TEXT',
  note: "TEXT NOT NULL DEFAULT ''",
  summary: "TEXT NOT NULL DEFAULT ''",
  base_version: 'INTEGER NOT NULL',
  payload: 'TEXT NOT NULL',
};
const columnNames = Object.keys(columns);
const squash = sql => sql?.replace(/'(?:''|[^'])*'|\s+/g, token => token.startsWith("'") ? token : '');
const activeIndex = 'CREATE UNIQUE INDEX review_flushes_active ON review_flushes((1)) WHERE ' + active;
const table = 'CREATE TABLE review_flushes (' +
  Object.entries(columns).map(([name, type]) => name + ' ' + type).join(',') + ')';
export const isActiveFlush = flush => activeStatuses.includes(flush.status);
const FLUSH_NOTE_LIMIT = 2000;
const SUMMARY_LIMIT = 1000;

export async function flushSchemaIsCurrent(db) {
  const { results } = await db.prepare("SELECT name,sql FROM sqlite_master WHERE tbl_name='review_flushes'").all();
  const definitions = new Map(results.map(({name, sql}) => [name, squash(sql)]));
  if (definitions.get('review_flushes') !== squash(table) ||
      definitions.get('review_flushes_active') !== squash(activeIndex)) return false;
  const invalid = await db.prepare(`SELECT 1 FROM review_flushes WHERE status IS NULL
    OR status NOT IN (${statuses.map(() => '?').join(',')}) LIMIT 1`).bind(...statuses).first();
  return !invalid;
}

function validText(value, limit) {
  return typeof value === 'string' && value.length <= limit && !/[\p{Cc}]/u.test(value);
}

function checkedText(value, limit, code, label) {
  if (!validText(value, limit)) fail(code, label + ' must be plain text of at most ' + limit + ' characters');
  return value.trim();
}

function validTime(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function validPayload(data) {
  if (data === null || typeof data !== 'object' || Object.keys(data).length !== 2 ||
      !Array.isArray(data.acceptedThreadIds) || !Array.isArray(data.openThreadIds)) return false;
  const ids = [...data.acceptedThreadIds, ...data.openThreadIds];
  return ids.every(validId) && new Set(ids).size === ids.length;
}

export function restoreFlushes(db, flushes, revision, invalid) {
  if (!Array.isArray(flushes)) invalid();
  const ids = new Set();
  let hasActive = false;
  return flushes.map(row => {
    if (!row || Object.keys(row).length !== columnNames.length ||
        !columnNames.every(name => Object.hasOwn(row, name)) ||
        !validId(row.id) || ids.has(row.id) || !statuses.includes(row.status) ||
        (hasActive && isActiveFlush(row)) || !validText(row.requested_by, 40) || !row.requested_by ||
        !validTime(row.requested_at) || !validText(row.note, FLUSH_NOTE_LIMIT) || row.note !== row.note.trim() ||
        !validText(row.summary, SUMMARY_LIMIT) || row.summary !== row.summary.trim() ||
        !Number.isSafeInteger(row.base_version) || row.base_version < 0 || row.base_version > revision ||
        !validPayload(row.payload) ||
        !(row.note || row.payload.acceptedThreadIds.length || row.payload.openThreadIds.length)) invalid();

    const queued = row.status === 'queued', running = row.status === 'running';
    if ((queued ? row.claimed_by !== null || row.claimed_at !== null :
      !validText(row.claimed_by, 40) || !row.claimed_by || !validTime(row.claimed_at)) ||
        (queued || running ? row.finished_at !== null || row.summary !== '' : !validTime(row.finished_at))) invalid();
    ids.add(row.id);
    hasActive ||= isActiveFlush(row);

    const restored = running ? { ...row, status: 'failed', finished_at: new Date().toISOString(),
      summary: 'The watcher was interrupted by a snapshot restore.' } : row;
    return db.prepare(`INSERT INTO review_flushes (${columnNames.join(',')})
      VALUES (${columnNames.map(() => '?').join(',')})`).bind(
      ...columnNames.map(name => name === 'payload' ? JSON.stringify(restored.payload) : restored[name]));
  });
}

export function unpackFlush(row) {
  return { ...row, payload: JSON.parse(row.payload) };
}

function flushView(row, details) {
  if (!row) return null;
  const view = { id: row.id, status: row.status, requestedAt: row.requested_at, requestedBy: row.requested_by,
    claimedAt: row.claimed_at, claimedBy: row.claimed_by, finishedAt: row.finished_at, baseVersion: row.base_version };
  return details ? { ...view, note: row.note, summary: row.summary, payload: JSON.parse(row.payload) } : view;
}

export function flushStateQueries(db) {
  return [db.prepare(`SELECT * FROM review_flushes WHERE ${active}`),
    db.prepare(`SELECT * FROM review_flushes WHERE NOT (${active}) ORDER BY rowid DESC LIMIT 1`)];
}

export function flushState(activeRow, lastRow, details) {
  return { activeFlush: flushView(activeRow, details), lastFlush: flushView(lastRow, details) };
}

function workspaceOwner(user) {
  if (user.sync || !canManageWorkspace(user.role)) fail('ERR_FORBIDDEN', 'Sign in as the workspace owner', 403);
}

function flushNote(body) {
  return checkedText(body.note === undefined ? '' : body.note, FLUSH_NOTE_LIMIT, 'ERR_FLUSH_NOTE', 'The note');
}

function noAction() {
  fail('ERR_NOTHING_TO_FLUSH', 'Add an instruction or queue a flush after a review thread is opened');
}

function activeConflict() {
  fail('ERR_FLUSH_ACTIVE', 'A flush is already queued or running', 409);
}

function missing() {
  fail('ERR_FLUSH_NOT_FOUND', 'Flush not found', 404);
}

function notQueued() {
  fail('ERR_FLUSH_NOT_QUEUED', 'Only a queued flush can be canceled', 409);
}

function notRunning() {
  fail('ERR_FLUSH_NOT_RUNNING', 'Only a running flush can be finished', 409);
}

function flushCompletion({ status, summary = '', claimedAt }) {
  if (!terminalStatuses.includes(status)) fail('ERR_FLUSH_STATUS', 'Expected completed or failed');
  if (claimedAt !== undefined && !validTime(claimedAt)) fail('ERR_FLUSH_CLAIM', 'Invalid claim timestamp');
  return { status, claimedAt, summary: checkedText(summary, SUMMARY_LIMIT, 'ERR_FLUSH_SUMMARY', 'The summary') };
}

const completionAction = status => status === 'completed' ? 'complete_flush' : 'fail_flush';
const cancelPath = /^\/api\/flushes\/([^/]+)$/;
const claimPath = '/api/sync/flushes/claim';
const completePath = /^\/api\/sync\/flushes\/([^/]+)\/complete$/;

function claimAttempt({ attempt }) {
  if (attempt !== undefined && (typeof attempt !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(attempt))) {
    fail('ERR_FLUSH_CLAIM', 'Invalid claim attempt ID');
  }
  return attempt;
}

function auditEntry(action, id, username, ts, attempt) {
  return { ts, actor: { type: 'user', name: username }, action, flushId: id, attempt };
}

function audit(db, entry, predicate, ...args) {
  return db.prepare(`INSERT INTO review_audit(entry)
    SELECT json_set(?, '$.flushId', id) FROM review_flushes WHERE ${predicate} LIMIT 1`)
    .bind(JSON.stringify(entry), ...args);
}

async function enqueue(db, user, note) {
  const now = new Date().toISOString(), id = crypto.randomUUID();
  const [insert, live] = await db.batch([
    db.prepare(`WITH threads AS (
      SELECT id, payload->>'$.status' AS status FROM review_comments WHERE archived=0 ORDER BY rowid
    ), work AS (
      SELECT json_group_array(id) FILTER (WHERE status='accepted') AS accepted,
        json_group_array(id) FILTER (WHERE status='open' OR status IS NULL) AS open FROM threads
    )
    INSERT INTO review_flushes(id,status,requested_by,requested_at,note,base_version,payload)
    SELECT ?, 'queued', ?, ?, ?, version,
      json_object('acceptedThreadIds',json(accepted),'openThreadIds',json(open))
    FROM review_revision, work WHERE review_revision.id=1
      AND (? <> '' OR accepted <> '[]' OR open <> '[]')
      AND NOT EXISTS (SELECT 1 FROM review_flushes WHERE ${active})
    RETURNING *`).bind(id, user.username, now, note, note),
    db.prepare(`SELECT id FROM review_flushes WHERE ${active}`),
    audit(db, auditEntry('create_flush', null, user.username, now), 'id=?', id),
  ]);
  const row = insert.results[0];
  if (!row) {
    if (live.results.length) activeConflict();
    noAction();
  }
  return json({ok: true, flush: flushView(row, true)}, 201);
}

async function claim(db, user, attempt) {
  const now = new Date().toISOString();
  const [, result, prior] = await db.batch([
    audit(db, auditEntry('claim_flush', null, user.username, now, attempt), "status='queued'"),
    db.prepare(`UPDATE review_flushes SET status='running', claimed_by=?, claimed_at=?
      WHERE id=(SELECT id FROM review_flushes WHERE status='queued' LIMIT 1) AND status='queued'
      RETURNING *`).bind(user.username, now),
    // Replay a claim if the watcher lost the response after the database committed it.
    ...(attempt ? [db.prepare(`SELECT f.* FROM review_flushes f WHERE f.status='running'
      AND EXISTS (SELECT 1 FROM review_audit WHERE entry->>'$.action'='claim_flush'
        AND entry->>'$.flushId'=f.id AND entry->>'$.ts'=f.claimed_at AND entry->>'$.attempt'=?)
      LIMIT 1`).bind(attempt)] : []),
  ]);
  return json({ok: true, flush: flushView(result.results[0] ?? prior?.results[0], true)});
}

async function changeFlush(db, user, id, completion) {
  const now = new Date().toISOString(), expected = completion ? 'running' : 'queued';
  const action = completion ? completionAction(completion.status) : 'cancel_flush';
  const match = 'id=? AND status=?' + (completion?.claimedAt ? ' AND claimed_at=?' : '');
  const args = completion?.claimedAt ? [id, expected, completion.claimedAt] : [id, expected];
  const change = completion
    ? db.prepare(`UPDATE review_flushes SET status=?, summary=?, finished_at=? WHERE ${match} RETURNING *`)
      .bind(completion.status, completion.summary, now, ...args)
    : db.prepare(`DELETE FROM review_flushes WHERE ${match} RETURNING id`).bind(...args);
  const [, result, existing] = await db.batch([
    audit(db, auditEntry(action, null, user.username, now), match, ...args),
    change,
    db.prepare('SELECT id FROM review_flushes WHERE id=?').bind(id),
  ]);
  if (!result.results.length) {
    if (!existing.results.length) missing();
    if (!completion) notQueued();
    notRunning();
  }
  return json(completion ? {ok: true, flush: flushView(result.results[0], true)} : {ok: true});
}

export async function flushRoute(db, request, pathname, user) {
  const { method } = request;
  if (pathname === '/api/flushes') {
    if (method === 'GET') {
      const { results } = await db.prepare('SELECT * FROM review_flushes ORDER BY rowid DESC LIMIT 20').all();
      return json({ok: true, flushes: results.map(row => flushView(row, canManageWorkspace(user.role)))});
    }
    if (method === 'POST') {
      workspaceOwner(user);
      return enqueue(db, user, flushNote(request.body ? await readBody(request, 16_384) : {}));
    }
  }
  const cancel = method === 'DELETE' && pathname.match(cancelPath);
  if (cancel) {
    workspaceOwner(user);
    return changeFlush(db, user, decodeURIComponent(cancel[1]));
  }
  // The app checks the workspace owner role for every /api/sync/ route, including sync credentials.
  if (method === 'POST' && pathname === claimPath) {
    return claim(db, user, claimAttempt(request.body ? await readBody(request, 1024) : {}));
  }
  const finish = method === 'POST' && pathname.match(completePath);
  if (finish) {
    return changeFlush(db, user, decodeURIComponent(finish[1]), flushCompletion(await readBody(request, 8192)));
  }
  return null;
}

function flushThreadIds(comments) {
  return {
    acceptedThreadIds: comments.filter(thread => thread.status === 'accepted').map(thread => thread.id),
    openThreadIds: comments.filter(thread => (thread.status ?? 'open') === 'open').map(thread => thread.id),
  };
}

export function demoFlush(state, method, pathname, user, body) {
  const current = state.flushes.find(isActiveFlush);
  if (method === 'GET' && pathname === '/api/flushes') return json({ok: true, flushes: state.flushes.slice(0, 20)});
  const now = new Date().toISOString();
  function record(action, id, attempt) {
    state.history = [auditEntry(action, id, user.username, now, attempt), ...state.history].slice(0, 200);
  }
  if (method === 'POST' && pathname === '/api/flushes') {
    const note = flushNote(body);
    if (current) activeConflict();
    const payload = flushThreadIds(state.comments);
    if (!(note || payload.acceptedThreadIds.length || payload.openThreadIds.length)) noAction();
    const flush = { id: crypto.randomUUID(), status: 'queued', requestedBy: user.username, requestedAt: now,
      claimedBy: null, claimedAt: null, finishedAt: null, note, summary: '', baseVersion: state.version, payload };
    state.flushes.unshift(flush);
    record('create_flush', flush.id);
    return json({ok: true, flush}, 201);
  }
  const cancel = method === 'DELETE' && pathname.match(cancelPath);
  if (cancel) {
    const id = decodeURIComponent(cancel[1]);
    const flush = state.flushes.find(item => item.id === id);
    if (!flush) missing();
    if (flush.status !== 'queued') notQueued();
    state.flushes = state.flushes.filter(item => item !== flush);
    record('cancel_flush', id);
    return json({ok: true});
  }
  if (method === 'POST' && pathname === claimPath) {
    const attempt = claimAttempt(body);
    if (current?.status !== 'queued') {
      const replay = Boolean(attempt && current?.status === 'running' &&
        state.activeClaim?.id === current.id && state.activeClaim.claimedAt === current.claimedAt &&
        state.activeClaim.attempt === attempt);
      return json({ok: true, flush: replay ? current : null});
    }
    Object.assign(current, {status: 'running', claimedBy: user.username, claimedAt: now});
    if (attempt) state.activeClaim = {id: current.id, claimedAt: now, attempt};
    else delete state.activeClaim;
    record('claim_flush', current.id, attempt);
    return json({ok: true, flush: current});
  }
  const finish = method === 'POST' && pathname.match(completePath);
  if (finish) {
    const { status, summary, claimedAt } = flushCompletion(body);
    const id = decodeURIComponent(finish[1]);
    const flush = state.flushes.find(item => item.id === id);
    if (!flush) missing();
    if (flush.status !== 'running' || (claimedAt && flush.claimedAt !== claimedAt)) notRunning();
    delete state.activeClaim;
    Object.assign(flush, {status, summary, finishedAt: now});
    record(completionAction(flush.status), flush.id);
    return json({ok: true, flush});
  }
  return null;
}
