import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../src/adapters/sqlite.mjs';
import { createApp } from '../src/core/app.mjs';
import { paperBlocks, plain } from '../src/core/paper.mjs';
import { describe } from '../src/core/anchors.mjs';
import { formatShareFragment, parseShareFragment } from '../src/core/roles.mjs';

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

function fixture(t, mode, overrides = {}, { db = openDatabase(':memory:'), ...options } = {}) {
  t.after(() => db.close());
  const env = { DB: db, AUTH_MODE: mode, SYNC_API_KEY: 'test-sync-key', ...overrides };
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
    headers: { 'X-Sync-Key': env.SYNC_API_KEY, 'X-Sync-Actor': 'Fixture Agent', ...options.headers } });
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

const loginAs = (call, body) => call('/api/auth/login', { body }).then(response => expect(response));
const registerAs = (call, body) => call('/api/auth/register', { body }).then(response => expect(response, 201));
const decodeToken = token => JSON.parse(Buffer.from(token.split('.')[0], 'base64url'));
const accountPath = '/api/admin/users';
const sharePath = '/api/admin/share-links';
const passcodes = {
  AUTH_PASSCODE_OWNER: 'owner fixture',
  AUTH_PASSCODE_AUTHOR: 'author+#& fixture',
  AUTH_PASSCODE_REVIEWER: 'reviewer fixture',
};
const invites = { AUTH_INVITE_AUTHOR: 'authors-only', AUTH_INVITE_REVIEWER: 'reviewers-only' };

test('Share fragments round-trip encoded characters and leave navigation anchors alone', () => {
  const code = ' +%#& ';
  assert.equal(formatShareFragment(code), '#code=%20%2B%25%23%26%20');
  assert.equal(parseShareFragment(formatShareFragment(code)), code);
  assert.equal(parseShareFragment('#sec-introduction'), null);
  assert.equal(parseShareFragment('#thread-review'), null);
  assert.equal(parseShareFragment('#code=%'), '');
});

test('A pre-RBAC database fails closed after reopening through the Node adapter', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fineleaf-schema-'));
  const file = join(dir, 'review.db');
  const original = openDatabase(file, new URL('./fixtures/pre-rbac.sql', import.meta.url));
  original.prepare("INSERT INTO review_users VALUES ('former',NULL,'Former Owner','fixture','admin',1,'now')").run();
  original.close();
  const { call, db, sync } = fixture(t, 'accounts', {}, { db: openDatabase(file) });
  t.after(() => rm(dir, { recursive: true, force: true }));

  await expect(await call('/api/config'), 503, 'ERR_SCHEMA_UNSUPPORTED');
  await expect(await call('/api/auth/login', { body: { identifier: 'Former Owner', password: 'fixture-password' } }),
    503, 'ERR_SCHEMA_UNSUPPORTED');
  await expect(await call('/api/auth/register', { body: {
    username: 'New User', email: 'new@example.test', password: 'fixture-password',
  } }), 503, 'ERR_SCHEMA_UNSUPPORTED');
  await expect(await sync(accountPath), 503, 'ERR_SCHEMA_UNSUPPORTED');
  assert.deepEqual(db.prepare('SELECT role FROM review_users').all().results.map(row => row.role), ['admin']);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='review_users_single_owner'").first(), null);
});

test('The schema guard rejects missing or incorrect owner indexes and out-of-range role data', async t => {
  const { call, db } = fixture(t, 'accounts');
  db.prepare('DROP INDEX review_users_single_owner').run();
  await expect(await call('/api/config'), 503, 'ERR_SCHEMA_UNSUPPORTED');
  db.prepare("CREATE INDEX review_users_single_owner ON review_users(role) WHERE role = 'owner'").run();
  await expect(await call('/api/config'), 503, 'ERR_SCHEMA_UNSUPPORTED');
  db.prepare('DROP INDEX review_users_single_owner').run();
  db.prepare("CREATE UNIQUE INDEX review_users_single_owner ON review_users(role) WHERE role = 'owner'").run();
  await expect(await call('/api/config'));
  db.prepare('PRAGMA ignore_check_constraints = ON').run();
  db.prepare("INSERT INTO review_users VALUES ('bad',NULL,'Bad Role','fixture','invalid',1,'now')").run();
  await expect(await call('/api/config'), 503, 'ERR_SCHEMA_UNSUPPORTED');
});

test('None mode signs an owner token and preserves the actor ID when changing the display name', async t => {
  const { call, db } = fixture(t, 'none', { FINELEAF_DEFAULT_LANG: 'zh-CN', AUTH_DEFAULT_USER: 'Local Author' });
  assert.deepEqual(await expect(await call('/api/config')), {
    ok: true, appName: 'Fineleaf', authMode: 'none', allowSignup: false, inviteRequired: false,
    defaultUser: 'Local Author', defaultLang: 'zh-CN', paperTitle: paper.title,
  });
  assert.equal((await expect(await call('/api/health'))).comments, 0);
  const session = await expect(await call('/api/auth/guest', { body: {} }));
  const { token, currentRole, currentActorId } = session;
  assert.equal(currentRole, 'owner');
  assert.equal(decodeToken(token).aid, currentActorId);
  assert.ok(db.prepare("SELECT value FROM review_config WHERE name='signing_key'").first().value);
  const renamed = await expect(await call('/api/auth/guest', { body: { username: 'New Name' }, token }));
  assert.equal(renamed.currentActorId, currentActorId);
  const state = await expect(await call('/api/state', { token: renamed.token }));
  assert.equal(state.currentUser, 'New Name');
  assert.equal(state.currentActorId, currentActorId);
  assert.equal(state.currentRole, 'owner');
  await expect(await call('/api/state'), 401, 'ERR_UNAUTHORIZED');
  await expect(await call('/api/state', { token: token.replace(/.$/, '???') }), 401, 'ERR_UNAUTHORIZED');
  await expect(await call('/api/db/export', { token }));
  assert.deepEqual((await expect(await call(sharePath, { token }))).links, []);
  await expect(await call('/api/state', { headers: { 'X-Sync-Key': 'wrong', 'X-Sync-Actor': 'Local Author' } }),
    401, 'ERR_UNAUTHORIZED');
});

test('Passcodes grant distinct roles, and only a signed-in owner can read share links', async t => {
  const { call, env } = fixture(t, undefined, { ...passcodes, AUTH_TOKEN_SECRET: 'fixture-signing' });
  await expect(await call('/api/auth/guest', { body: {} }), 404, 'ERR_AUTH_MODE');
  await expect(await call('/api/auth/login', { body: { username: 'Reader', passcode: 'wrong' } }), 401, 'ERR_PASSCODE');
  const config = await expect(await call('/api/config'));
  assert.equal(config.authMode, 'passcode');
  for (const code of Object.values(passcodes)) assert.ok(!JSON.stringify(config).includes(code));

  for (const [role, passcode] of Object.entries({ owner: passcodes.AUTH_PASSCODE_OWNER,
    author: passcodes.AUTH_PASSCODE_AUTHOR, reviewer: passcodes.AUTH_PASSCODE_REVIEWER })) {
    const { token, currentRole, currentActorId } = await loginAs(call, { username: 'Reader', passcode });
    assert.equal(currentRole, role);
    const payload = decodeToken(token);
    assert.equal(payload.mode, 'passcode');
    assert.equal(payload.role, role);
    assert.equal(payload.aid, currentActorId);
    assert.ok(payload.exp > Date.now() / 1000 + 29 * 86400);
    const state = await expect(await call('/api/state', { token }));
    assert.equal(state.currentActorId, currentActorId);
    assert.equal(state.currentRole, role);
    if (role === 'owner') {
      assert.deepEqual((await expect(await call(sharePath, { token }))).links, [
        { role: 'author', fragment: '#code=author%2B%23%26%20fixture' },
        { role: 'reviewer', fragment: '#code=reviewer%20fixture' },
      ]);
    } else await expect(await call(sharePath, { token }), 403, 'ERR_FORBIDDEN');
    await expect(await call('/api/state', { token: token.split('.')[0] + '.invalid' }), 401, 'ERR_UNAUTHORIZED');
  }
  await expect(await call('/api/db/export', { headers: { 'X-Sync-Key': passcodes.AUTH_PASSCODE_OWNER } }),
    401, 'ERR_UNAUTHORIZED');
  const syncHeaders = { 'X-Sync-Key': env.SYNC_API_KEY };
  await expect(await call('/api/db/export', { headers: syncHeaders }));
  await expect(await call(sharePath, { headers: syncHeaders }), 403, 'ERR_FORBIDDEN');
});

test('Duplicate passcodes, empty passcode configuration, and duplicate invites return 503', async t => {
  const { call, env } = fixture(t, 'passcode', {
    AUTH_PASSCODE_OWNER: 'duplicates', AUTH_PASSCODE_AUTHOR: 'duplicates',
  });
  const login = () => call('/api/auth/login', { body: { username: 'Reader', passcode: 'duplicates' } });
  await expect(await login(), 503, 'ERR_AUTH_CONFIG');
  delete env.AUTH_PASSCODE_AUTHOR;
  delete env.AUTH_PASSCODE_OWNER;
  await expect(await login(), 503, 'ERR_AUTH_CONFIG');
  Object.assign(env, { AUTH_MODE: 'accounts', AUTH_INVITE_AUTHOR: 'duplicates', AUTH_INVITE_REVIEWER: 'duplicates' });
  await expect(await call('/api/auth/register', { body: {} }), 503, 'ERR_AUTH_CONFIG');
});

test('Rotating, removing, or restoring a passcode permanently revokes prior sessions for that role', async t => {
  const { call, env } = fixture(t, 'passcode', passcodes);
  const signIn = passcode => loginAs(call, { username: 'Contributor', passcode });
  const reader = await signIn(env.AUTH_PASSCODE_REVIEWER);
  const author = await signIn(env.AUTH_PASSCODE_AUTHOR);
  const owner = await signIn(env.AUTH_PASSCODE_OWNER);
  assert.match(decodeToken(reader.token).pv, /^[0-9a-f-]{36}$/i);
  assert.ok(!JSON.stringify(decodeToken(reader.token)).includes(env.AUTH_PASSCODE_REVIEWER));
  env.AUTH_PASSCODE_REVIEWER = 'rotated-reviewer';
  await expect(await call('/api/state', { token: reader.token }), 401, 'ERR_UNAUTHORIZED');
  const rotated = await signIn(env.AUTH_PASSCODE_REVIEWER);
  await expect(await call('/api/state', { token: rotated.token }));
  delete env.AUTH_PASSCODE_REVIEWER;
  await expect(await call('/api/state', { token: rotated.token }), 401, 'ERR_UNAUTHORIZED');
  env.AUTH_PASSCODE_REVIEWER = passcodes.AUTH_PASSCODE_REVIEWER;
  await expect(await call('/api/state', { token: reader.token }), 401, 'ERR_UNAUTHORIZED');
  await expect(await call('/api/state', { token: rotated.token }), 401, 'ERR_UNAUTHORIZED');
  const restored = await signIn(env.AUTH_PASSCODE_REVIEWER);
  assert.notEqual(decodeToken(restored.token).pv, decodeToken(reader.token).pv);
  await expect(await call('/api/state', { token: restored.token }));
  env.AUTH_PASSCODE_AUTHOR = 'rotated-author';
  await expect(await call('/api/config'));
  env.AUTH_PASSCODE_AUTHOR = passcodes.AUTH_PASSCODE_AUTHOR;
  await expect(await call('/api/state', { token: author.token }), 401, 'ERR_UNAUTHORIZED');
  const refreshedAuthor = await signIn(env.AUTH_PASSCODE_AUTHOR);
  await expect(await call('/api/state', { token: refreshedAuthor.token }));
  await expect(await call('/api/state', { token: owner.token }));

  delete env.AUTH_PASSCODE_REVIEWER;
  delete env.AUTH_PASSCODE_AUTHOR;
  delete env.AUTH_PASSCODE_OWNER;
  await expect(await call('/api/config'), 503, 'ERR_AUTH_CONFIG');
  env.AUTH_PASSCODE_OWNER = passcodes.AUTH_PASSCODE_OWNER;
  await expect(await call('/api/state', { token: owner.token }), 401, 'ERR_UNAUTHORIZED');
  const refreshedOwner = await signIn(env.AUTH_PASSCODE_OWNER);
  await expect(await call('/api/state', { token: refreshedOwner.token }));
});

test('Accounts validate signup, resolve invite roles and assign just one owner during concurrent signups', async t => {
  const { call, db, env } = fixture(t, 'accounts', invites);
  const signUp = body => call('/api/auth/register', { body });
  const first = { username: 'Editor One', email: 'Editor@Example.test', password: 'fixture-password',
    inviteCode: invites.AUTH_INVITE_AUTHOR };
  const second = { ...first, username: 'Éditeur Two', email: 'second@example.test' };
  const config = await expect(await call('/api/config'));
  assert.equal(config.inviteRequired, true);
  for (const code of Object.values(invites)) assert.ok(!JSON.stringify(config).includes(code));
  for (const inviteCode of ['wrong', undefined]) {
    await expect(await signUp({ ...first, inviteCode }), 403, 'ERR_INVITE_CODE');
  }
  await expect(await signUp({ ...first, username: 'a' }), 400, 'ERR_USERNAME');
  await expect(await signUp({ ...first, email: 'wrong' }), 400, 'ERR_EMAIL');
  await expect(await signUp({ ...first, password: 'short' }), 400, 'ERR_PASSWORD');
  const results = await Promise.all([registerAs(call, first), registerAs(call, second)]);
  assert.deepEqual(results.map(r => r.currentRole).sort(), ['author', 'owner']);
  const owner = results.find(r => r.currentRole === 'owner');
  assert.deepEqual((await expect(await call(sharePath, { token: owner.token }))).links, [
    { role: 'author', fragment: '#code=authors-only' }, { role: 'reviewer', fragment: '#code=reviewers-only' },
  ]);
  const reviewer = await registerAs(call, { ...first, username: 'Reviewer Three', email: 'third@example.test',
    inviteCode: invites.AUTH_INVITE_REVIEWER });
  assert.equal(reviewer.currentRole, 'reviewer');
  await expect(await call(accountPath, { token: reviewer.token }), 403, 'ERR_FORBIDDEN');
  await expect(await signUp({ ...first, username: first.username.toUpperCase() }), 409, 'ERR_USER_EXISTS');
  for (const [identifier, username] of [['editor one', first.username], ['EDITOR@EXAMPLE.TEST', first.username],
    ['éditeur two', second.username]]) {
    const result = await loginAs(call, { identifier, password: first.password });
    assert.equal(result.currentUser, username);
    assert.equal(result.currentActorId, result.user.id);
    assert.equal(decodeToken(result.token).aid, result.user.id);
    assert.equal(decodeToken(result.token).tv, 1);
  }
  await expect(await call('/api/auth/login', { body: { identifier: first.email, password: 'wrong-password' } }),
    401, 'ERR_CREDENTIALS');
  const stored = db.prepare('SELECT password_hash FROM review_users').all().results.map(r => r.password_hash);
  assert.ok(stored.every(hash => /^pbkdf2_sha256\$100000\$[^$]+\$[^$]+$/.test(hash)));
  assert.equal(new Set(stored).size, stored.length);
  env.AUTH_ALLOW_SIGNUP = 'false';
  await expect(await signUp(second), 403, 'ERR_SIGNUP_DISABLED');
});

test('Account provisioning enforces one owner and transfers ownership while revoking both sessions', async t => {
  const { call, db, sync } = fixture(t, 'accounts');
  const editor = { username: 'Editor', email: 'editor@test.invalid', password: 'initial-password', role: 'owner' };
  const owner = (await expect(await sync(accountPath, { body: editor }))).user;
  const signIn = (identifier, password) => loginAs(call, { identifier, password });
  const current = await signIn(editor.username, editor.password);
  const reader = { username: 'Reader', email: 'reader@test.invalid', password: 'reader-password' };
  const created = await registerAs(call, reader);
  const id = accountPath + '/' + created.user.id;
  const ownerId = accountPath + '/' + owner.id;
  assert.equal(created.currentRole, 'reviewer');
  assert.deepEqual((await expect(await call(sharePath, { token: current.token }))).links, []);
  await expect(await call(accountPath, { body: { ...reader, username: 'Another Owner', role: 'owner' },
    token: current.token }), 409, 'ERR_OWNER_EXISTS');
  await expect(await call(id, patch({ role: 'owner' }, current.token)), 409, 'ERR_OWNER_EXISTS');
  assert.throws(() => db.prepare("UPDATE review_users SET role='owner' WHERE id=?").bind(created.user.id).run(),
    /UNIQUE constraint/);
  assert.throws(() => db.prepare("UPDATE review_users SET role='unknown' WHERE id=?").bind(created.user.id).run(),
    /CHECK constraint/);
  await expect(await call(ownerId, patch({ role: 'reviewer' }, current.token)), 409, 'ERR_OWNER_REQUIRED');
  await expect(await call(ownerId, { method: 'DELETE', token: current.token }), 409, 'ERR_OWNER_REQUIRED');
  await expect(await call(accountPath + '/missing', patch({ transferOwner: true }, current.token)), 404, 'ERR_USER_NOT_FOUND');

  const change = await expect(await call(id, patch({ transferOwner: true }, current.token)));
  assert.equal(change.user.role, 'owner');
  assert.equal(change.user.tokenVersion, created.user.tokenVersion + 1);
  await expect(await call('/api/state', { token: current.token }), 401, 'ERR_UNAUTHORIZED');
  await expect(await call('/api/state', { token: created.token }), 401, 'ERR_UNAUTHORIZED');

  const newOwner = await signIn(reader.email, reader.password);
  assert.equal(newOwner.currentRole, 'owner');
  const previous = await signIn(editor.email, editor.password);
  assert.equal(previous.currentRole, 'author');
  assert.equal(previous.user.tokenVersion, owner.tokenVersion + 1);
  assert.equal(previous.currentActorId, current.currentActorId);
  const { users } = await expect(await call(accountPath, { token: newOwner.token }));
  assert.ok(users.every(u => !JSON.stringify(u).includes('password')));
  await expect(await call(ownerId, patch({ revoke: true }, newOwner.token)));
  await expect(await call('/api/state', { token: previous.token }), 401, 'ERR_UNAUTHORIZED');
  const active = await signIn(editor.email, editor.password);
  await expect(await call(ownerId, patch({ role: 'reviewer', password: 'changed-password' }, newOwner.token)));
  await expect(await call('/api/state', { token: active.token }), 401, 'ERR_UNAUTHORIZED');
  assert.equal((await signIn(editor.email, 'changed-password')).currentRole, 'reviewer');
  await expect(await call(ownerId, { method: 'DELETE', token: newOwner.token }));
  await expect(await call(ownerId, { method: 'DELETE', token: newOwner.token }), 404, 'ERR_USER_NOT_FOUND');
});

test('Existing accounts keep signup from reopening owner registration', async t => {
  const { call, sync } = fixture(t, 'accounts');
  await expect(await sync(accountPath, { body: { username: 'Provisioned Author', password: 'fixture-password', role: 'author' } }));
  const newcomer = await registerAs(call, { username: 'New User', email: 'new@example.test', password: 'fixture-password' });
  assert.equal(newcomer.currentRole, 'reviewer');
  const { users } = await expect(await sync(accountPath));
  assert.deepEqual(users.map(user => user.role).sort(), ['author', 'reviewer']);
});

test('Restoring a pre-transfer snapshot cannot revive a revoked owner token', async t => {
  const { call } = fixture(t, 'accounts');
  const editor = { username: 'Editor', email: 'editor@example.test', password: 'editor-password' };
  const owner = await registerAs(call, editor);
  const reader = { username: 'Reader', email: 'reader@example.test', password: 'reader-password' };
  const successor = await registerAs(call, reader);
  const snapshot = await expect(await call('/api/db/export', { token: owner.token }));
  await expect(await call(accountPath + '/' + successor.user.id, patch({ transferOwner: true }, owner.token)));
  await expect(await call('/api/state', { token: owner.token }), 401, 'ERR_UNAUTHORIZED');
  const currentOwner = await loginAs(call, { identifier: reader.email, password: reader.password });
  await expect(await call('/api/db/import', { body: snapshot, token: currentOwner.token }));
  await expect(await call('/api/state', { token: owner.token }), 401, 'ERR_UNAUTHORIZED');
  const restoredOwner = await loginAs(call, { identifier: editor.email, password: editor.password });
  assert.equal(restoredOwner.currentRole, 'owner');
  assert.equal(restoredOwner.currentActorId, owner.currentActorId);
  assert.equal(restoredOwner.user.tokenVersion, owner.user.tokenVersion);
  assert.notEqual(decodeToken(restoredOwner.token).ep, decodeToken(owner.token).ep);
  await expect(await call('/api/state', { token: restoredOwner.token }));
});

for (const mode of ['passcode', 'accounts']) {
  test(`${mode}: roles authorize status, ownership, AI attribution and workspace operations`, async t => {
    const { call, sync } = fixture(t, mode, { ...passcodes, ...invites });
    let owner, author, reviewer, namesake;
    if (mode === 'passcode') {
      const session = passcode => loginAs(call, { username: 'Same Name', passcode });
      owner = await session(passcodes.AUTH_PASSCODE_OWNER);
      author = await session(passcodes.AUTH_PASSCODE_AUTHOR);
      reviewer = await session(passcodes.AUTH_PASSCODE_REVIEWER);
      namesake = await session(passcodes.AUTH_PASSCODE_REVIEWER);
    } else {
      const session = (username, inviteCode) => registerAs(call, { username, email: username + '@example.test',
        password: 'fixture-password', inviteCode });
      owner = await session('Owner', invites.AUTH_INVITE_AUTHOR);
      author = await session('Author', invites.AUTH_INVITE_AUTHOR);
      reviewer = await session('Reviewer', invites.AUTH_INVITE_REVIEWER);
      namesake = await session('Reader', invites.AUTH_INVITE_REVIEWER);
    }
    assert.notEqual(namesake.currentActorId, reviewer.currentActorId);
    const paperHash = (await call('/api/paper', { token: owner.token })).headers.get('X-Paper-Hash');
    await expect(await call('/api/sync/pdf', {
      token: owner.token,
      body: { paperHash, pdf: Buffer.from('%PDF-1.7\n').toString('base64'), map: { pages: [[600, 800]], blocks: {} } },
    }));
    const { comment } = await expect(await call('/api/comments', {
      body: anchored('Alpha sentence', { suggestion: 'Root proposal', author: { id: author.currentActorId } }),
      token: reviewer.token,
    }), 201);
    assert.equal(comment.author.id, reviewer.currentActorId);
    const path = '/api/comments/' + comment.id;
    const replies = path + '/replies';
    const { reply } = await expect(await call(replies, { body: { text: 'Reply', suggestion: 'Reply proposal' },
      token: reviewer.token }), 201);
    assert.equal(reply.author.id, reviewer.currentActorId);
    const replyPath = replies + '/' + reply.id;

    for (const user of [author, namesake]) {
      for (const [entry, body] of [[path, { comment: 'No' }], [replyPath, { text: 'No' }]]) {
        await expect(await call(entry, patch(body, user.token)), 403, 'ERR_FORBIDDEN');
        await expect(await call(entry, { method: 'DELETE', token: user.token }), 403, 'ERR_FORBIDDEN');
      }
    }
    for (const user of [author, reviewer]) {
      for (const [endpoint, body] of [[accountPath], [sharePath], ['/api/db/export'], ['/api/db/import', {}],
        ['/api/sync/paper', {}], ['/api/sync/comments', {}], ['/api/sync/pdf', {}]]) {
        await expect(await call(endpoint, { body, token: user.token }), 403, 'ERR_FORBIDDEN');
      }
      await expect(await call(replies, { body: { text: 'AI', author: { type: 'ai' } }, token: user.token }),
        403, 'ERR_FORBIDDEN');
      for (const endpoint of ['/api/paper', '/api/history', '/api/state']) {
        await expect(await call(endpoint, { token: user.token }));
      }
      assert.equal(await (await call('/api/pdf', { token: user.token })).text(), '%PDF-1.7\n');
    }
    for (const status of ['accepted', 'open', 'dismissed']) {
      await expect(await call(path, patch({ status }, reviewer.token)), 403, 'ERR_FORBIDDEN');
    }
    await expect(await call(path, patch({ comment: 'Own edit' }, reviewer.token)));
    await expect(await call(replyPath, patch({ text: 'Own reply edit' }, reviewer.token)));
    for (const status of ['accepted', 'open', 'dismissed', 'open']) {
      const result = await expect(await call(path, patch({ status }, author.token)));
      assert.equal(result.comment.status, status);
    }
    const { reply: ai } = await expect(await call(replies, { body: { text: 'AI reply', author: { type: 'ai' } },
      token: owner.token }), 201);
    assert.equal(ai.author.type, 'ai');
    assert.equal(ai.author.id, owner.currentActorId);
    await expect(await call(replyPath, { method: 'DELETE', token: reviewer.token }));
    const { reply: other } = await expect(await call(replies, { body: { text: 'Other reply' },
      token: author.token }), 201);
    await expect(await call(replies + '/' + other.id, patch({ text: 'Moderated reply' }, owner.token)));
    await expect(await call(replies + '/' + other.id, { method: 'DELETE', token: owner.token }));
    await expect(await call(path, patch({ title: 'Moderated title' }, owner.token)));
    await expect(await call(path, { method: 'DELETE', token: owner.token }));
    const own = await expect(await call('/api/comments', { body: anchored('Beta sentence'), token: reviewer.token }), 201);
    await expect(await call('/api/comments/' + own.comment.id, { method: 'DELETE', token: reviewer.token }));
    await expect(await sync('/api/sync/comments', { body: { comments: [{ id: 'system-note', ...anchored('Gamma') }] } }));
    await expect(await call('/api/comments/system-note', patch({ title: 'No' }, owner.token)), 403, 'ERR_AI_COMMENT');
    await expect(await call('/api/comments/system-note', { method: 'DELETE', token: owner.token }), 403, 'ERR_AI_COMMENT');
  });
}

test('Comments support overlap, acceptance, undo, edit and deletion', async t => {
  const { call, sync } = fixture(t, 'none');
  const token = await guest(call);
  const create = body => call('/api/comments', { body, token });
  const { comment } = await expect(await create(anchored('Alpha sentence', { suggestion: 'A revision' })), 201);
  const path = '/api/comments/' + comment.id;
  const overlap = await expect(await create(anchored('sentence begins')), 409, 'ERR_OVERLAP');
  assert.equal(overlap.commentId, comment.id);
  await expect(await create(anchored('Text missing in manuscript')), 409, 'ERR_ANCHOR_CHANGED');
  const { reply } = await expect(await call(path + '/replies', {
    body: { text: 'A reply', suggestion: 'A revised proposal' }, token,
  }), 201);
  assert.equal(reply.author.type, 'user');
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

test('Syncing an AI root invalidates a revised root proposal and preserves an accepted reply', async t => {
  const { call, sync } = fixture(t, 'none');
  const token = await guest(call);
  const path = '/api/comments/ai-root';
  const update = async fields => {
    await expect(await sync('/api/sync/comments', { body: { comments: [{ id: 'ai-root', ...fields }] } }));
    return (await expect(await call(path, { token }))).comment;
  };
  const accept = async acceptedSource => (await expect(await call(path, patch({ status: 'accepted', acceptedSource }, token)))).comment;
  const acceptance = ({ status, acceptedSource, acceptedBy, acceptedAt }) => ({ status, acceptedSource, acceptedBy, acceptedAt });
  const open = { status: 'open', acceptedSource: null, acceptedBy: null, acceptedAt: null };
  await update(anchored('Alpha sentence', { suggestion: 'First proposal' }));
  const original = await accept('root');
  assert.deepEqual(acceptance(await update({ suggestion: ' First proposal ' })), acceptance(original));
  assert.deepEqual(acceptance(await update({ suggestion: 'Revised proposal' })), open);
  await accept('root');
  assert.deepEqual(acceptance(await update({ suggestion: ' ' })), open);
  const { reply } = await expect(await call(path + '/replies', { body: { suggestion: 'Reply proposal' }, token }), 201);
  const acceptedReply = await accept(reply.id);
  assert.deepEqual(acceptance(await update({ comment: 'Updated AI feedback', suggestion: 'Third proposal' })),
    acceptance(acceptedReply));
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
  const [user] = snapshot.users;
  await expect(await dest.sync('/api/db/import', { body: { ...snapshot, users: [
    { ...user, role: 'owner' }, { ...user, id: 'other-user', username: 'Other', role: 'owner' },
  ] } }), 400, 'ERR_SNAPSHOT');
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
  for (const path of ['core/roles.mjs', 'core/roles.json']) {
    const module = await worker.fetch(new Request('https://worker.test/' + path), env);
    assert.equal(module.status, 200);
    assert.equal(await module.text(), await readFile(new URL('../src/' + path, import.meta.url), 'utf8'));
  }
  assert.equal((await expect(await worker.fetch(new Request('https://worker.test/api/config'), env))).authMode, 'none');
});
