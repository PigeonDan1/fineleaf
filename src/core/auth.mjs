import { decode64, encode64, encoder, fail, sha256 } from './http.mjs';

const ttl = 30 * 86400;
const iterations = 100_000;
const roles = ['reviewer', 'admin'];
const publicColumns = 'id,email,username,role,token_version,created_at';
const text = value => typeof value === 'string' ? value.trim() : '';
const passcode = env => env.AUTH_PASSCODE || env.REVIEW_PASSCODE;
const random = size => crypto.getRandomValues(new Uint8Array(size));
const bearer64 = bytes => encode64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const fromBearer64 = value => decode64(value.replaceAll('-', '+').replaceAll('_', '/'));
const nameOk = name => name.length >= 2 && name.length <= 40 && !/[\p{Cc}]/u.test(name);
const emailOk = email => email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
const passwordOk = password => typeof password === 'string' && password.length >= 8 && password.length <= 1024;

export function settings(env) {
  const authMode = env.AUTH_MODE || 'passcode';
  if (!['none', 'passcode', 'accounts'].includes(authMode)) {
    fail('ERR_AUTH_CONFIG', 'Invalid authentication mode', 503);
  }
  return {
    authMode, allowSignup: authMode === 'accounts' && env.AUTH_ALLOW_SIGNUP !== 'false',
    inviteRequired: authMode === 'accounts' && Boolean(env.AUTH_INVITE_CODE),
    defaultUser: text(env.AUTH_DEFAULT_USER || env.FINELEAF_DEFAULT_USER || env.DEFAULT_USER).slice(0, 40) || 'Author',
  };
}

async function constantEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const [left, right] = await Promise.all([sha256(a), sha256(b)]);
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return difference === 0;
}

async function derive(password, salt) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}

export async function hashPassword(password) {
  const salt = random(16);
  return `pbkdf2_sha256$${iterations}$${encode64(salt)}$${encode64(await derive(password, salt))}`;
}

export async function verifyPassword(password, encoded) {
  if (!passwordOk(password)) return false;
  const [algorithm, rounds, salt64, hash64, extra] = encoded.split('$');
  if (algorithm !== 'pbkdf2_sha256' || rounds !== String(iterations) || extra !== undefined) return false;
  let salt;
  try { salt = decode64(salt64); } catch { return false; }
  if (salt.length !== 16) return false;
  return constantEqual(encode64(await derive(password, salt)), hash64);
}

async function signingKey(env) {
  let secret = env.AUTH_TOKEN_SECRET || env.REVIEW_TOKEN_SECRET;
  if (!secret) {
    const statement = env.DB.prepare("SELECT value FROM review_config WHERE name='signing_key'");
    secret = (await statement.first())?.value;
    if (!secret) {
      await env.DB.prepare("INSERT OR IGNORE INTO review_config VALUES ('signing_key',?)").bind(encode64(random(32))).run();
      secret = (await statement.first()).value;
    }
  }
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function tokenResult(env, authMode, user) {
  const payload = { u: user.username, role: user.role, mode: authMode, exp: Math.floor(Date.now() / 1000) + ttl };
  if (authMode === 'accounts') Object.assign(payload, { uid: user.id, tv: user.token_version });
  const encoded = bearer64(encoder.encode(JSON.stringify(payload)));
  const signature = await crypto.subtle.sign('HMAC', await signingKey(env), encoder.encode(encoded));
  return {
    ok: true, token: encoded + '.' + bearer64(new Uint8Array(signature)), tokenType: 'Bearer',
    username: user.username, role: user.role, authMode,
    ...(user.id ? { user: publicUser(user) } : {}),
  };
}

export async function authenticate(request, env, authMode) {
  const key = request.headers.get('X-Sync-Key'), actor = text(request.headers.get('X-Sync-Actor')).slice(0, 40);
  const expected = env.SYNC_API_KEY ||
    (authMode === 'passcode' && passcode(env) ? await sha256('fineleaf-sync-v1:' + passcode(env)) : null);
  if ((expected && await constantEqual(key, expected)) || (!expected && authMode === 'none' && (key || actor))) {
    return { username: actor || 'Fineleaf Sync', role: 'sync', sync: true };
  }
  const token = request.headers.get('Authorization')?.match(/^Bearer\s+([\w.-]+)$/i)?.[1];
  if (!token || token.length > 4096) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  let signature, payload;
  try {
    signature = fromBearer64(parts[1]);
    payload = JSON.parse(new TextDecoder().decode(fromBearer64(parts[0])));
  } catch { return null; }
  if (!await crypto.subtle.verify('HMAC', await signingKey(env), signature, encoder.encode(parts[0])) ||
      payload?.mode !== authMode || !Number.isSafeInteger(payload.exp) || payload.exp <= Date.now() / 1000 ||
      typeof payload.u !== 'string' || !roles.includes(payload.role)) return null;
  if (authMode !== 'accounts') return { username: payload.u, role: 'reviewer' };
  if (typeof payload.uid !== 'string' || !Number.isSafeInteger(payload.tv)) return null;
  const row = await env.DB.prepare('SELECT id,username,role,token_version FROM review_users WHERE id=?').bind(payload.uid).first();
  return row?.token_version === payload.tv ? row : null;
}

export async function login(env, config, body, action) {
  const { authMode } = config;
  if (action === 'register') {
    if (authMode !== 'accounts') fail('ERR_AUTH_MODE', 'Account registration is unavailable', 404);
    if (!config.allowSignup) fail('ERR_SIGNUP_DISABLED', 'Account registration is disabled', 403);
    if (config.inviteRequired && !await constantEqual(body.inviteCode, env.AUTH_INVITE_CODE)) {
      fail('ERR_INVITE_CODE', 'The invite code is incorrect', 403);
    }
    const user = await createUser(env.DB, body, true);
    return tokenResult(env, authMode, user);
  }
  if (authMode === 'none') {
    const username = text(body.username).slice(0, 40) || config.defaultUser;
    if (/[\p{Cc}]/u.test(username)) fail('ERR_USERNAME', 'Invalid display name');
    return tokenResult(env, authMode, { username, role: 'reviewer' });
  }
  if (action === 'guest') fail('ERR_AUTH_MODE', 'Guest access is unavailable', 404);
  if (authMode === 'passcode') {
    const username = text(body.username).slice(0, 40);
    if (!username || /[\p{Cc}]/u.test(username)) fail('ERR_USERNAME', 'Enter a display name');
    if (!passcode(env)) fail('ERR_AUTH_CONFIG', 'The review passcode is unconfigured', 503);
    if (!await constantEqual(body.passcode, passcode(env))) fail('ERR_PASSCODE', 'The passcode is incorrect', 401);
    return tokenResult(env, authMode, { username, role: 'reviewer' });
  }
  const identifier = text(body.identifier || body.username);
  const folded = identifier.toLowerCase();
  const candidates = (await env.DB.prepare(`SELECT * FROM review_users
    WHERE email=? COLLATE NOCASE OR username=? COLLATE NOCASE
    ORDER BY email=? COLLATE NOCASE DESC LIMIT 2`).bind(folded, identifier, folded).all()).results;
  // SQLite's NOCASE index folds ASCII. Display names can contain other scripts.
  if (identifier && (!candidates.length || /[^\x00-\x7f]/.test(identifier))) {
    const unicode = await env.DB.prepare('SELECT * FROM review_users WHERE length(username) != length(CAST(username AS BLOB))').all();
    for (const user of unicode.results) {
      if (user.username.toLowerCase() === folded && !candidates.some(candidate => candidate.id === user.id)) {
        candidates.push(user);
      }
    }
  }
  if (!candidates.length) {
    if (passwordOk(body.password)) await derive(body.password, new Uint8Array(16));
  } else {
    for (const user of candidates) {
      if (await verifyPassword(body.password, user.password_hash)) return tokenResult(env, authMode, user);
    }
  }
  fail('ERR_CREDENTIALS', 'The username, email, or password is incorrect', 401);
}

function publicUser({ id, email, username, role, token_version, created_at }) {
  return { id, email, username, role, tokenVersion: token_version, createdAt: created_at };
}

function checkRole(role) {
  if (!roles.includes(role)) fail('ERR_ROLE', 'Invalid account role');
}

function checkPassword(password) {
  if (!passwordOk(password)) fail('ERR_PASSWORD', 'Use a password between 8 and 1024 characters');
}

function checkConflict(error) {
  if (/UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE/i.test(String(error) + String(error.cause))) {
    fail('ERR_USER_EXISTS', 'That email or username is already in use', 409);
  }
  throw error;
}

async function createUser(db, body, register) {
  const username = text(body.username), email = text(body.email).toLowerCase() || null;
  if (!nameOk(username)) fail('ERR_USERNAME', 'Use a display name between 2 and 40 characters');
  if ((register || email) && !emailOk(email ?? '')) fail('ERR_EMAIL', 'Enter a valid email address');
  checkPassword(body.password);
  const role = register ? 'reviewer' : (body.role ?? 'reviewer');
  checkRole(role);
  const id = crypto.randomUUID(), hash = await hashPassword(body.password), now = new Date().toISOString();
  try {
    if (register) {
      return await db.prepare(`INSERT INTO review_users (id,email,username,password_hash,role,created_at)
        VALUES(?,?,?,?,CASE WHEN EXISTS(SELECT 1 FROM review_users) THEN 'reviewer' ELSE 'admin' END,?)
        RETURNING ${publicColumns}`).bind(id, email, username, hash, now).first();
    }
    return await db.prepare(`INSERT INTO review_users (id,email,username,password_hash,role,created_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET
        email=coalesce(excluded.email,review_users.email), username=excluded.username,
        password_hash=excluded.password_hash, role=excluded.role, token_version=review_users.token_version+1
      WHERE review_users.username=excluded.username COLLATE NOCASE RETURNING ${publicColumns}`)
      .bind(id, email, username, hash, role, now).first() ?? fail('ERR_USER_EXISTS', 'That email is already in use', 409);
  } catch (error) { checkConflict(error); }
}

export async function adminUsers(db, method, id, body) {
  if (method === 'GET' && !id) {
    const rows = await db.prepare(`SELECT ${publicColumns} FROM review_users ORDER BY created_at,id`).all();
    return { ok: true, users: rows.results.map(publicUser) };
  }
  if (method === 'POST' && !id) return { ok: true, user: publicUser(await createUser(db, body, false)) };
  if (method === 'PATCH' && id) {
    const { role, password } = body;
    const revoke = body.revoke === true || body.bumpTokenVersion === true;
    if (role !== undefined) checkRole(role);
    if (password !== undefined) checkPassword(password);
    if (role === undefined && password === undefined && !revoke) fail('ERR_NO_CHANGES', 'No account changes were supplied');
    const hash = password === undefined ? null : await hashPassword(password);
    const row = await db.prepare(`UPDATE review_users SET role=coalesce(?,role),password_hash=coalesce(?,password_hash),
      token_version=token_version+1 WHERE id=? RETURNING ${publicColumns}`).bind(role ?? null, hash, id).first();
    if (!row) fail('ERR_USER_NOT_FOUND', 'Account not found', 404);
    return { ok: true, user: publicUser(row) };
  }
  if (method === 'DELETE' && id) {
    const row = await db.prepare('DELETE FROM review_users WHERE id=? RETURNING id').bind(id).first();
    if (!row) fail('ERR_USER_NOT_FOUND', 'Account not found', 404);
    return { ok: true };
  }
  fail('ERR_ROUTE', 'Unknown API endpoint', 404);
}
