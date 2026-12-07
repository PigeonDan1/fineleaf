import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { contentType, isFigure, sharedAssets } from './mime.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const envPath = resolve(root, '.env');
if (existsSync(envPath)) process.loadEnvFile(envPath);
const out = resolve(root, 'dist/worker');
const publicDir = resolve(root, 'public');
const figuresDir = resolve(process.env.FINELEAF_FIGURES_DIR || resolve(publicDir, 'figures'));
const assets = {};

function bundleAsset(path, route) {
  const bytes = readFileSync(path), gzip = gzipSync(bytes);
  const compressed = gzip.length < bytes.length;
  assets[route] = { type: contentType(path), compressed, data: (compressed ? gzip : bytes).toString('base64') };
}

function bundle(dir, prefix) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.') || ['paper_data.json', 'seed_comments.json'].includes(entry.name)) continue;
    const path = resolve(dir, entry.name);
    const route = prefix + '/' + entry.name;
    if (entry.isDirectory()) bundle(path, route);
    if (!entry.isFile() || (route.startsWith('/figures/') && !isFigure(route.slice(9)))) continue;
    bundleAsset(path, route);
  }
}
function load(path, fallback) {
  const file = [path, ...fallback].find(file => file && existsSync(file));
  return file ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

bundle(publicDir, '');
for (const route of sharedAssets) bundleAsset(resolve(root, 'src' + route), route);
if (figuresDir !== resolve(publicDir, 'figures')) bundle(figuresDir, '/figures');
const seedPaper = load(process.env.FINELEAF_PAPER_DATA, [resolve(publicDir, 'paper_data.json')]);
const seedComments = load(process.env.FINELEAF_SEED_COMMENTS, [
  resolve(publicDir, 'seed_comments.json'), resolve(root, 'seed_comments.json'),
]) ?? [];
mkdirSync(resolve(out, 'adapters'), { recursive: true });
cpSync(resolve(root, 'src/core'), resolve(out, 'core'), { recursive: true });
cpSync(resolve(root, 'drizzle'), resolve(out, 'drizzle'), { recursive: true });
cpSync(resolve(root, 'src/adapters/worker.mjs'), resolve(out, 'adapters/worker.mjs'));
writeFileSync(resolve(out, 'index.js'), "export {default} from './adapters/worker.mjs';\n");
writeFileSync(resolve(out, 'adapters/assets.mjs'),
  'export const assets = ' + JSON.stringify(assets) + ';\n' +
  'export const seedPaper = ' + JSON.stringify(seedPaper) + ';\n' +
  'export const seedComments = ' + JSON.stringify(seedComments) + ';\n');
console.log('Built ' + Object.keys(assets).length + ' assets in ' + out);
