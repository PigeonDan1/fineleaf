export class InputError extends Error {
  constructor(code, message, status = 400, details = {}) {
    super(message);
    Object.assign(this, { code, status, details });
  }
}

export const fail = (...args) => { throw new InputError(...args); };
export const json = (body, status = 200) => Response.json(body, {
  status, headers: { 'Cache-Control': 'no-store' },
});

export async function readBody(request, limit = 1024 * 1024) {
  if (Number(request.headers.get('Content-Length')) > limit) {
    fail('ERR_PAYLOAD_TOO_LARGE', 'The request is too large', 413);
  }
  try {
    const reader = request.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let size = 0;
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        fail('ERR_PAYLOAD_TOO_LARGE', 'The request is too large', 413);
      }
      text += decoder.decode(value, { stream: true });
    }
    const body = JSON.parse(text + decoder.decode());
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch (error) {
    if (error instanceof InputError) throw error;
  }
  fail('ERR_JSON', 'Expected a JSON object');
}

export const encoder = new TextEncoder();
export const sha256 = async data => Array.from(
  new Uint8Array(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? encoder.encode(data) : data)),
  byte => byte.toString(16).padStart(2, '0'),
).join('');
export function decode64(text) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(text);
  const decoded = atob(text);
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = decoded.charCodeAt(i);
  return bytes;
}
export function encode64(data) {
  if (data.toBase64) return data.toBase64();
  let binary = '';
  for (let i = 0; i < data.length; i += 8192) binary += String.fromCharCode(...data.subarray(i, i + 8192));
  return btoa(binary);
}

export function unhex(text, bytes = new Uint8Array(text.length / 2), offset = 0) {
  const digit = value => value <= 57 ? value - 48 : value - 55;
  for (let i = 0; i < text.length; i += 2) {
    bytes[offset++] = (digit(text.charCodeAt(i)) << 4) | digit(text.charCodeAt(i + 1));
  }
  return bytes;
}
