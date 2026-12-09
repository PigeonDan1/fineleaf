#!/usr/bin/env node
/**
 * Builds classic (non-module IIFE) frontend bundles directly from Fineleaf's
 * upstream `public/` and `src/core/` sources so Fineleaf runs natively inside
 * Antigravity's custom `plugin://` sidecar origin without triggering CORS-mode
 * ES module fetch restrictions.
 *
 * Does NOT modify any files in `public/` or `src/core/`.
 *
 * Usage:
 *   node build-bundle.mjs [--fineleaf-dir /path/to/fineleaf] [--out-dir ./dist]
 */
import * as esbuild from 'esbuild';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SIDECAR_DIR = dirname(realpathSync(fileURLToPath(import.meta.url)));
const ENCLOSING_REPO_ROOT = resolve(SIDECAR_DIR, '../../../..');

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--fineleaf-dir' && argv[i + 1]) opts.fineleafDir = argv[++i];
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = argv[++i];
  }
  return opts;
}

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

function resolveFineleafDir(cliDir) {
  if (cliDir) return resolve(cliDir);
  if (process.env.FINELEAF_DIR) return resolve(process.env.FINELEAF_DIR);
  const candidates = [
    join(SIDECAR_DIR, 'config.local.json'),
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
      ? join(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, 'config.json')
      : null,
    join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'fineleaf-antigravity', 'config.json'),
  ].filter(Boolean);
  for (const cfgPath of candidates) {
    const cfg = readJsonSafe(cfgPath);
    if (cfg?.fineleafDir) return resolve(cfg.fineleafDir);
  }
  if (isFineleafRoot(ENCLOSING_REPO_ROOT)) return ENCLOSING_REPO_ROOT;
  return '';
}

const args = parseArgs(process.argv.slice(2));
const fineleafDir = resolveFineleafDir(args.fineleafDir);
const outDir = resolve(args.outDir || join(SIDECAR_DIR, 'dist'));

if (!fineleafDir) {
  console.error('Error: Fineleaf directory not found. Pass --fineleaf-dir <path> or set FINELEAF_DIR.');
  process.exit(1);
}

const appEntry = resolve(fineleafDir, 'public/app.js');
const workerEntry = resolve(fineleafDir, 'public/pdfjs/pdf.worker.min.mjs');
const rolesEntry = resolve(fineleafDir, 'src/core/roles.mjs');
for (const required of [appEntry, workerEntry, rolesEntry]) {
  if (!existsSync(required)) {
    console.error(`Error: Expected Fineleaf file not found: ${required}`);
    process.exit(1);
  }
}

mkdirSync(outDir, { recursive: true });

// 1. Bundle PDF.js worker as a classic IIFE assigning globalThis.pdfjsWorker.
//    PDF.js consumes globalThis.pdfjsWorker.WorkerMessageHandler in-thread,
//    avoiding `new Worker('plugin://...', { type: 'module' })`.
await esbuild.build({
  stdin: {
    contents: `import * as W from './pdf.worker.min.mjs'; globalThis.pdfjsWorker = W;`,
    resolveDir: resolve(fineleafDir, 'public/pdfjs'),
  },
  bundle: true,
  format: 'iife',
  target: 'es2022',
  minify: true,
  outfile: join(outDir, 'pdf-worker.bundle.js'),
});

// 2. Bundle Fineleaf's public/app.js + ES module graph + pdf.min.mjs as a
//    single classic IIFE with import.meta.url mapped to window.location.href.
const fineleafPlugin = {
  name: 'fineleaf-antigravity-resolver',
  setup(build) {
    build.onResolve({ filter: /^\.\/core\/roles\.mjs$/ }, () => ({
      path: rolesEntry,
    }));
    build.onLoad({ filter: /[\\/]public[\\/]pdf-view\.mjs$/ }, (loadArgs) => {
      let src = readFileSync(loadArgs.path, 'utf8');
      src = `import * as __pdfjsLib from './pdfjs/pdf.min.mjs';\n` + src;
      src = src.replace(
        /const\s+lib\s*=\s*await\s+import\([^)]*pdf\.min\.mjs[^)]*\);/,
        'const lib = __pdfjsLib;'
      );
      src = src.replace(
        /lib\.GlobalWorkerOptions\.workerSrc\s*=\s*new\s+URL\([^)]*pdf\.worker\.min\.mjs[^)]*\)\.href;/,
        "lib.GlobalWorkerOptions.workerSrc = '';"
      );
      return { contents: src, loader: 'js' };
    });
    build.onLoad({ filter: /[\\/]public[\\/]app\.js$/ }, (loadArgs) => {
      let src = readFileSync(loadArgs.path, 'utf8');
      src = src.replace("import('./demo-adapter.mjs')", 'Promise.resolve(null)');
      return { contents: src, loader: 'js' };
    });
  },
};

await esbuild.build({
  entryPoints: [appEntry],
  bundle: true,
  format: 'iife',
  target: 'es2022',
  define: { 'import.meta.url': 'window.location.href' },
  minify: false,
  plugins: [fineleafPlugin],
  outfile: join(outDir, 'app.bundle.js'),
});

console.log(`[fineleaf-sidecar] Built classic bundles in ${outDir}`);
