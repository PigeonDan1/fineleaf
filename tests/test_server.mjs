import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { openDatabase } from '../src/adapters/sqlite.mjs';
import { createApp } from '../src/core/app.mjs';
import { sha256 } from '../src/core/http.mjs';
import { paperBlocks, plain } from '../src/core/paper.mjs';
import { describe } from '../src/core/anchors.mjs';

test('inline math markup preserves source text for anchors', () => {
  assert.equal(plain('For <span class="math-inline" data-latex="x&#x27; &lt; y">$x&#x27; &lt; y$</span>.'),
    "For $x' < y$.");
});

test('anchor quotes preserve inline math and keep prose fallback snippets', () => {
  const quote = 'For $x < y$, compare $z^2$.';
  const anchor = describe('Before. ' + quote + ' After.', 8, 8 + quote.length);
  assert.equal(anchor.quote, quote);
  assert.equal(anchor.anchorExact, quote);
  assert.equal(anchor.anchorStart, 'For , compare .');
  assert.equal(anchor.anchorEnd, anchor.anchorStart);
});

const paper = {
  title: 'A Review Fixture', authors: 'R. Example', affiliation: '', slug: 'review-fixture',
  blocks: [
    { id: 'p-1', type: 'paragraph', html: 'Alpha sentence begins. Beta sentence follows. Gamma survives.' },
    { id: 'p-2', type: 'paragraph', html: 'Another paragraph.' },
  ],
  footnotes: [{num:1, html:'Footnote anchors work.'}],
};

function fixture(t, mode, overrides = {}, options = {}) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const env = { DB: db, AUTH_MODE: mode, ...overrides };
  const app = createApp({ seedPaper: paper, ...options });
  async function call(path, { method, body, token, headers } = {}) {
    const request = new Request('http://localhost' + path, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { ...headers, ...(token && { Authorization: 'Bearer ' + token }) },
    });
    return app.fetch(request, env);
  }
  const sync = (path, options = {}) => call(path, { ...options,
    headers: { 'X-Sync-Actor': 'Fixture Agent', ...options.headers } });
  return { call, sync, db, env };
}

async function expect(response, status = 200, code) {
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  if (code) {
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
    assert.equal(typeof result.error, 'string');
  }
  return result;
}

const anchored = (quote, extra = {}) => ({ blockId: 'p-1', quote, comment: 'Review this', ...extra });
const patch = (body, token) => ({ method: 'PATCH', body, token });
const guest = async call => (await expect(await call('/api/auth/guest', { body: { username: 'Local Author' } }))).token;

test('None mode exposes configuration and signs a guest token', async t => {
  const { call, db } = fixture(t, 'none', { DEFAULT_LANG: 'zh-CN' });
  assert.deepEqual(await expect(await call('/api/config')), {
    ok: true, appName: 'Fineleaf', authMode: 'none', allowSignup: false, inviteRequired: false,
    defaultUser: 'Author', defaultLang: 'zh-CN', paperTitle: paper.title,
  });
  assert.equal((await expect(await call('/api/health'))).comments, 0);
  const token = await guest(call);
  assert.ok(db.prepare("SELECT value FROM review_config WHERE name='signing_key'").first().value);
  assert.equal((await expect(await call('/api/state', { token }))).currentUser, 'Local Author');
  await expect(await call('/api/state'), 401, 'ERR_UNAUTHORIZED');
  await expect(await call('/api/state', { token: token.replace(/.$/, '???') }), 401, 'ERR_UNAUTHORIZED');
  await expect(await call('/api/db/export', { token }), 403, 'ERR_FORBIDDEN');
  assert.equal((await expect(await call('/api/state', { headers: { 'X-Sync-Key': 'local' } }))).currentUser, 'Fineleaf Sync');
});

test('Passcode mode supports the alias, fallback sync digest and an explicit key', async t => {
  const { call, env } = fixture(t, undefined, { REVIEW_PASSCODE: 'fixture-phrase', REVIEW_TOKEN_SECRET: 'fixture-signing' });
  await expect(await call('/api/auth/guest', { body: {} }), 404, 'ERR_AUTH_MODE');
  await expect(await call('/api/auth/login', { body: { username: 'Reader', passcode: 'wrong' } }), 401, 'ERR_PASSCODE');
  const { token } = await expect(await call('/api/auth', { body: { username: 'Reader', passcode: 'fixture-phrase' } }));
  const payload = JSON.parse(Buffer.from(token.split('.')[0], 'base64url'));
  assert.equal(payload.mode, 'passcode');
  assert.equal(payload.role, 'reviewer');
  assert.ok(payload.exp > Date.now() / 1000 + 29 * 86400);
  await expect(await call('/api/state', { token }));
  const digest = await sha256('fineleaf-sync-v1:fixture-phrase');
  await expect(await call('/api/db/export', { headers: { 'X-Sync-Key': digest } }));
  env.SYNC_API_KEY = 'explicit-test-key';
  await expect(await call('/api/db/export', { headers: { 'X-Sync-Key': digest } }), 401, 'ERR_UNAUTHORIZED');
  await expect(await call('/api/db/export', { headers: { 'X-Sync-Key': env.SYNC_API_KEY } }));
  env.AUTH_MODE = 'none';
  await expect(await call('/api/state', { token }), 401, 'ERR_UNAUTHORIZED');
  await expect(await call('/api/db/export', { headers: { 'X-Sync-Actor': 'Invalid Actor' } }), 401, 'ERR_UNAUTHORIZED');
});

test('Accounts validate signup, assign one initial admin, and match usernames and email case-insensitively', async t => {
  const { call, db, env } = fixture(t, 'accounts', { AUTH_INVITE_CODE: 'fixture-invite' });
  const signUp = body => call('/api/auth/register', { body });
  const first = { username: 'Editor One', email: 'Editor@Example.test', password: 'fixture-password', inviteCode: 'fixture-invite' };
  assert.equal((await expect(await call('/api/config'))).inviteRequired, true);
  await expect(await signUp({ ...first, inviteCode: 'wrong' }), 403, 'ERR_INVITE_CODE');
  await expect(await signUp({ ...first, username: 'a' }), 400, 'ERR_USERNAME');
  await expect(await signUp({ ...first, email: 'wrong' }), 400, 'ERR_EMAIL');
  await expect(await signUp({ ...first, password: 'short' }), 400, 'ERR_PASSWORD');
  const second = { ...first, username: 'Éditeur Two', email: 'reviewer@example.test' };
  const registrations = await Promise.all([signUp(first), signUp(second)]);
  const results = await Promise.all(registrations.map(res => expect(res, 201)));
  assert.deepEqual(results.map(r => r.role).sort(), ['admin', 'reviewer']);
  const reviewer = results.find(r => r.role === 'reviewer');
  await expect(await call('/api/admin/users', { token: reviewer.token }), 403, 'ERR_FORBIDDEN');
  await expect(await signUp({ ...first, username: first.username.toUpperCase() }), 409, 'ERR_USER_EXISTS');
  for (const identifier of ['editor one', 'EDITOR@EXAMPLE.TEST']) {
    const result = await expect(await call('/api/auth/login', { body: { identifier, password: first.password } }));
    assert.equal(result.username, first.username);
    const payload = JSON.parse(Buffer.from(result.token.split('.')[0], 'base64url'));
    assert.equal(payload.uid, result.user.id);
    assert.equal(payload.tv, 1);
  }
  await expect(await call('/api/auth/login', { body: { identifier: first.email, password: 'wrong-password' } }),
    401, 'ERR_CREDENTIALS');
  const unicodeAccount = await expect(await call('/api/auth/login', {
    body: { identifier: 'éditeur two', password: first.password },
  }));
  assert.equal(unicodeAccount.username, second.username);
  const stored = db.prepare('SELECT password_hash FROM review_users').all().results.map(r => r.password_hash);
  assert.ok(stored.every(hash => /^pbkdf2_sha256\$100000\$[^$]+\$[^$]+$/.test(hash)));
  assert.notEqual(stored[0], stored[1]);
  env.AUTH_ALLOW_SIGNUP = 'false';
  await expect(await signUp(second), 403, 'ERR_SIGNUP_DISABLED');
});

test('Admin CRUD revokes tokens on password, version and role changes', async t => {
  const { call } = fixture(t, 'accounts', { SYNC_API_KEY: 'test-key' });
  const syncHeaders = { 'X-Sync-Key': 'test-key' };
  const user = { username: 'Editor', email: 'editor@test.invalid', password: 'initial-password', role: 'admin' };
  const admin = (await expect(await call('/api/admin/users', { body: user, headers: syncHeaders }))).user;
  const signIn = async (identifier, password) => (await expect(await call('/api/auth/login', { body: { identifier, password } }))).token;
  const adminToken = await signIn(user.username, user.password);
  const base = '/api/admin/users';
  const reader = { username: 'Reader', password: 'reader-password' };
  const created = (await expect(await call(base, { body: reader, token: adminToken }))).user;
  const id = base + '/' + created.id;
  const { users } = await expect(await call(base, { token: adminToken }));
  assert.equal(users.length, 2);
  assert.ok(users.every(u => !JSON.stringify(u).includes('password')));
  let token = await signIn('reader', reader.password);
  await expect(await call(id, patch({ bumpTokenVersion: true }, adminToken)));
  await expect(await call('/api/state', { token }), 401, 'ERR_UNAUTHORIZED');
  token = await signIn('Reader', reader.password);
  await expect(await call(id, patch({ role: 'admin', password: 'changed-password' }, adminToken)));
  await expect(await call('/api/state', { token }), 401, 'ERR_UNAUTHORIZED');
  token = await signIn('Reader', 'changed-password');
  await expect(await call(base, { token }));
  const updated = await expect(await call(base, { body: { ...reader, role: 'reviewer' }, token: adminToken }));
  assert.equal(updated.user.id, created.id);
  await expect(await call('/api/state', { token }), 401, 'ERR_UNAUTHORIZED');
  await expect(await call(id, { method: 'DELETE', token: adminToken }));
  await expect(await call(id, { method: 'DELETE', token: adminToken }), 404, 'ERR_USER_NOT_FOUND');
  assert.equal((await expect(await call(base, { token: adminToken }))).users[0].id, admin.id);
});

test('Comments support overlap, acceptance, undo, edit and deletion', async t => {
  const { call, sync } = fixture(t, 'none');
  const token = await guest(call);
  const create = body => call('/api/comments', { body, token });
  const { comment } = await expect(await create(anchored('Alpha sentence', { suggestion: 'A revision' })), 201);
  const path = '/api/comments/' + comment.id;
  const overlap = await expect(await create(anchored('sentence begins')), 409, 'ERR_OVERLAP');
  assert.equal(overlap.commentId, comment.id);
  await expect(await create(anchored('Text missing in manuscript')), 409, 'ERR_ANCHOR_CHANGED');
  const { reply } = await expect(await sync(path + '/replies', {
    body: { text: 'A reply', suggestion: 'A revised proposal', author: { type: 'ai' } },
  }), 201);
  assert.deepEqual(reply.author, { type: 'ai', name: 'AI Reviewer', model: '' });
  let change = (await expect(await call(path, patch({ status: 'accepted', acceptedSource: reply.id }, token)))).comment;
  assert.equal(change.acceptedSource, reply.id);
  change = (await expect(await call(path, patch({ status: 'open' }, token)))).comment;
  assert.equal(change.acceptedSource, null);
  await expect(await call(path, patch({ status: 'accepted', acceptedSource: reply.id }, token)));
  change = (await expect(await call(path + '/replies/' + reply.id, patch({ suggestion: '' }, token)))).comment;
  assert.equal(change.status, 'open');
  await expect(await call(path + '/replies/' + reply.id, { method: 'DELETE', token }));
  await expect(await call(path, patch({ title: 'Edited comment', status: 'dismissed' }, token)));
  const blocker = (await expect(await create(anchored('Alpha sentence')), 201)).comment;
  await expect(await call(path, patch({ status: 'open' }, token)), 409, 'ERR_OVERLAP');
  await expect(await call('/api/comments/' + blocker.id, { method: 'DELETE', token }));
  await expect(await call(path, patch({ status: 'open' }, token)));
  await expect(await create({ ...anchored('Footnote anchors'), blockId: 'fn-1' }), 201);
  await expect(await call(path, { method: 'DELETE', token }));
  await expect(await call(path, { token }), 404, 'ERR_COMMENT_NOT_FOUND');
  const history = await expect(await call('/api/history', { token }));
  for (const action of ['accept_suggestion', 'unaccept_suggestion', 'delete_reply']) {
    assert.ok(history.entries.some(e => e.action === action));
  }
});

test('Competing annotations serialize through the revision check', async t => {
  const { call } = fixture(t, 'none');
  const token = await guest(call);
  const requests = await Promise.all([1, 2, 3].map(() => call('/api/comments', {
    token, body: anchored('Alpha sentence'),
  })));
  assert.deepEqual(requests.map(res => res.status).sort(), [201, 409, 409]);
  assert.equal((await expect(await call('/api/state', { token }))).comments.length, 1);
});

test('Paper and comment sync preserve replies, re-anchor survivors, track orphans and archive applied threads', async t => {
  const { sync, db } = fixture(t, 'none', { }, { seedComments: [
    { id: 'seed', ...anchored('Gamma survives'), replies: [{ id: 'seed-reply', text: 'A seed reply' }] },
  ] });
  const result = await expect(await sync('/api/sync/comments', { body: { comments: [
    { id: 'applied', ...anchored('Alpha sentence', { suggestion: 'A new line' }) },
    { id: 'orphan', ...anchored('Beta sentence') },
  ] } }));
  assert.equal(result.updated, 2);
  const state = await expect(await sync('/api/state'));
  assert.equal(state.comments.find(c => c.id === 'seed').replies.length, 1);
  const next = { ...paper, blocks: [{ ...paper.blocks[0], id: 'p-3', html: 'Only Gamma survives.' }] };
  const syncResult = await expect(await sync('/api/sync/paper', {
    body: { paper_data: next, appliedCommentIds: ['applied'] },
  }));
  assert.deepEqual(syncResult.orphaned, ['orphan']);
  assert.equal(syncResult.archived, 1);
  assert.equal(db.prepare("SELECT archived FROM review_comments WHERE id='applied'").first().archived, 1);
  const post = await expect(await sync('/api/state'));
  assert.equal(post.comments.find(c => c.id === 'seed').blockId, 'p-3');
  assert.ok(!post.comments.some(c => c.id === 'applied'));
  const retry = await expect(await sync('/api/sync/paper', {
    body: { paper_data: next, appliedCommentIds: ['applied'] },
  }));
  assert.equal(retry.version, syncResult.version);
});

test('Partial PDFs and snapshots round-trip with hashes, regions, comments, accounts and audit', async t => {
  const { sync } = fixture(t, 'none');
  const dest = fixture(t, 'none', {}, { seedPaper: null });
  await expect(await sync('/api/sync/comments', { body: { comments: [{ id: 'draft', ...anchored('Alpha sentence') }] } }));
  await expect(await sync('/api/comments/draft/replies', { body: { text: 'Reply' } }), 201);
  await expect(await sync('/api/admin/users', { body: { username: 'Reviewer', password: 'fixture-password' } }));
  const current = await sync('/api/paper');
  const paperHash = current.headers.get('X-Paper-Hash');
  const binary = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(262_200, 10)]);
  const payload = { pdf: binary.toString('base64'), paperHash,
    map: { pages: [[600, 800]], blocks: { 'p-1': { type: 'paragraph', regions: [{ page: 1, rect: [0.1, 0.2, 0.8, 0.4] }] } } } };
  await expect(await sync('/api/sync/pdf', { body: { ...payload, paperHash: 'different' } }), 409, 'ERR_PDF_PAPER_VERSION');
  const badMap = structuredClone(payload);
  badMap.map.blocks['p-1'].regions[0].page = 2;
  await expect(await sync('/api/sync/pdf', { body: badMap }), 400, 'ERR_PDF_MAP');
  const published = await expect(await sync('/api/sync/pdf', { body: payload }));
  assert.equal(published.mappedBlocks, 1);
  assert.equal(published.totalBlocks, 2);
  let res = await sync('/api/pdf');
  assert.equal(res.headers.get('Content-Disposition'), 'inline; filename="review-fixture.pdf"');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), binary);
  const etag = res.headers.get('ETag');
  res = await sync('/api/pdf', { headers: { 'If-None-Match': 'W/' + etag } });
  assert.equal(res.status, 304);
  assert.equal(await res.text(), '');
  assert.equal((await expect(await sync('/api/pdf/map'))).hash, published.hash);

  const snapshot = await expect(await sync('/api/db/export'));
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.users.length, 1);
  assert.equal(snapshot.replies.length, 1);
  assert.equal(snapshot.audit.at(-1).entry.action, 'sync_pdf');
  await expect(await dest.sync('/api/db/import', { body: snapshot }));
  assert.deepEqual(await expect(await dest.sync('/api/db/export')), snapshot);
  res = await dest.sync('/api/pdf');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), binary);
  await expect(await dest.sync('/api/db/import', { body: { ...snapshot, replies: [{ id: 'nope' }] } }), 400, 'ERR_SNAPSHOT');
  assert.deepEqual(await expect(await dest.sync('/api/db/export')), snapshot);
});

test('Generic document blocks validate and the public and server anchor code is identical', async () => {
  const doc = { ...paper, blocks: [
    { id: 'heading', type: 'subsubsection', title: 'Small heading', plain_title: 'Small heading', number: '', anchor: 'heading' },
    { id: 'list', type: 'itemize', items: ['first', 'second'], ordered: true },
    { id: 'image', type: 'figure', src: 'figures/example.svg', width: 100, height: 60,
      caption: 'An SVG', number: 'IV', images: [{ src: 'figures/other.webp' }] },
    { id: 'table', type: 'table', number: 'I', caption: 'Summary', note: 'A note',
      html: '<table class="academic-table"><colgroup span="2"></colgroup><thead><tr>' +
        '<th class="partial-rule" colspan="2" scope="colgroup">Metrics</th></tr></thead>' +
        '<tbody><tr><th scope="row">A</th><td>1</td></tr></tbody>' +
        '<tbody><tr class="group-divider"><th scope="row">B</th><td>2</td></tr></tbody></table>' },
    { id: 'references', type: 'references', anchor: 'references', section: '', subsection: '' },
    { id: 'appendix', type: 'section', title: 'Appendix', plain_title: 'Appendix', number: '', anchor: 'appendix' },
  ], references: [{ num: 1, key: 'example', text: 'A reference.' }] };
  const blocks = paperBlocks(doc);
  assert.equal(blocks.length, 7);
  assert.deepEqual(blocks.slice(4, 6), [{ id: 'references', text: 'References' }, { id: 'appendix', text: 'Appendix' }]);
  assert.throws(() => paperBlocks({ ...doc, blocks: [{ id: 'bad', type: 'paragraph', html: '<img src=x>' }] }));
  assert.deepEqual(await readFile(new URL('../src/core/anchors.mjs', import.meta.url)),
    await readFile(new URL('../public/anchors.mjs', import.meta.url)));
});

test('Built Worker serves bundled assets and runs the same core against a D1-compatible database', async t => {
  const result = spawnSync(process.execPath, ['src/adapters/build-worker.mjs'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const { default: worker } = await import('../dist/worker/index.js');
  const db = openDatabase(':memory:', new URL('../dist/worker/drizzle/0000_init.sql', import.meta.url));
  t.after(() => db.close());
  const env = { DB: db, AUTH_MODE: 'none' };
  const asset = await worker.fetch(new Request('https://worker.test/anchors.mjs'), env);
  assert.equal(asset.status, 200);
  assert.equal(await asset.text(), await readFile(new URL('../public/anchors.mjs', import.meta.url), 'utf8'));
  assert.equal((await expect(await worker.fetch(new Request('https://worker.test/api/config'), env))).authMode, 'none');
});
