import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../src/adapters/sqlite.mjs';
import { createApp } from '../src/core/app.mjs';
import { demoFlush } from '../src/core/flushes.mjs';
import { paperBlocks, plain } from '../src/core/paper.mjs';
import { describe, locate } from '../src/core/anchors.mjs';
import { formatShareFragment, parseShareFragment } from '../src/core/roles.mjs';
import { importSnapshot, listPresence, touchPresence } from '../src/core/store.mjs';
import { hasBlockLatex, renderLatexPreview } from '../public/latex-preview.mjs';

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

test('Multi-block anchors project exact and legacy ranges into individual blocks', () => {
  const blocks = [
    { id: 'p-1', text: 'Before selected text' },
    { id: 'eq-1', text: '$x^2$ (1)' },
    { id: 'p-2', text: 'Last words. After' },
  ];
  const text = blocks.map(block => block.text).join('\n');
  const exact = 'selected text\n$x^2$ (1)\nLast words.';
  const comment = {blockId: 'p-1', endBlockId: 'p-2', anchorExact: exact};
  const match = {
    id: 'p-1', endBlockId: 'p-2', text, start: 7, end: text.length - 6,
    segments: [
      {...blocks[0], start: 7, end: blocks[0].text.length},
      {...blocks[1], start: 0, end: blocks[1].text.length},
      {...blocks[2], start: 0, end: 11},
    ],
  };
  assert.deepEqual(locate(blocks, comment, true), match);
  assert.deepEqual(locate(blocks, { ...comment, anchorExact: '', anchorStart: 'selected text',
    anchorEnd: 'Last words.' }, true), match);
  assert.deepEqual(locate(blocks, {...comment, endBlockId: 'p-1', anchorExact: 'Before'}, true),
    { ...blocks[0], start: 0, end: 6 });
  const note = { id: 'fn-1', text: blocks[2].text };
  assert.equal(locate([...blocks.slice(0, 2), note], {...comment, endBlockId: note.id}), null);
  const shifted = blocks.map(block => ({ ...block, id: 'shifted-' + block.id }));
  const repeated = shifted.map(block => ({ ...block, id: 'repeated-' + block.id }));
  repeated[0].text = 'Different selected text';
  assert.equal(locate([...repeated, ...shifted], comment), null);
  assert.equal(locate([...repeated, ...shifted], {...comment, prefix: 'Before '}).id, shifted[0].id);
  assert.equal(locate([...shifted, ...blocks], comment).id, blocks[0].id);
  const repeatedEndpoints = [{id: 'one', text: 'Target repeated.'}, {id: 'two', text: 'Target again.'}];
  assert.equal(locate(repeatedEndpoints, {blockId: 'one', endBlockId: 'two',
    anchorStart: 'Target', anchorEnd: 'Target'}, true).segments[1].end, 6);
});

test('LaTeX previews render academic structures and escape suggestion and citation text', () => {
  const formulas = [];
  const render = source => renderLatexPreview(source, {
    renderMath: (latex, display) => { formulas.push({latex, display}); return '<span class="fixture-math"></span>'; },
    resolveCitation: key => key === 'known' ? 3 : '<citation>',
  });
  const table = String.raw`\begin{table}[t]
    \centering\caption{Results <sample> with \emph{math}}\label{tab:result}
    \resizebox{\textwidth}{!}{\begin{tabular*}{\textwidth}{lcp{2cm}r}
      \toprule
      \multicolumn{2}{c}{Heading} & More & Last \\
      \cmidrule(lr){1-2}\midrule
      \multirow{2}{*}{Group} & $\begin{matrix} a & b \\ c & d\end{matrix}$ & \textbf{A \& B} & 2 \\
      & 1 & \underline{value} & 3 \\
      \cline{2-4}\bottomrule
    \end{tabular*}}
  \end{table}`;
  assert.ok(hasBlockLatex(table));
  const tableHtml = render(table);
  assert.match(tableHtml, /<caption>Results &lt;sample&gt; with <em>math<\/em><\/caption>/);
  assert.match(tableHtml, /<table class="academic-table">.*<thead>/);
  assert.match(tableHtml, /colspan="2" class="center solid-bottom"/);
  assert.match(tableHtml, /rowspan="2" class="text">Group/);
  assert.match(tableHtml, /<strong>A &amp; B<\/strong>/);
  assert.match(tableHtml, /<td class="metric solid-bottom">3/);
  assert.doesNotMatch(tableHtml, /\\(?:begin|caption|label|cline)/);
  assert.deepEqual(formulas.splice(0), [{latex: String.raw`\begin{matrix} a & b \\ c & d\end{matrix}`, display: false}]);
  assert.match(render(String.raw`\begin{tabularx}{\linewidth}{Xr} A & 1 \\ \hline \end{tabularx}`),
    /<td class="metric solid-bottom">1<\/td>/);
  assert.match(render(String.raw`\centering\resizebox{\textwidth}{!}{\begin{tabular}{l}A\end{tabular}}`),
    /^<div class="latex-preview-table-wrap">.*<td class="text">A<\/td>.*<\/div>$/);

  const algorithm = render(String.raw`\begin{algorithm}[ht]\caption{Find <x>}\label{alg:test}
    \begin{algorithmic}[1]
      \Require $x$ \Ensure $y$
      \FOR{$i$ in $x$}
        \If{$i > 0$} \State \RETURN{$i$} \Comment{<img src=x onerror=alert(1)>}
        \ElsIf{$i < 0$} \State skip \Else \State stop \EndIf
      \ENDFOR
    \end{algorithmic}
  \end{algorithm}
  \paragraph*{Details} \subsection{More}
  \begin{enumerate}\item First\begin{itemize}\item Nested\end{itemize}\item Second\end{enumerate}`);
  assert.match(algorithm, /class="latex-preview-algo-caption">Find &lt;x&gt;/);
  assert.match(algorithm, /--indent:2"><span><strong>return<\/strong>/);
  assert.match(algorithm, /class="latex-preview-algo-comment">&lt;img/);
  assert.match(algorithm, /class="latex-preview-para-lead">Details/);
  assert.match(algorithm, /<h3 class="latex-preview-h3">More/);
  assert.match(algorithm, /<ol[^>]*><li>First<ul[^>]*><li>Nested<\/li><\/ul><\/li><li>Second/);
  assert.doesNotMatch(algorithm, /<img|\\(?:begin|Require|RETURN|Comment)/);
  assert.equal(formulas.splice(0).length, 7);

  render(String.raw`\begin{equation*} x^2 \label{eq:x} \end{equation*}
    \begin{align} a &= b \\ c &= d \end{align}
    \begin{gather*} a \\ b \end{gather*} \[ z \] $$ w $$`);
  assert.deepEqual(formulas.splice(0), [
    {latex: 'x^2', display: true},
    {latex: String.raw`\begin{aligned}a &= b \\ c &= d\end{aligned}`, display: true},
    {latex: String.raw`\begin{gathered}a \\ b\end{gathered}`, display: true},
    {latex: 'z', display: true}, {latex: ' w ', display: true},
  ]);
  assert.equal(render(String.raw`<script> \cite{known,other} \texttt{a\_b} \% \$ \# --`),
    '&lt;script&gt; [3, &lt;citation&gt;] <code>a_b</code> % $ # –');
  assert.equal(renderLatexPreview(String.raw`<b> \paragraph{Title}`, {block: false}), '&lt;b&gt; \\paragraph{Title}');
  assert.equal(hasBlockLatex(String.raw`\textbf{Inline} \\section{Escaped}`), false);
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

test('The current schema requires the flush table, exact active index and valid statuses', async t => {
  const cases = {
    'pre-flush schema': db => db.prepare('DROP TABLE review_flushes').run(),
    'missing active index': db => db.prepare('DROP INDEX review_flushes_active').run(),
    'non-unique active index': db => {
      db.prepare('DROP INDEX review_flushes_active').run();
      db.prepare("CREATE INDEX review_flushes_active ON review_flushes((1)) WHERE status IN ('queued', 'running')").run();
    },
    'missing payload column': db => db.prepare('ALTER TABLE review_flushes DROP COLUMN payload').run(),
    'different status constraint': db => {
      const {sql} = db.prepare("SELECT sql FROM sqlite_master WHERE name='review_flushes'").first();
      db.prepare('DROP TABLE review_flushes').run();
      db.prepare(sql.replace("'running'", "'run ning'")).run();
      db.prepare("CREATE UNIQUE INDEX review_flushes_active ON review_flushes((1)) WHERE status IN ('queued', 'running')").run();
    },
    'invalid status row': db => {
      db.prepare('PRAGMA ignore_check_constraints=ON').run();
      db.prepare("INSERT INTO review_flushes VALUES ('bad','invalid','Owner','now',NULL,NULL,NULL,'','',0,'{}')").run();
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    await t.test(name, async child => {
      const { call, sync, db } = fixture(child, 'none');
      change(db);
      await expect(await call('/api/health'), 503, 'ERR_SCHEMA_UNSUPPORTED');
      await expect(await sync('/api/sync/flushes/claim', { body: {} }), 503, 'ERR_SCHEMA_UNSUPPORTED');
    });
  }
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

test('PATCH /api/auth/me updates display names across none, passcode and accounts modes while preserving actor IDs', async t => {
  await t.test('none mode', async child => {
    const { call } = fixture(child, 'none', { AUTH_DEFAULT_USER: 'Local Author' });
    await expect(await call('/api/auth/me', patch({ username: 'Nobody' })), 401, 'ERR_UNAUTHORIZED');
    await expect(await call('/api/auth/me', { method: 'PATCH', body: { username: 'Agent' },
      headers: { 'X-Sync-Key': 'test-sync-key' } }), 403, 'ERR_FORBIDDEN');
    const session = await expect(await call('/api/auth/guest', { body: {} }));
    await expect(await call('/api/state', { token: session.token }));
    for (const bad of ['', '   ', 'Bad\nName', 'x'.repeat(41)]) {
      await expect(await call('/api/auth/me', patch({ username: bad }, session.token)), 400, 'ERR_USERNAME');
    }
    const renamed = await expect(await call('/api/auth/me', patch({ username: '  Solo Renamed  ' }, session.token)));
    assert.equal(renamed.currentUser, 'Solo Renamed');
    assert.equal(renamed.currentRole, 'owner');
    assert.equal(renamed.currentActorId, session.currentActorId);
    const state = await expect(await call('/api/state', { token: renamed.token }));
    assert.equal(state.currentUser, 'Solo Renamed');
    assert.deepEqual(state.onlineUsers, ['Solo Renamed']);
  });

  await t.test('passcode mode', async child => {
    const { call } = fixture(child, 'passcode', passcodes);
    for (const [role, passcode] of [['owner', passcodes.AUTH_PASSCODE_OWNER],
      ['author', passcodes.AUTH_PASSCODE_AUTHOR], ['reviewer', passcodes.AUTH_PASSCODE_REVIEWER]]) {
      const loginRes = await loginAs(call, { username: `Initial ${role}`, passcode });
      await expect(await call('/api/state', { token: loginRes.token }));
      const note = (await expect(await call('/api/comments', {
        body: anchored('Alpha sentence', { comment: `By ${role}` }), token: loginRes.token,
      }), 201)).comment;
      await expect(await call('/api/auth/me', patch({ username: 'Bad\tName' }, loginRes.token)), 400, 'ERR_USERNAME');
      const renamed = await expect(await call('/api/auth/me', patch({ username: `Renamed ${role}` }, loginRes.token)));
      assert.equal(renamed.currentUser, `Renamed ${role}`);
      assert.equal(renamed.currentRole, role);
      assert.equal(renamed.currentActorId, loginRes.currentActorId);
      const state = await expect(await call('/api/state', { token: renamed.token }));
      assert.ok(state.onlineUsers.includes(`Renamed ${role}`));
      assert.ok(!state.onlineUsers.includes(`Initial ${role}`));
      await expect(await call('/api/comments/' + note.id, patch({ comment: 'Edited after rename' }, renamed.token)));
      await expect(await call('/api/comments/' + note.id, { method: 'DELETE', token: renamed.token }));
    }
  });

  await t.test('accounts mode', async child => {
    const { call } = fixture(child, 'accounts', invites);
    await registerAs(call, {
      username: 'Owner User', email: 'owner@example.test', password: 'fixture-password', inviteCode: invites.AUTH_INVITE_AUTHOR,
    });
    const alice = await registerAs(call, {
      username: 'Alice', email: 'alice@example.test', password: 'fixture-password', inviteCode: invites.AUTH_INVITE_REVIEWER,
    });
    await registerAs(call, {
      username: 'Éditeur', email: 'editeur@example.test', password: 'fixture-password', inviteCode: invites.AUTH_INVITE_REVIEWER,
    });
    const aliceSecondSession = await loginAs(call, { identifier: 'alice@example.test', password: 'fixture-password' });
    await expect(await call('/api/state', { token: alice.token }));
    const aliceNote = (await expect(await call('/api/comments', {
      body: anchored('Beta sentence', { comment: 'Alice note' }), token: alice.token,
    }), 201)).comment;

    for (const bad of ['A', 'Bad\nUser', 'x'.repeat(41)]) {
      await expect(await call('/api/auth/me', patch({ username: bad }, alice.token)), 400, 'ERR_USERNAME');
    }
    await expect(await call('/api/auth/me', patch({ username: 'owner user' }, alice.token)), 409, 'ERR_USER_EXISTS');
    await expect(await call('/api/auth/me', patch({ username: 'éditeur' }, alice.token)), 409, 'ERR_USER_EXISTS');

    const cased = await expect(await call('/api/auth/me', patch({ username: 'alice' }, alice.token)));
    assert.equal(cased.currentUser, 'alice');
    const renamed = await expect(await call('/api/auth/me', patch({ username: 'Alice Renamed' }, cased.token)));
    assert.equal(renamed.currentUser, 'Alice Renamed');
    assert.equal(renamed.currentRole, 'reviewer');
    assert.equal(renamed.currentActorId, alice.currentActorId);
    assert.equal(decodeToken(renamed.token).tv, 1);

    const secondState = await expect(await call('/api/state', { token: aliceSecondSession.token }));
    assert.equal(secondState.currentUser, 'Alice Renamed');
    assert.ok(secondState.onlineUsers.includes('Alice Renamed'));
    assert.ok(!secondState.onlineUsers.includes('Alice'));
    assert.ok(!secondState.onlineUsers.includes('alice'));

    await expect(await call('/api/comments/' + aliceNote.id, patch({ comment: 'Still editable' }, renamed.token)));
    await expect(await call('/api/auth/login', { body: { identifier: 'Alice', password: 'fixture-password' } }), 401, 'ERR_CREDENTIALS');
    const relogin = await loginAs(call, { identifier: 'Alice Renamed', password: 'fixture-password' });
    assert.equal(relogin.currentActorId, alice.currentActorId);
  });

  await t.test('rejects stale epoch on concurrent snapshot import during account rename', async child => {
    const rawDb = openDatabase(':memory:');
    let snapshotToImport = null;
    let triggerImport = false;
    const db = {
      prepare: sql => rawDb.prepare(sql),
      async batch(statements) {
        if (triggerImport && statements.some(s => s.statement?.sourceSQL?.startsWith('UPDATE review_users SET username='))) {
          triggerImport = false;
          await importSnapshot(rawDb, snapshotToImport);
        }
        return rawDb.batch(statements);
      },
      close: () => rawDb.close(),
    };
    const { call, sync } = fixture(child, 'accounts', invites, { db });
    const owner = await registerAs(call, {
      username: 'Alice', email: 'alice@example.test', password: 'fixture-password', inviteCode: invites.AUTH_INVITE_AUTHOR,
    });
    snapshotToImport = await expect(await sync('/api/db/export'));
    triggerImport = true;
    await expect(await call('/api/auth/me', patch({ username: 'Hijacked' }, owner.token)), 401, 'ERR_UNAUTHORIZED');
    const row = rawDb.prepare('SELECT username FROM review_users WHERE id=?').bind(owner.currentActorId).first();
    assert.equal(row.username, 'Alice');
  });

  await t.test('enforces Unicode case-insensitive uniqueness atomically across creation, rename, login and snapshots', async child => {
    const rawDb = openDatabase(':memory:');
    let barrier = null;
    const db = {
      prepare: sql => rawDb.prepare(sql),
      async batch(statements) {
        if (barrier && statements.length === 2 &&
            statements[1].statement?.sourceSQL === 'SELECT id,username FROM review_users') {
          const result = await rawDb.batch(statements);
          barrier.arrived++;
          if (barrier.arrived >= 2) barrier.release.resolve();
          else await barrier.release.promise;
          return result;
        }
        return rawDb.batch(statements);
      },
      close: () => rawDb.close(),
    };
    const { call, sync } = fixture(child, 'accounts', invites, { db });
    const kelvin = '\u212Aate';
    const kate = await registerAs(call, {
      username: 'Kate', email: 'kate@example.test', password: 'fixture-password', inviteCode: invites.AUTH_INVITE_AUTHOR,
    });
    await expect(await call('/api/auth/register', {
      body: { username: kelvin, email: 'k2@example.test', password: 'fixture-password', inviteCode: invites.AUTH_INVITE_REVIEWER },
    }), 409, 'ERR_USER_EXISTS');
    await expect(await call(accountPath, {
      token: kate.token,
      body: { username: kelvin, email: 'k2@example.test', password: 'fixture-password', role: 'reviewer' },
    }), 409, 'ERR_USER_EXISTS');
    const bob = await registerAs(call, {
      username: 'Bob', email: 'bob@example.test', password: 'fixture-password', inviteCode: invites.AUTH_INVITE_REVIEWER,
    });
    await expect(await call('/api/auth/me', patch({ username: kelvin }, bob.token)), 409, 'ERR_USER_EXISTS');
    const kLogin = await loginAs(call, { identifier: kelvin, password: 'fixture-password' });
    assert.equal(kLogin.currentActorId, kate.currentActorId);

    const rev2 = await registerAs(call, {
      username: kelvin + 'Two', email: 'k3@example.test', password: 'fixture-password', inviteCode: invites.AUTH_INVITE_REVIEWER,
    });
    await expect(await call('/api/auth/me', patch({ username: 'KateTwo' }, kate.token)), 409, 'ERR_USER_EXISTS');
    const kRevLogin = await loginAs(call, { identifier: 'katetwo', password: 'fixture-password' });
    assert.equal(kRevLogin.currentActorId, rev2.currentActorId);

    const baseSnap = await expect(await sync('/api/db/export'));

    barrier = { arrived: 0, release: Promise.withResolvers() };
    const concurrentReg = await Promise.all([
      call('/api/auth/register', {
        body: { username: 'Éditeur', email: 'ed1@example.test', password: 'fixture-password', inviteCode: invites.AUTH_INVITE_REVIEWER },
      }),
      call('/api/auth/register', {
        body: { username: 'éditeur', email: 'ed2@example.test', password: 'fixture-password', inviteCode: invites.AUTH_INVITE_REVIEWER },
      }),
    ]);
    barrier = null;
    assert.deepEqual(concurrentReg.map(r => r.status).sort(), [201, 409]);
    await expect(concurrentReg.find(r => r.status === 409), 409, 'ERR_USER_EXISTS');

    barrier = { arrived: 0, release: Promise.withResolvers() };
    const concurrentRename = await Promise.all([
      call('/api/auth/me', patch({ username: 'ÜserRace' }, kate.token)),
      call('/api/auth/me', patch({ username: 'üserrace' }, bob.token)),
    ]);
    barrier = null;
    assert.deepEqual(concurrentRename.map(r => r.status).sort(), [200, 409]);
    await expect(concurrentRename.find(r => r.status === 409), 409, 'ERR_USER_EXISTS');

    // Upgraded workspaces with pre-existing Unicode-equivalent accounts (e.g. Éva and éva) export & restore cleanly
    const legacySnapEnv = fixture(child, 'accounts', invites);
    const destSnapEnv = fixture(child, 'accounts', invites);
    const legacyUsers = [
      ['legacy-1', 'eva1@example.test', 'Éva', baseSnap.users[0].password_hash, 'owner', 1, '2026-01-01T00:00:00.000Z'],
      ['legacy-2', 'eva2@example.test', 'éva', baseSnap.users[0].password_hash, 'reviewer', 1, '2026-01-01T00:00:00.000Z'],
    ];
    for (const row of legacyUsers) {
      legacySnapEnv.db.prepare('INSERT INTO review_users VALUES (?,?,?,?,?,?,?)').bind(...row).run();
    }
    const exportedLegacy = await expect(await legacySnapEnv.sync('/api/db/export'));
    assert.deepEqual(exportedLegacy.users.map(u => u.username), ['Éva', 'éva']);
    await expect(await destSnapEnv.sync('/api/db/import', { body: exportedLegacy }));
    assert.deepEqual(await expect(await destSnapEnv.sync('/api/db/export')), exportedLegacy);
    assert.deepEqual(
      destSnapEnv.db.prepare('SELECT username FROM review_users ORDER BY rowid').all().results.map(r => r.username),
      ['Éva', 'éva'],
    );
    await expect(await destSnapEnv.call('/api/auth/register', {
      body: { username: 'Éva', email: 'new@example.test', password: 'fixture-password', inviteCode: invites.AUTH_INVITE_REVIEWER },
    }), 409, 'ERR_USER_EXISTS');
  });

  await t.test('tracks online presence by actor ID across shared display names and legacy presence tables', async child => {
    const dir = await mkdtemp(join(tmpdir(), 'fineleaf-presence-'));
    child.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'legacy.db');
    const legacy = openDatabase(file);
    legacy.prepare('DROP TABLE review_presence_actors').run();
    legacy.prepare('CREATE TABLE review_presence (username TEXT PRIMARY KEY, seen_at INTEGER NOT NULL)').run();
    legacy.prepare('INSERT INTO review_presence VALUES (?,?)').bind('Stale', Date.now() + 60_000).run();
    legacy.close();

    const handleA = openDatabase(file);
    const handleB = openDatabase(file);
    child.after(() => { handleA.close(); handleB.close(); });
    await touchPresence(handleA, { actorId: 'actor-a', username: 'Alpha' });
    await touchPresence(handleB, { actorId: 'actor-b', username: 'Beta' });
    assert.deepEqual(await listPresence(handleA, { actorId: 'actor-obs', username: 'Observer' }), ['Alpha', 'Beta', 'Observer']);
    assert.equal((await listPresence(handleB)).length, 3);

    handleA.prepare('DROP TABLE review_presence_actors').run();
    const handleC = openDatabase(file);
    const handleD = openDatabase(file);
    child.after(() => { handleC.close(); handleD.close(); });
    await Promise.all([
      touchPresence(handleC, { actorId: 'actor-1', username: 'One' }),
      touchPresence(handleD, { actorId: 'actor-2', username: 'Two' }),
    ]);
    assert.deepEqual(await listPresence(handleC, { actorId: 'actor-2', username: 'Two' }), ['One', 'Two']);

    const { call, db, sync } = fixture(child, 'passcode', passcodes);
    db.prepare('DROP TABLE review_presence_actors').run();
    db.prepare('CREATE TABLE review_presence (username TEXT PRIMARY KEY, seen_at INTEGER NOT NULL)').run();
    db.prepare('INSERT INTO review_presence VALUES (?,?)').bind('Stale', Date.now() + 60_000).run();
    const emptySnapshot = await expect(await sync('/api/db/export'));
    await expect(await sync('/api/db/import', { body: emptySnapshot }));

    const userA = await loginAs(call, { username: 'Same Name', passcode: passcodes.AUTH_PASSCODE_REVIEWER });
    const userB = await loginAs(call, { username: 'Same Name', passcode: passcodes.AUTH_PASSCODE_AUTHOR });
    const observer = await loginAs(call, { username: 'Observer', passcode: passcodes.AUTH_PASSCODE_OWNER });
    for (const u of [userA, userB, observer]) await expect(await call('/api/state', { token: u.token }));
    assert.equal((await expect(await call('/api/health'))).online, 3);

    const renamed = await expect(await call('/api/auth/me', patch({ username: 'Renamed A' }, userA.token)));
    const observerState = await expect(await call('/api/state', { token: observer.token }));
    assert.deepEqual(observerState.onlineUsers, ['Observer', 'Renamed A', 'Same Name']);
    const renamedState = await expect(await call('/api/state', { token: renamed.token }));
    assert.deepEqual(renamedState.onlineUsers, ['Observer', 'Renamed A', 'Same Name']);
    assert.equal((await expect(await call('/api/health'))).online, 3);
  });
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
    await expect(await call(replies + '/' + other.id, patch({ text: 'Moderated reply' }, owner.token)), 403, 'ERR_FORBIDDEN');
    await expect(await call(replies + '/' + other.id, { method: 'DELETE', token: owner.token }));
    await expect(await call(path, patch({ title: 'Moderated title' }, owner.token)), 403, 'ERR_FORBIDDEN');
    await expect(await call(path, patch({ status: 'dismissed', title: 'Moderated title' }, owner.token)), 403, 'ERR_FORBIDDEN');
    await expect(await call(path, patch({ status: 'dismissed' }, owner.token)));
    await expect(await call(replies + '/' + ai.id, patch({ text: 'No AI edit' }, owner.token)), 403, 'ERR_AI_COMMENT');
    await expect(await call(replies + '/' + ai.id, { method: 'DELETE', token: owner.token }), 403, 'ERR_AI_COMMENT');
    await expect(await call(path, { method: 'DELETE', token: owner.token }));
    const ownerThread = await expect(await call('/api/comments', {
      body: anchored('Alpha sentence', { comment: 'Owner thread' }), token: owner.token,
    }), 201);
    const ownerThreadPath = '/api/comments/' + ownerThread.comment.id;
    const ownerReply = await expect(await call(ownerThreadPath + '/replies', {
      body: { text: 'Owner reply' }, token: owner.token,
    }), 201);
    await expect(await call(ownerThreadPath, patch({ title: 'Owner edited' }, owner.token)));
    await expect(await call(ownerThreadPath + '/replies/' + ownerReply.reply.id, patch({ text: 'Owner reply edited' }, owner.token)));
    await expect(await call(ownerThreadPath + '/replies/' + ownerReply.reply.id, { method: 'DELETE', token: owner.token }));
    await expect(await call(ownerThreadPath, { method: 'DELETE', token: owner.token }));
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

test('Comments reserve each block segment and keep their endpoints after paper sync', async t => {
  const original = {...paper, blocks: [
    {id: 'p-1', type: 'paragraph', html: 'Untouched opening. Selected tail.'},
    {id: 'eq-1', type: 'equation', latex: 'x^2', number: '1'},
    {id: 'p-2', type: 'paragraph', html: 'Shared words. Untouched ending.'},
    {id: 'p-3', type: 'paragraph', html: 'Shared words.'},
  ]};
  const { call, sync, db } = fixture(t, 'none', {}, {seedPaper: original});
  const token = await guest(call);
  const create = async (body, status = 201, code) =>
    expect(await call('/api/comments', {body, token}), status, code);
  const inEnding = anchored('Shared words.', {blockId: 'p-2'});
  const {comment: single} = await create({...inEnding, endBlockId: 'p-2'});
  assert.equal(Object.hasOwn(single, 'endBlockId'), false);

  const exact = 'Selected tail.\n$x^2$ (1)\nShared words.';
  const selection = anchored(exact, {endBlockId: 'p-2', anchorExact: exact, suggestion: 'New passage.'});
  assert.equal((await create(selection, 409, 'ERR_OVERLAP')).commentId, single.id);
  await expect(await call('/api/comments/' + single.id, {method: 'DELETE', token}));
  const {comment: span} = await create(selection);
  assert.equal(span.endBlockId, 'p-2');
  assert.equal(span.prefix, 'Untouched opening. ');
  assert.equal(span.suffix, ' Untouched ending.');
  const saved = db.prepare('SELECT payload FROM review_comments WHERE id=?').bind(span.id).first();
  assert.equal(JSON.parse(saved.payload).endBlockId, 'p-2');
  assert.equal((await create(inEnding, 409, 'ERR_OVERLAP')).commentId, span.id);
  assert.equal((await create(anchored('$x^2$', {blockId: 'eq-1', anchorExact: '$x^2$'}), 409, 'ERR_OVERLAP')).commentId, span.id);
  const {comment: adjacent} = await create(anchored('Untouched ending.', {blockId: 'p-2'}));
  const {comment: duplicate} = await create(anchored('Shared words.', {blockId: 'p-3'}));

  const changed = {...original, blocks: original.blocks.slice(0, 3).map((block, index) => ({
    ...block, id: 'new-' + index,
  }))};
  const result = await expect(await sync('/api/sync/paper', {body: {paper_data: changed}}));
  assert.deepEqual(result.orphaned, [duplicate.id]);
  const synced = await expect(await call('/api/comments/' + span.id, {token}));
  assert.equal(synced.comment.blockId, 'new-0');
  assert.equal(synced.comment.endBlockId, 'new-2');
  assert.equal(synced.comment.anchorExact, exact);
  assert.equal(synced.comment.anchorStatus, 'anchored');
  const {comment: movedAdjacent} = await expect(await call('/api/comments/' + adjacent.id, {token}));
  assert.equal(movedAdjacent.blockId, 'new-2');
  assert.equal(Object.hasOwn(movedAdjacent, 'endBlockId'), false);
});

test('Comment sync can add and clear a multi-block endpoint', async t => {
  const { sync } = fixture(t, 'none');
  const update = async fields => expect(await sync('/api/sync/comments', {body: {comments: [{id: 'ai-span', ...fields}]}}));
  await update(anchored('Gamma survives.', {anchorExact: 'Gamma survives.'}));
  await update({endBlockId: 'p-2', anchorExact: 'Gamma survives.\nAnother paragraph.'});
  assert.equal((await expect(await sync('/api/state'))).comments[0].endBlockId, 'p-2');
  await update({endBlockId: '', anchorExact: 'Gamma survives.'});
  const single = (await expect(await sync('/api/state'))).comments[0];
  assert.equal(Object.hasOwn(single, 'endBlockId'), false);
  assert.equal(single.anchorStatus, 'anchored');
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

test('Flush creation snapshots actionable threads and only a human owner can queue or cancel', async t => {
  const { call, sync, db } = fixture(t, 'passcode', passcodes);
  const endpoint = '/api/flushes', claim = '/api/sync/flushes/claim';
  const token = async (username, passcode) => (await loginAs(call, { username, passcode })).token;
  const [owner, author, reviewer] = await Promise.all([
    token('Owner', passcodes.AUTH_PASSCODE_OWNER), token('Author', passcodes.AUTH_PASSCODE_AUTHOR),
    token('Reviewer', passcodes.AUTH_PASSCODE_REVIEWER),
  ]);
  const ownerCall = (path, options) => call(path, { token: owner, ...options });
  await expect(await call(endpoint), 401, 'ERR_UNAUTHORIZED');
  await expect(await ownerCall(endpoint, { body: {} }), 400, 'ERR_NOTHING_TO_FLUSH');
  for (const note of [42, null, 'Bad\nnote', 'x'.repeat(2001)]) {
    await expect(await ownerCall(endpoint, { body: { note } }), 400, 'ERR_FLUSH_NOTE');
  }
  await expect(await sync(endpoint, { body: { note: 'Forbidden' } }), 403, 'ERR_FORBIDDEN');
  await expect(await sync(endpoint + '/missing', { method: 'DELETE' }), 403, 'ERR_FORBIDDEN');
  await expect(await ownerCall(endpoint + '/missing', { method: 'DELETE' }), 404, 'ERR_FLUSH_NOT_FOUND');

  await expect(await sync('/api/sync/comments', { body: { comments: [
    { id: 'accept-me', ...anchored('Alpha sentence', { suggestion: 'Accepted replacement' }) },
    { id: 'open-one', ...anchored('Beta sentence') },
    { id: 'ignore-me', ...anchored('Gamma survives') },
    { id: 'archived', blockId: 'p-2', comment: 'Already applied' },
  ] } }));
  await expect(await call('/api/comments/accept-me', patch({ status: 'accepted' }, author)));
  await expect(await call('/api/comments/ignore-me', patch({ status: 'dismissed' }, author)));
  db.prepare("UPDATE review_comments SET archived=1 WHERE id='archived'").run();
  const { version } = await expect(await ownerCall('/api/state'));
  const { flush } = await expect(await ownerCall(endpoint, { body: { note: '  Owner instruction  ' } }), 201);
  assert.equal(flush.status, 'queued');
  assert.equal(flush.requestedBy, 'Owner');
  assert.equal(flush.note, 'Owner instruction');
  assert.equal(flush.baseVersion, version);
  assert.deepEqual(flush.payload, { acceptedThreadIds: ['accept-me'], openThreadIds: ['open-one'] });
  assert.equal(flush.claimedAt, null);
  const cancel = endpoint + '/' + flush.id;
  const finish = '/api/sync/flushes/' + flush.id + '/complete';
  for (const user of [author, reviewer]) {
    await expect(await call(endpoint, { token: user, body: { note: 'Forbidden' } }), 403, 'ERR_FORBIDDEN');
    await expect(await call(cancel, { token: user, method: 'DELETE' }), 403, 'ERR_FORBIDDEN');
    await expect(await call(claim, { token: user, body: {} }), 403, 'ERR_FORBIDDEN');
    await expect(await call(finish, { token: user, body: { status: 'completed' } }), 403, 'ERR_FORBIDDEN');
    const { activeFlush, lastFlush } = await expect(await call('/api/state', { token: user }));
    assert.equal(lastFlush, null);
    assert.equal(activeFlush.id, flush.id);
    assert.equal(activeFlush.status, 'queued');
    assert.equal('note' in activeFlush || 'payload' in activeFlush || 'summary' in activeFlush, false);
    assert.deepEqual((await expect(await call(endpoint, { token: user }))).flushes, [activeFlush]);
  }
  await expect(await ownerCall(finish, { body: { status: 'completed' } }), 409, 'ERR_FLUSH_NOT_RUNNING');
  await expect(await ownerCall(cancel, { method: 'DELETE' }));
  await expect(await ownerCall(cancel, { method: 'DELETE' }), 404, 'ERR_FLUSH_NOT_FOUND');
  assert.deepEqual(await expect(await sync(claim, { body: {} })), { ok: true, flush: null });
  const { entries } = await expect(await sync('/api/history'));
  assert.deepEqual(entries.filter(entry => entry.flushId === flush.id).map(entry => entry.action),
    ['cancel_flush', 'create_flush']);
});

test('Concurrent queue and claim requests produce one winner and audit each valid transition once', async t => {
  const { call, sync } = fixture(t, 'none');
  const token = await guest(call);
  const enqueue = () => call('/api/flushes', { token, body: { note: 'Please publish the paper' } });
  const claim = '/api/sync/flushes/claim';
  const queued = await Promise.all(Array.from({ length: 12 }, enqueue));
  assert.equal(queued.filter(response => response.status === 201).length, 1);
  for (const response of queued.filter(response => response.status !== 201)) {
    await expect(response, 409, 'ERR_FLUSH_ACTIVE');
  }
  const { flush } = await expect(queued.find(response => response.status === 201), 201);
  const claims = await Promise.all(Array.from({ length: 12 }, async (_, i) =>
    (await expect(await (i % 2 ? sync(claim, { body: {} }) : call(claim, { body: {}, token })))).flush));
  const [running] = claims.filter(Boolean);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(running.id, flush.id);
  assert.equal(running.status, 'running');
  assert.ok(['Fixture Agent', 'Local Author'].includes(running.claimedBy));
  await expect(await enqueue(), 409, 'ERR_FLUSH_ACTIVE');
  await expect(await call('/api/flushes/' + flush.id, { method: 'DELETE', token }), 409, 'ERR_FLUSH_NOT_QUEUED');
  const finish = '/api/sync/flushes/' + flush.id + '/complete';
  await expect(await sync(finish, { body: { status: 'queued' } }), 400, 'ERR_FLUSH_STATUS');
  await expect(await sync(finish, { body: { status: 'completed', summary: 'a'.repeat(1001) } }), 400, 'ERR_FLUSH_SUMMARY');
  await expect(await sync(finish, { body: { status: 'completed', claimedAt: '2020-01-01T00:00:00.000Z' } }),
    409, 'ERR_FLUSH_NOT_RUNNING');
  const completions = await Promise.all([sync(finish, { body: { status: 'completed', summary: ' Published ',
    claimedAt: running.claimedAt } }), sync(finish, { body: { status: 'completed', summary: ' Published ' } })]);
  assert.equal(completions.filter(response => response.status === 200).length, 1);
  const completed = (await expect(completions.find(response => response.status === 200))).flush;
  await expect(completions.find(response => response.status !== 200), 409, 'ERR_FLUSH_NOT_RUNNING');
  assert.equal(completed.summary, 'Published');
  assert.ok(completed.finishedAt);
  const state = await expect(await sync('/api/state'));
  assert.equal(state.activeFlush, null);
  assert.deepEqual(state.lastFlush, completed);
  await expect(await call('/api/flushes/' + flush.id, { method: 'DELETE', token }), 409, 'ERR_FLUSH_NOT_QUEUED');
  await expect(await sync('/api/sync/flushes/missing/complete', { body: { status: 'failed' } }), 404, 'ERR_FLUSH_NOT_FOUND');

  const next = (await expect(await enqueue(), 201)).flush;
  await expect(await call(claim, { body: {}, token }));
  const failed = (await expect(await call('/api/sync/flushes/' + next.id + '/complete', {
    body: { status: 'failed', summary: 'The compiler reported an error' }, token,
  }))).flush;
  assert.equal(failed.status, 'failed');
  assert.deepEqual((await expect(await sync('/api/flushes'))).flushes, [failed, completed]);
  const { entries } = await expect(await sync('/api/history'));
  assert.deepEqual(entries.map(entry => entry.action),
    ['fail_flush', 'claim_flush', 'create_flush', 'complete_flush', 'claim_flush', 'create_flush']);
});

test('Retrying a lost claim response returns the same running flush without another audit entry', async t => {
  const { call, sync } = fixture(t, 'none');
  const token = await guest(call);
  const { flush } = await expect(await call('/api/flushes', { token, body: { note: 'Publish' } }), 201);
  const claim = '/api/sync/flushes/claim';
  const attempt = crypto.randomUUID();
  const first = await expect(await sync(claim, { body: { attempt } }));
  assert.equal(first.flush.id, flush.id);
  assert.deepEqual(await expect(await sync(claim, { body: { attempt } })), first);
  assert.deepEqual(await expect(await sync(claim, { headers: { 'X-Sync-Actor': 'Renamed Agent' }, body: { attempt } })), first);
  assert.deepEqual(await expect(await call(claim, { token, body: { attempt } })), first);
  assert.equal((await expect(await sync(claim, { body: { attempt: crypto.randomUUID() } }))).flush, null);
  assert.equal((await expect(await sync('/api/history'))).entries.filter(e => e.action === 'claim_flush').length, 1);

  const demoState = { version: 0, comments: [], history: [], flushes: [] };
  const owner = { username: 'Original Owner', role: 'owner', actorId: 'demo' };
  await expect(demoFlush(demoState, 'POST', '/api/flushes', owner, { note: 'Demo publish' }), 201);
  const demoAttempt = crypto.randomUUID();
  const demoFirst = await expect(demoFlush(demoState, 'POST', claim, owner, { attempt: demoAttempt }));
  assert.equal(demoFirst.flush.status, 'running');
  demoState.history = Array.from({ length: 200 }, (_, i) => ({ action: 'create_comment', index: i }));
  assert.deepEqual(await expect(demoFlush(demoState, 'POST', claim, { ...owner, username: 'Renamed Owner' },
    { attempt: demoAttempt })), demoFirst);
  assert.equal((await expect(demoFlush(demoState, 'POST', claim, owner,
    { attempt: crypto.randomUUID() }))).flush, null);
  assert.equal(demoState.history.filter(e => e.action === 'claim_flush').length, 0);
  await expect(demoFlush(demoState, 'POST', '/api/sync/flushes/' + demoFirst.flush.id + '/complete',
    owner, { status: 'completed', claimedAt: demoFirst.flush.claimedAt }));
  assert.equal((await expect(demoFlush(demoState, 'POST', claim, owner, { attempt: demoAttempt }))).flush, null);
});

test('Flush snapshots round-trip queued and terminal work and release imported running claims', async t => {
  const source = fixture(t, 'none'), dest = fixture(t, 'none');
  const token = await guest(source.call);
  const queue = () => source.call('/api/flushes', { token, body: { note: 'Keep this request' } }).then(r => expect(r, 201));
  const claim = () => source.sync('/api/sync/flushes/claim', { body: {} }).then(r => expect(r));
  const exportFrom = workspace => workspace.sync('/api/db/export').then(r => expect(r));
  const restore = (snapshot, status, code) => dest.sync('/api/db/import', { body: snapshot }).then(r => expect(r, status, code));
  const first = (await queue()).flush;
  await claim();
  await expect(await source.sync('/api/sync/flushes/' + first.id + '/complete', { body: { status: 'completed' } }));
  const second = (await queue()).flush;
  const queued = await exportFrom(source);
  await restore(queued);
  assert.deepEqual(await exportFrom(dest), queued);

  const invalidFlushes = [
    undefined, [{ ...queued.flushes[1], status: 'other' }],
    [{ ...queued.flushes[1], payload: { acceptedThreadIds: ['same'], openThreadIds: ['same'] } }],
    [{ ...queued.flushes[1], payload: { ...second.payload, unexpected: true } }],
    [{ ...queued.flushes[1], base_version: queued.revision + 1 }],
    [{ ...queued.flushes[1], requested_at: 'yesterday' }],
    [{ ...queued.flushes[1], claimed_at: second.requestedAt }],
    [{ ...queued.flushes[1], note: ' ' }],
    [{ ...queued.flushes[1], claimed_by: 'Stray claim' }],
    [{ ...queued.flushes[1], extra: true }],
    [queued.flushes[1], { ...queued.flushes[1], id: 'second-active' }],
  ];
  for (const flushes of invalidFlushes) {
    await restore({ ...queued, flushes }, 400, 'ERR_SNAPSHOT');
    assert.deepEqual(await exportFrom(dest), queued);
  }

  await claim();
  const running = await exportFrom(source);
  await restore(running);
  const restored = await exportFrom(dest);
  assert.deepEqual(restored.flushes[0], running.flushes[0]);
  assert.equal(restored.flushes[1].id, second.id);
  assert.equal(restored.flushes[1].status, 'failed');
  assert.ok(restored.flushes[1].finished_at);
  assert.equal((await expect(await dest.sync('/api/state'))).activeFlush, null);
  const destToken = await guest(dest.call);
  await expect(await dest.call('/api/flushes', { token: destToken, body: { note: 'Ready for new work' } }), 201);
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
  assert.equal(snapshot.schemaVersion, 2);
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
        '<tbody><tr class="group-divider"><th scope="row">B</th><td>2</td></tr></tbody>' +
        '<tfoot><tr><td colspan="2">Table footer note</td></tr></tfoot></table>' },
    { id: 'references', type: 'references', anchor: 'references', section: '', subsection: '' },
    { id: 'appendix', type: 'section', title: 'Appendix', plain_title: 'Appendix', number: '', anchor: 'appendix' },
  ], references: [{ num: 1, key: 'example', text: 'A reference.' }] };
  const blocks = paperBlocks(doc);
  assert.equal(blocks.length, 7);
  assert.match(blocks[3].text, /Table footer note/);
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
  for (const path of ['anchors.mjs', 'latex-preview.mjs']) {
    const asset = await worker.fetch(new Request('https://worker.test/' + path), env);
    assert.equal(asset.status, 200);
    assert.equal(await asset.text(), await readFile(new URL('../public/' + path, import.meta.url), 'utf8'));
  }
  for (const path of ['core/roles.mjs', 'core/roles.json']) {
    const module = await worker.fetch(new Request('https://worker.test/' + path), env);
    assert.equal(module.status, 200);
    assert.equal(await module.text(), await readFile(new URL('../src/' + path, import.meta.url), 'utf8'));
  }
  assert.equal((await expect(await worker.fetch(new Request('https://worker.test/api/config'), env))).authMode, 'none');
  const { token } = await expect(await worker.fetch(new Request('https://worker.test/api/auth/guest', {
    method: 'POST',
  }), env));
  const { flush } = await expect(await worker.fetch(new Request('https://worker.test/api/flushes', {
    method: 'POST', body: JSON.stringify({ note: 'Worker flush' }), headers: { Authorization: 'Bearer ' + token },
  }), env), 201);
  assert.equal(flush.status, 'queued');
});

test('An up-to-date poll returns presence and Flush state and omits the thread snapshot', async t => {
  const {call, sync} = fixture(t, 'none');
  const token = await guest(call);
  const state = await expect(await call('/api/state', {token}));
  const headers = {'X-Fineleaf-Known-State': state.epoch + ':' + state.version};
  const poll = () => call('/api/state', {token, headers}).then(response => expect(response));
  const current = await poll();
  assert.equal(current.comments, undefined);
  assert.deepEqual(current.onlineUsers, ['Local Author']);
  assert.equal(current.activeFlush, null);
  const snapshot = await expect(await sync('/api/db/export'));
  const {comment} = await expect(await call('/api/comments', {token, body: anchored('Alpha sentence')}), 201);
  assert.equal((await poll()).comments[0].id, comment.id);
  await expect(await sync('/api/db/import', {body: snapshot}));
  const restored = await poll();
  assert.equal(restored.version, state.version);
  assert.notEqual(restored.epoch, state.epoch);
  assert.deepEqual(restored.comments, []);
});
