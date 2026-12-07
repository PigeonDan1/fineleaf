const types = {
  css: 'text/css; charset=utf-8', html: 'text/html; charset=utf-8', txt: 'text/plain; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml',
  wasm: 'application/wasm', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2',
  pdf: 'application/pdf', webmanifest: 'application/manifest+json',
};
export const contentType = file => types[file.split('.').at(-1).toLowerCase()] || 'application/octet-stream';

export const isFigure = file => /^[\w.-]+\.(png|jpe?g|webp|svg)$/i.test(file);

export const sharedAssets = ['/core/roles.mjs', '/core/roles.json'];
