import { InputError, json, readBody, sha256 } from './core/http.mjs';
import { demoFlush, isActiveFlush } from './core/flushes.mjs';
import { mutate } from './core/mutate.mjs';
import { paperBlocks } from './core/paper.mjs';
import { identity } from './core/roles.mjs';
import { checkOverlap } from './core/sync.mjs';

const storageKey = 'fineleaf_demo_state_v2';
const defaultUser = 'You';
const demoUser = username => ({username, role:'owner', actorId:'demo'});

async function asset(path, options) {
  const response = await fetch(new URL(path, import.meta.url), options);
  if (!response.ok) throw new InputError('ERR_NETWORK', 'Could not load the demo asset', response.status);
  return response;
}

async function loadSeed() {
  const text = await (await asset('./demo_threads.json', {cache: 'reload'})).text();
  const seedHash = await sha256(text);
  const { version, comments, history = [] } = JSON.parse(text);
  return { version, comments, history, flushes: [], username: defaultUser, seedHash };
}

let seed;
let paperPromise;
let pdfMapPromise;
let pdfPromise;
const getPaper = () => paperPromise ??= asset('./paper_data.json').then(async response => {
  const source = await response.text();
  return { source, paper: JSON.parse(source), hash: await sha256(source) };
});

async function readState() {
  const currentSeed = await (seed ??= loadSeed());
  const stored = localStorage.getItem(storageKey);
  if (stored) {
    try {
      const state = JSON.parse(stored);
      if (state?.seedHash === currentSeed.seedHash && Number.isSafeInteger(state.version) && Array.isArray(state.comments) &&
          Array.isArray(state.history) && Array.isArray(state.flushes) && typeof state.username === 'string') return state;
    } catch {}
  }
  const fresh = structuredClone(currentSeed);
  saveState(fresh);
  return fresh;
}

function saveState(state) {
  localStorage.setItem(storageKey, JSON.stringify(state));
}

function serialize(work) {
  return navigator.locks ? navigator.locks.request(storageKey, work) : work();
}

export async function resetDemo() {
  return serialize(async () => {
    seed = loadSeed();
    const initial = structuredClone(await seed);
    localStorage.removeItem(storageKey);
    saveState(initial);
    return initial;
  });
}

export function fetchPdfMap() {
  return pdfMapPromise ??= asset('./pdf_map.json').then(response => response.json());
}

export async function fetchPdfBytes(hash) {
  const map = await fetchPdfMap();
  if (hash && hash !== map.hash) throw new InputError('ERR_PDF_VERSION', 'The PDF has been updated', 409);
  pdfPromise ??= asset('./paper.pdf').then(response => response.arrayBuffer());
  // PDF.js transfers the buffer to its worker.
  return (await pdfPromise).slice(0);
}

async function handle(request, pathname) {
  const { method } = request;
  const { source, paper, hash } = await getPaper();
  if (pathname === '/api/config' && method === 'GET') {
    return json({ok: true, appName: 'Fineleaf', authMode: 'none', allowSignup: false, inviteRequired: false,
      defaultUser, defaultLang: 'en', paperTitle: paper.title});
  }
  if (['/api/auth/guest', '/api/auth/login'].includes(pathname) && method === 'POST') {
    const body = request.body ? await readBody(request, 8192) : {};
    return serialize(async () => {
      const state = await readState();
      const username = typeof body.username === 'string' ? body.username.trim().slice(0, 40) : '';
      if (/[\p{Cc}]/u.test(username)) throw new InputError('ERR_USERNAME', 'Invalid display name');
      state.username = username || state.username;
      saveState(state);
      return json({ok: true, token: 'demo', tokenType: 'Bearer', ...identity(demoUser(state.username)), authMode: 'none'});
    });
  }
  if (pathname === '/api/auth/register' && method === 'POST') {
    throw new InputError('ERR_AUTH_MODE', 'Account registration is unavailable', 404);
  }
  if (pathname === '/api/paper' && method === 'GET') {
    return new Response(source, {headers: {'Content-Type': 'application/json', 'X-Paper-Hash': hash}});
  }
  if (method === 'GET' && pathname === '/api/admin/share-links') return json({ok: true, links: []});
  if (['GET', 'HEAD'].includes(method)) {
    if (pathname === '/api/pdf/map') return method === 'GET' ? json(await fetchPdfMap()) : new Response();
    if (pathname === '/api/pdf') {
      const version = new URL(request.url).searchParams.get('v');
      const bytes = await fetchPdfBytes(version);
      return new Response(method === 'GET' ? bytes : null, {headers: {'Content-Type': 'application/pdf'}});
    }
  }
  const read = method === 'GET';
  const work = async () => {
    const state = await readState();
    const user = demoUser(state.username);
    if (read && ['/api/state', '/api/comments'].includes(pathname)) {
      return json({ok: true, version: state.version, paperHash: hash, comments: state.comments,
        activeFlush: state.flushes.find(isActiveFlush) ?? null,
        lastFlush: state.flushes.find(flush => !isActiveFlush(flush)) ?? null,
        onlineUsers: [...new Set([state.username, 'Alice', 'Bob'])], ...identity(user)});
    }
    if (read && pathname === '/api/history') return json({ok: true, entries: state.history});
    if (/^\/api\/(sync\/)?flushes(?:\/|$)/.test(pathname)) {
      const body = method === 'POST' && request.body ? await readBody(request, 16_384) : {};
      const result = demoFlush(state, method, pathname, user, body);
      if (result) {
        if (!read) saveState(state);
        return result;
      }
    }
    if (!/^\/api\/comments(?:\/|$)/.test(pathname)) throw new InputError('ERR_ROUTE', 'Unknown API endpoint', 404);

    const body = ['POST', 'PATCH'].includes(method) ? await readBody(request, 1_500_000) : {};
    const before = structuredClone(state.comments);
    const result = mutate({method, pathname, body, user, state});
    const item = result.data.comment;
    const creating = method === 'POST' && pathname === '/api/comments';
    const restoring = method === 'PATCH' && ['open', 'accepted'].includes(body.status) &&
      before.find(comment => comment.id === item?.id)?.status === 'dismissed';
    if (creating || (restoring && item.anchorStatus !== 'orphaned')) checkOverlap(paperBlocks(paper), item, before);
    if (result.entries.length) {
      state.version++;
      state.history = [...result.entries.reverse(), ...state.history].slice(0, 200);
      saveState(state);
    }
    return json({ok: true, ...result.data, version: state.version}, result.status ?? 200);
  };
  return read ? work() : serialize(work);
}

export async function demoFetch(url, options) {
  try {
    const base = new URL('./', import.meta.url);
    const request = new Request(new URL(url, base), options);
    const pathname = '/' + new URL(request.url).pathname.slice(base.pathname.length);
    return await handle(request, pathname);
  } catch (error) {
    if (error instanceof InputError) {
      return json({ok: false, code: error.code, error: error.message, ...error.details}, error.status);
    }
    if (error instanceof URIError) return json({ok: false, code: 'ERR_URL'}, 400);
    throw error;
  }
}
