import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { contentType } from '../src/adapters/mime.mjs';

export const site = fileURLToPath(new URL('../site', import.meta.url));
export const sitePrefix = '/fineleaf/';

async function loadPlaywright() {
  const explicit = process.env.PLAYWRIGHT_MODULE;
  if (explicit) return import(pathToFileURL(resolve(explicit)).href);
  try {
    return await import('playwright');
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  }
  const cache = join(homedir(), '.npm', '_npx');
  const folders = await readdir(cache).catch(() => []);
  for (const folder of folders) {
    const module = join(cache, folder, 'node_modules', 'playwright', 'index.mjs');
    if (existsSync(module)) {
      const playwright = await import(pathToFileURL(module).href);
      if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || existsSync(playwright.chromium.executablePath())) {
        return playwright;
      }
    }
  }
  throw Error('Install Playwright and its Chromium browser, or set PLAYWRIGHT_MODULE to a Playwright entry point.');
}

export async function launchChromium() {
  const { chromium } = await loadPlaywright();
  return chromium.launch({executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE});
}

export async function serveSite() {
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      if (!url.pathname.startsWith(sitePrefix)) throw Error('Outside site prefix');
      const relative = decodeURIComponent(url.pathname.slice(sitePrefix.length));
      const path = resolve(site, relative + (url.pathname.endsWith('/') ? 'index.html' : ''));
      if (!path.startsWith(site + sep)) throw Error('Outside site directory');
      const bytes = await readFile(path);
      const video = path.endsWith('.mp4');
      const headers = {'Content-Type': video ? 'video/mp4' : contentType(path), 'Content-Length': bytes.length};
      const range = video && /^bytes=(\d+)-(\d*)$/.exec(request.headers.range || '');
      if (range) {
        const start = Number(range[1]);
        const end = Math.min(range[2] ? Number(range[2]) : bytes.length - 1, bytes.length - 1);
        if (start > end) {
          response.writeHead(416, {'Content-Range': `bytes */${bytes.length}`}).end();
          return;
        }
        response.writeHead(206, {...headers, 'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${bytes.length}`, 'Content-Length': end - start + 1
        }).end(bytes.subarray(start, end + 1));
        return;
      }
      response.writeHead(200, headers).end(bytes);
    } catch {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}
