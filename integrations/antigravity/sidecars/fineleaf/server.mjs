/**
 * Antigravity Sidecar UI host for Fineleaf.
 *
 * Serves upstream `src/core/` and `public/` directly without modifying them on:
 *   1) 127.0.0.1:${ANTIGRAVITY_SIDECAR_WEB_PORT}  (Antigravity Aux Pane gateway)
 *   2) 127.0.0.1:${FINELEAF_CLI_PORT:-PORT:-3456} (optional local CLI sync bridge)
 * sharing a single SQLite connection and app instance.
 *
 * Configuration resolution order (zero hardcoded paths):
 *   1. Environment variables: FINELEAF_DIR, FINELEAF_CLI_PORT, FINELEAF_PRELOAD_PATH
 *   2. ./config.local.json (next to server.mjs)
 *   3. ${ANTIGRAVITY_EXECUTABLE_DATA_DIR}/config.json
 *   4. ${XDG_CONFIG_HOME:-~/.config}/fineleaf-antigravity/config.json
 *   5. Enclosing Fineleaf repository root (../../../../ from this file)
 */
import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SIDECAR_DIR = dirname(realpathSync(fileURLToPath(import.meta.url)));
const ENCLOSING_REPO_ROOT = resolve(SIDECAR_DIR, '../../../..');
const DEBUG = process.env.FINELEAF_SIDECAR_DEBUG === '1';

function readJsonSafe(path) {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  } catch {
    return null;
  }
}

function isFineleafRoot(dir) {
  return Boolean(dir && existsSync(join(dir, 'src', 'core', 'app.mjs')) && existsSync(join(dir, 'public', 'app.js')));
}

function loadConfig() {
  const candidates = [
    join(SIDECAR_DIR, 'config.local.json'),
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
      ? join(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, 'config.json')
      : null,
    join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'fineleaf-antigravity', 'config.json'),
  ].filter(Boolean);

  const merged = {};
  for (const cfgPath of candidates.reverse()) {
    const data = readJsonSafe(cfgPath);
    if (data && typeof data === 'object') Object.assign(merged, data);
  }
  const detectedRoot = isFineleafRoot(ENCLOSING_REPO_ROOT) ? ENCLOSING_REPO_ROOT : '';
  return {
    fineleafDir: process.env.FINELEAF_DIR || merged.fineleafDir || detectedRoot,
    cliPort: process.env.FINELEAF_CLI_PORT !== undefined
      ? Number(process.env.FINELEAF_CLI_PORT)
      : (merged.cliPort !== undefined ? Number(merged.cliPort) : undefined),
    preloadPath: process.env.FINELEAF_PRELOAD_PATH || merged.preloadPath || '',
  };
}

function resolvePreloadJs(explicitPath) {
  const home = homedir();
  const candidates = [
    explicitPath,
    join(home, '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(home, '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return readFileSync(p, 'utf8');
  }
  return '';
}

function loadDotEnv(envFile) {
  if (!existsSync(envFile)) return;
  const raw = readFileSync(envFile, 'utf8');
  for (const lineRaw of raw.split(/\r?\n/)) {
    const line = lineRaw.trim().replace(/^export\s+/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (val.length >= 2 && val[0] === val[val.length - 1] && (val[0] === '"' || val[0] === "'")) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

function renderSetupPage(reason) {
  const safeReason = String(reason || '').replace(/[&<>"]/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
  }[ch]));
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Fineleaf Paper Review — Setup</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; padding: 32px; background: #f6f5f1; color: #1f2328; line-height: 1.6; }
    .card { max-width: 640px; margin: 0 auto; background: #fff; border: 1px solid #e6e6e1; border-radius: 12px; padding: 24px 28px; }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { margin: 8px 0; color: #5f6670; font-size: 14px; }
    pre { background: #f3f4f6; padding: 12px 14px; border-radius: 8px; overflow-x: auto; font-size: 12.5px; color: #111827; }
    .warn { background: #fef3c7; border: 1px solid #fde68a; color: #92400e; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin: 14px 0; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Fineleaf Paper Review Sidecar</h1>
    <div class="warn">${safeReason}</div>
    <p>Build the classic sidecar bundles from your Fineleaf checkout:</p>
    <pre>./integrations/antigravity/scripts/setup.sh</pre>
    <p>If you copied this plugin outside a Fineleaf checkout, pass <code>--fineleaf-dir /path/to/fineleaf</code> or set <code>fineleafDir</code> in <code>~/.config/fineleaf-antigravity/config.json</code>, then restart the sidecar.</p>
  </div>
</body>
</html>`;
}

const sidecarPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
const cfg = loadConfig();
const fineleafRoot = cfg.fineleafDir ? resolve(cfg.fineleafDir) : '';
const appBundlePath = resolve(SIDECAR_DIR, 'dist', 'app.bundle.js');
const pdfWorkerBundlePath = resolve(SIDECAR_DIR, 'dist', 'pdf-worker.bundle.js');

const setupIssues = [];
if (!fineleafRoot) {
  setupIssues.push('FINELEAF_DIR is not configured yet.');
} else if (!isFineleafRoot(fineleafRoot)) {
  setupIssues.push(`Fineleaf source not found under configured directory: ${fineleafRoot}`);
}
if (!existsSync(appBundlePath) || !existsSync(pdfWorkerBundlePath)) {
  setupIssues.push('Classic sidecar bundles (dist/app.bundle.js, dist/pdf-worker.bundle.js) have not been built yet.');
}

if (setupIssues.length > 0) {
  const html = renderSetupPage(setupIssues.join(' '));
  const listenPort = sidecarPort > 0 ? sidecarPort : (cfg.cliPort || 3456);
  const setupServer = createServer((req, res) => {
    if (req.url?.startsWith('/_sidecar/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  });
  setupServer.listen(listenPort, '127.0.0.1', () => {
    console.log(`[sidecar] listening on 127.0.0.1:${setupServer.address().port} (setup mode: ${setupIssues.join(' ')})`);
  });
  const stop = () => { setupServer.close(() => process.exit(0)); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} else {
  loadDotEnv(resolve(fineleafRoot, '.env'));

  const { createApp } = await import(pathToFileURL(resolve(fineleafRoot, 'src/core/app.mjs')).href);
  const { contentType, isFigure, sharedAssets } = await import(
    pathToFileURL(resolve(fineleafRoot, 'src/adapters/mime.mjs')).href
  );
  const { openDatabase } = await import(pathToFileURL(resolve(fineleafRoot, 'src/adapters/sqlite.mjs')).href);

  const publicDir = resolve(fineleafRoot, 'public');
  const figuresDir = resolve(fineleafRoot, process.env.FINELEAF_FIGURES_DIR || 'public/figures');
  const dbPath = resolve(fineleafRoot, process.env.FINELEAF_DB_PATH || 'data/fineleaf.db');
  const preloadJs = resolvePreloadJs(cfg.preloadPath);

  function optionalJson(path) {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
  }

  const BRIDGE_JS = `(() => {
  const params = new URLSearchParams(window.location.search);
  const tok = params.get('token');
  const origFetch = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const headers = new Headers(
      init.headers || (input instanceof Request ? input.headers : undefined)
    );
    if (tok && !headers.has('X-Sidecar-Token')) {
      headers.set('X-Sidecar-Token', tok);
    }
    const auth = headers.get('Authorization');
    if (auth && !headers.has('X-Fineleaf-Auth')) {
      headers.set('X-Fineleaf-Auth', auth);
    }
    return origFetch(input, { ...init, headers });
  };
  document.addEventListener('DOMContentLoaded', () => {
    if (document.body) {
      document.body.style.removeProperty('background');
      document.body.style.removeProperty('color');
      document.body.style.removeProperty('font-family');
    }
  });
})();
`;

  const SIDECAR_HEAD_TAGS = `  <script src="./sidecar-bridge.js"></script>\n  <script src="./preload.js"></script>\n`;
  const CLASSIC_APP_TAGS = `  <script src="./pdf-worker.bundle.js"></script>\n  <script src="./app.bundle.js"></script>`;

  function serveFiles(injectBridge) {
    return async (pathname, request) => {
      const route = decodeURIComponent(pathname);
      if (route === '/preload.js') {
        return new Response(request.method === 'HEAD' ? null : preloadJs, {
          headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' },
        });
      }
      if (route === '/sidecar-bridge.js') {
        return new Response(request.method === 'HEAD' ? null : BRIDGE_JS, {
          headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' },
        });
      }
      if (route === '/app.bundle.js' || route === '/pdf-worker.bundle.js') {
        const file = route === '/app.bundle.js' ? appBundlePath : pdfWorkerBundlePath;
        const info = await stat(file);
        return new Response(request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(file)), {
          headers: {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Content-Length': String(info.size),
            'Cache-Control': 'no-cache',
          },
        });
      }

      const figure = route.startsWith('/figures/');
      const base = sharedAssets.includes(route) ? resolve(fineleafRoot, 'src') : figure ? figuresDir : publicDir;
      const relative = figure ? route.slice(9) : route === '/' ? 'index.html' : route.slice(1);
      if (
        !relative ||
        relative.split('/').some((part) => !part || part.startsWith('.')) ||
        /[\\\0]/.test(relative) ||
        ['paper_data.json', 'seed_comments.json'].includes(relative) ||
        (figure && !isFigure(relative))
      ) {
        return null;
      }
      try {
        const [filePath, rootPath] = await Promise.all([realpath(resolve(base, relative)), realpath(base)]);
        if (!filePath.startsWith(rootPath + sep)) return null;
        const info = await stat(filePath);
        if (!info.isFile()) return null;

        if (injectBridge && relative === 'index.html') {
          let html = readFileSync(filePath, 'utf8');
          if (html.includes('</head>')) {
            html = html.replace('</head>', `${SIDECAR_HEAD_TAGS}</head>`);
          }
          html = html.replace('<script type="module" src="./app.js"></script>', CLASSIC_APP_TAGS);
          const buf = Buffer.from(html, 'utf8');
          return new Response(request.method === 'HEAD' ? null : buf, {
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Content-Length': String(buf.length),
              'Cache-Control': 'no-cache',
              'X-Content-Type-Options': 'nosniff',
            },
          });
        }

        const headers = {
          'Content-Type': contentType(filePath),
          'Content-Length': String(info.size),
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        };
        if (headers['Content-Type'] === 'image/svg+xml') {
          headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
        }
        return new Response(request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(filePath)), { headers });
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
        return null;
      }
    };
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const db = openDatabase(dbPath);
  const seedPaper = optionalJson(resolve(publicDir, 'paper_data.json'));
  const seedComments = optionalJson(resolve(publicDir, 'seed_comments.json')) ?? [];

  const sidecarApp = createApp({ seedPaper, seedComments, staticAsset: serveFiles(true) });
  const localApp = createApp({ seedPaper, seedComments, staticAsset: serveFiles(false) });

  const sidecarUiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';

  function makeHandler(appInstance, requireSidecarToken, label) {
    return async (incoming, outgoing) => {
      try {
        const method = incoming.method || 'GET';
        const url = new URL(incoming.url || '/', 'http://127.0.0.1');

        if (url.pathname.startsWith('/_sidecar/')) {
          outgoing.writeHead(200, { 'Content-Type': 'application/json' });
          outgoing.end('{}');
          return;
        }

        if (requireSidecarToken && sidecarUiToken && method !== 'GET' && method !== 'HEAD') {
          const provided = incoming.headers['x-sidecar-token'] || url.searchParams.get('token');
          const hasSyncKey = Boolean(incoming.headers['x-sync-key']);
          if (!hasSyncKey && provided !== sidecarUiToken) {
            outgoing.writeHead(401, { 'Content-Type': 'application/json' });
            outgoing.end(JSON.stringify({ ok: false, error: 'unauthorized sidecar token' }));
            return;
          }
        }

        const fwdHeaders = { ...incoming.headers };
        if (!fwdHeaders.authorization && fwdHeaders['x-fineleaf-auth']) {
          fwdHeaders.authorization = fwdHeaders['x-fineleaf-auth'];
        }

        const hasBody =
          !['GET', 'HEAD'].includes(method) &&
          (Number(incoming.headers['content-length']) > 0 || Boolean(incoming.headers['transfer-encoding']));
        const request = new Request(url, {
          method,
          headers: fwdHeaders,
          ...(hasBody && { body: Readable.toWeb(incoming), duplex: 'half' }),
        });
        const response = await appInstance.fetch(request, { ...process.env, DB: db });
        if (DEBUG) {
          console.log(`[${label}] ${method} ${url.pathname} -> ${response.status}`);
        }
        outgoing.writeHead(response.status, Object.fromEntries(response.headers));
        if (method === 'HEAD' || !response.body) outgoing.end();
        else await pipeline(Readable.fromWeb(response.body), outgoing);
      } catch (error) {
        if (outgoing.destroyed) return;
        if (outgoing.headersSent) outgoing.destroy(error);
        else {
          console.error('[fineleaf-sidecar]', error);
          outgoing.writeHead(500, { 'Content-Type': 'application/json' });
          outgoing.end(JSON.stringify({ ok: false, code: 'ERR_INTERNAL', error: 'Internal server error' }));
        }
      }
    };
  }

  const cliPort = cfg.cliPort !== undefined
    ? cfg.cliPort
    : Number(process.env.PORT || process.env.FINELEAF_PORT || 3456);
  const servers = [];

  if (sidecarPort > 0) {
    const s = createServer(makeHandler(sidecarApp, true, 'ui'));
    s.listen(sidecarPort, '127.0.0.1', () => {
      console.log(`[sidecar] listening on 127.0.0.1:${s.address().port}`);
    });
    servers.push(s);
  }

  if (cliPort > 0 && cliPort !== sidecarPort) {
    const sCli = createServer(makeHandler(localApp, false, 'cli'));
    sCli.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        console.warn(`[fineleaf-sidecar] CLI port 127.0.0.1:${cliPort} already in use; sidecar UI still active.`);
      } else {
        console.error('[fineleaf-sidecar] CLI server error:', err);
      }
    });
    sCli.listen(cliPort, '127.0.0.1', () => {
      console.log(`[fineleaf-sidecar] CLI bridge listening on 127.0.0.1:${sCli.address().port}`);
    });
    servers.push(sCli);
  }

  function shutdown() {
    for (const s of servers) {
      try { s.close(); } catch {}
    }
    try { db.close(); } catch {}
    process.exit(0);
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
