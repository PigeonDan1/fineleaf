import { adminUsers, authenticate, login, publicSettings, requireCurrentSchema, settings, shareLinks, updateProfile } from './auth.mjs';
import { flushRoute } from './flushes.mjs';
import { InputError, fail, json, readBody, sha256 } from './http.mjs';
import { mutate } from './mutate.mjs';
import { emptyPaper, paperBlocks } from './paper.mjs';
import { preparePdf, servePdf } from './pdf.mjs';
import { canManageWorkspace, identity } from './roles.mjs';
import { changeRows, commit, exportSnapshot, importSnapshot, initialize, listPresence, readAnchorContext, readState, readThread } from './store.mjs';
import { checkOverlap, syncComments, syncPaper } from './sync.mjs';

const authActions = new Map([
  ['/api/auth/login', 'login'], ['/api/auth/guest', 'guest'], ['/api/auth/register', 'register'],
]);

export function createApp({ seedPaper, seedComments = [], staticAsset = () => null } = {}) {
  if (seedComments?.comments) seedComments = seedComments.comments;
  if (!Array.isArray(seedComments)) throw new TypeError("Expected an array of seed comments");
  return {
    async fetch(request, env) {
      try {
        return await handle(request, env);
      } catch (error) {
        if (error instanceof InputError) return json({ ok: false, code: error.code, error: error.message, ...error.details }, error.status);
        if (error instanceof URIError) return json({ ok: false, code: 'ERR_URL', error: 'Invalid URL' }, 400);
        console.error(error);
        return json({ ok: false, code: 'ERR_INTERNAL', error: 'Internal server error' }, 500);
      }
    },
  };

  async function handle(request, env) {
    const { pathname } = new URL(request.url);
    const { method } = request;
    if (!pathname.startsWith('/api/') && pathname !== '/paper_data.json') {
      if (!['GET', 'HEAD'].includes(method)) fail('ERR_METHOD', 'Method not allowed', 405);
      return await staticAsset(pathname, request, env) ?? new Response('Not found', { status: 404 });
    }
    const db = env.DB;
    await requireCurrentSchema(db);
    await initialize(db, seedPaper, seedComments);
    if (method === 'GET' && pathname === '/api/health') {
      const counts = await db.prepare(`SELECT COUNT(*) AS comments, COUNT(*) FILTER (
        WHERE json_extract(payload,'$.anchorStatus')='orphaned') AS orphaned FROM review_comments WHERE archived=0`).first();
      return json({ ok: true, ...counts, online: (await listPresence(db)).length });
    }
    const config = await settings(env);
    if (method === 'GET' && pathname === '/api/config') {
      const paper = await db.prepare(`SELECT document->>'$.title' AS title,
        document->>'$.defaultLang' AS lang FROM review_paper WHERE id=1`).first();
      return json({ ok: true, appName: 'Fineleaf', ...publicSettings(config),
        defaultLang: paper?.lang || env.FINELEAF_DEFAULT_LANG || 'en',
        paperTitle: paper?.title ?? seedPaper?.title ?? '' });
    }
    const action = authActions.get(pathname);
    if (method === 'POST' && action) {
      const body = config.authMode === 'none' && !request.body ? {} : await readBody(request, 8192);
      return json(await login(env, config, body, action, request), action === 'register' ? 201 : 200);
    }

    const user = await authenticate(request, env, config);
    if (!user) fail('ERR_UNAUTHORIZED', 'Sign in to continue', 401);
    if (method === 'PATCH' && pathname === '/api/auth/me') {
      const body = await readBody(request, 8192);
      return json(await updateProfile(env, config, user, body));
    }
    if (/^\/api\/(admin|db|sync)\//.test(pathname) && !canManageWorkspace(user.role)) {
      fail('ERR_FORBIDDEN', 'Workspace owner access is required', 403);
    }
    const flush = await flushRoute(db, request, pathname, user);
    if (flush) return flush;
    if (method === 'GET' && pathname === '/api/admin/share-links') {
      if (user.sync) fail('ERR_FORBIDDEN', 'Sign in as the workspace owner to view share links', 403);
      return json(shareLinks(config));
    }
    const accountRoute = pathname.match(/^\/api\/admin\/users(?:\/([^/]+))?$/);
    if (accountRoute) {
      const id = accountRoute[1] && decodeURIComponent(accountRoute[1]);
      const body = ['POST', 'PATCH'].includes(method) ? await readBody(request, 8192) : {};
      return json(await adminUsers(db, method, id, body, user));
    }
    if (method === 'GET' && pathname === '/api/db/export') return json(await exportSnapshot(db));
    if (method === 'POST' && pathname === '/api/db/import') {
      const body = await readBody(request, 32 * 1024 * 1024);
      return json({ ok: true, ...await importSnapshot(db, body.snapshot ?? body) });
    }
    if (['GET', 'HEAD'].includes(method) && ['/api/pdf', '/api/pdf/map'].includes(pathname)) {
      return servePdf(db, request, pathname.endsWith('/map'));
    }
    if (method === 'GET' && ['/api/paper', '/paper_data.json'].includes(pathname)) {
      const row = await db.prepare('SELECT document,hash FROM review_paper WHERE id=1').first();
      const document = row?.document ?? JSON.stringify(emptyPaper);
      return new Response(document, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
        'X-Paper-Hash': row?.hash ?? await sha256(document) } });
    }
    if (method === 'GET' && ['/api/state', '/api/comments'].includes(pathname)) {
      const [state, onlineUsers] = await Promise.all([
        readState(db, {flushDetails: canManageWorkspace(user.role),
          knownState: pathname === '/api/state' && request.headers.get('X-Fineleaf-Known-State')}), listPresence(db, user),
      ]);
      const { version, epoch, paperHash, comments, activeFlush, lastFlush } = state;
      return json({ ok: true, version, epoch, paperHash, comments, activeFlush, lastFlush, onlineUsers, ...identity(user) });
    }
    if (method === 'GET' && pathname === '/api/history') {
      const { results } = await db.prepare('SELECT entry FROM review_audit ORDER BY id DESC LIMIT 200').all();
      return json({ ok: true, entries: results.map(row => JSON.parse(row.entry)) });
    }

    const syncing = method === 'POST' && ['/api/sync/paper', '/api/sync/comments', '/api/sync/pdf'].includes(pathname);
    const threadId = pathname.match(/^\/api\/comments\/([^/]+)(?:\/|$)/)?.[1];
    const creating = method === 'POST' && pathname === '/api/comments';
    if (!syncing && !threadId && !creating) fail('ERR_ROUTE', 'Unknown API endpoint', 404);
    const limit = pathname === '/api/sync/pdf' ? 24 * 1024 * 1024 : 1_500_000;
    const body = ['POST', 'PATCH'].includes(method) ? await readBody(request, limit) : {};
    const activating = method === 'PATCH' && /^\/api\/comments\/[^/]+$/.test(pathname) &&
      ['open', 'accepted'].includes(body.status);

    for (let attempt = 0; attempt < 5; attempt++) {
      const state = creating ? {comments: []} : threadId ? await readThread(db, decodeURIComponent(threadId))
        : await readState(db, {includePaper: true});
      const before = structuredClone(state.comments);
      let result;
      if (syncing) {
        if (pathname === '/api/sync/pdf') {
          result = await preparePdf(db, body, state);
          result.entries = [{ ts: new Date().toISOString(), actor: { type: 'user', name: user.username },
            action: 'sync_pdf', title: 'PDF updated', hash: result.data.hash }];
        } else {
          const sync = pathname === '/api/sync/paper' ? syncPaper : syncComments;
          result = await sync(db, state, body, state.document ? JSON.parse(state.document) : emptyPaper, user);
        }
      } else {
        result = mutate({ method, pathname, body, user, state });
        const item = result.data.comment;
        const restoring = activating && before.find(c => c.id === item?.id)?.status === 'dismissed';
        if (creating || (restoring && item.anchorStatus !== 'orphaned')) {
          const context = await readAnchorContext(db, item);
          if (creating) Object.assign(state, {version: context.version, epoch: context.epoch});
          else if (context.version !== state.version || context.epoch !== state.epoch) continue;
          const paper = context.document ? JSON.parse(context.document) : emptyPaper;
          checkOverlap(paperBlocks(paper), item, context.anchors);
        }
      }
      const writes = [...changeRows(db, before, state.comments), ...result.statements];
      if (!writes.length && !result.entries.length) return json({ ok: true, ...result.data, version: state.version });
      if (await commit(db, state, writes, result.entries)) {
        return json({ ok: true, ...result.data, version: state.version + 1 }, result.status ?? 200);
      }
    }
    fail('ERR_REVISION_CONFLICT', 'Reviews changed concurrently. Try again.', 409);
  }
}

export default createApp();
