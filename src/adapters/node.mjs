import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createApp } from '../core/app.mjs';
import { settings } from '../core/auth.mjs';
import { contentType, isFigure } from './mime.mjs';
import { openDatabase } from './sqlite.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const publicDir = resolve(root, 'public');

function optionalJson(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
}

function serveFiles(figuresDir) {
  return async (pathname, request) => {
    const route = decodeURIComponent(pathname);
    const figure = route.startsWith('/figures/');
    const base = figure ? figuresDir : publicDir;
    const relative = figure ? route.slice(9) : route === '/' ? 'index.html' : route.slice(1);
    if (!relative || relative.split('/').some(part => !part || part.startsWith('.')) || /[\\\0]/.test(relative) ||
        ['paper_data.json', 'seed_comments.json'].includes(relative) || (figure && !isFigure(relative))) return null;
    try {
      const [path, rootPath] = await Promise.all([realpath(resolve(base, relative)), realpath(base)]);
      if (!path.startsWith(rootPath + sep)) return null;
      const info = await stat(path);
      if (!info.isFile()) return null;
      const headers = { 'Content-Type': contentType(path), 'Content-Length': String(info.size),
        'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' };
      if (headers['Content-Type'] === 'image/svg+xml') headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
      return new Response(request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(path)), { headers });
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      return null;
    }
  };
}

export function startServer(env = process.env) {
  const dbPath = env.FINELEAF_DB_PATH || './data/fineleaf.db';
  const figuresDir = resolve(env.FINELEAF_FIGURES_DIR || resolve(publicDir, 'figures'));
  const port = Number(env.PORT ?? env.FINELEAF_PORT ?? 3456);
  const host = env.HOST || env.FINELEAF_HOST || '127.0.0.1';
  const { authMode } = settings(env);
  const seedPaper = optionalJson(env.FINELEAF_PAPER_DATA || resolve(publicDir, 'paper_data.json'));
  const seedComments = optionalJson(env.FINELEAF_SEED_COMMENTS || resolve(publicDir, 'seed_comments.json')) ??
    optionalJson(resolve(root, 'seed_comments.json'));
  if (dbPath !== ':memory:') mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  const db = openDatabase(dbPath);
  const app = createApp({ seedPaper, seedComments, staticAsset: serveFiles(figuresDir) });
  const server = createServer(async (incoming, outgoing) => {
    try {
      const method = incoming.method;
      const hasBody = !['GET', 'HEAD'].includes(method) &&
        (Number(incoming.headers['content-length']) > 0 || Boolean(incoming.headers['transfer-encoding']));
      const request = new Request(new URL(incoming.url, 'http://localhost'), {
        method, headers: incoming.headers,
        ...(hasBody && { body: Readable.toWeb(incoming), duplex: 'half' }),
      });
      const response = await app.fetch(request, { ...env, DB: db });
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (method === 'HEAD' || !response.body) outgoing.end();
      else await pipeline(Readable.fromWeb(response.body), outgoing);
    } catch (error) {
      if (outgoing.destroyed) return;
      if (outgoing.headersSent) outgoing.destroy(error);
      else {
        outgoing.writeHead(500, { 'Content-Type': 'application/json' });
        outgoing.end(JSON.stringify({ ok: false, code: 'ERR_INTERNAL', error: 'Internal server error' }));
      }
    }
  });
  server.once('close', () => db.close());
  server.listen(port, host, () => {
    const address = host.includes(':') ? '[' + host + ']' : host;
    console.log('Fineleaf listening at http://' + address + ':' + server.address().port + ' (auth ' + authMode + ')');
    console.log('Database ' + dbPath + '\nFigures ' + figuresDir);
  });
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const path = existsSync('.env') ? '.env' : resolve(root, '.env');
  if (existsSync(path)) process.loadEnvFile(path);
  startServer();
}
