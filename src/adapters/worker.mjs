import { assets, seedPaper, seedComments } from './assets.mjs';
import { createApp } from '../core/app.mjs';
import { decode64 } from '../core/http.mjs';

function staticAsset(pathname, request) {
  const route = decodeURIComponent(pathname);
  const key = route === '/' ? '/index.html' : route;
  if (!Object.hasOwn(assets, key)) return null;
  const { type, compressed, data } = assets[key];
  const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' };
  if (type === 'image/svg+xml') headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
  if (request.method === 'HEAD') return new Response(null, { headers });
  const stream = new Blob([decode64(data)]).stream();
  return new Response(compressed ? stream.pipeThrough(new DecompressionStream('gzip')) : stream, { headers });
}

const app = createApp({ seedPaper, seedComments, staticAsset });
export default {
  async fetch(request, env) {
    const db = env.DB?.withSession ? env.DB.withSession('first-primary') : env.DB;
    return app.fetch(request, { ...env, DB: db });
  },
};
