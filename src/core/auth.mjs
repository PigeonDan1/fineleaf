import { decode64, encode64, encoder, fail, sha256 } from './http.mjs';
import { hasFlushSchema, invalidFlushStatus } from './flushes.mjs';
import { formatShareFragment, identity, isRole, roles, shareRoles } from './roles.mjs';
import { snapshotEpoch, touchPresence } from './store.mjs';

const ttl = 30 * 86400;
const iterations = 100_000;
const userFields = ['id', 'email', 'username', 'role', 'token_version', 'created_at'];
const publicColumns = userFields.join(',');
const authColumns = `${publicColumns},password_hash,${snapshotEpoch} AS epoch`;
const text = value => typeof value === 'string' ? value.trim() : '';
const ownerExists = "EXISTS (SELECT 1 FROM review_users WHERE role='owner')";
const usersVersion = "COALESCE((SELECT value FROM review_config WHERE name='users_version'), '')";
const random = size => crypto.getRandomValues(new Uint8Array(size));
const bearer64 = bytes => encode64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const fromBearer64 = value => decode64(value.replaceAll('-', '+').replaceAll('_', '/'));
const nameOk = name => name.length >= 2 && name.length <= 40 && !/[\p{Cc}]/u.test(name);
const emailOk = email => email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
const passwordOk = password => typeof password === 'string' && password.length >= 8 && password.length <= 1024;

const roleCheck = `,roleTEXTNOTNULLDEFAULT'reviewer'CHECK(roleIN(${roles.map(role => "'" + role + "'").join(',')})),`;
const ownerIndex = "CREATEUNIQUEINDEXreview_users_single_ownerONreview_users(role)WHERErole='owner'";
const unsupportedSchema = () => fail('ERR_SCHEMA_UNSUPPORTED', 'Initialize a database with the current Fineleaf schema', 503);

export async function requireCurrentSchema(db) {
  const [schema, columns] = await db.batch([
    db.prepare(`SELECT name, sql FROM sqlite_master WHERE tbl_name IN ('review_users', 'review_flushes')
      AND name IN ('review_users', 'review_users_single_owner', 'review_flushes', 'review_flushes_active')`),
    db.prepare('PRAGMA table_info(review_users)'),
  ]);
  const definitions = new Map(schema.results.map(({name, sql}) => [name, sql?.replace(/\s+/g, '')]));
  const names = new Set(columns.results.map(({name}) => name));
  if (!definitions.get('review_users')?.includes(roleCheck) ||
      definitions.get('review_users_single_owner') !== ownerIndex ||
      ![...userFields, 'password_hash'].every(name => names.has(name)) ||
      !hasFlushSchema(schema.results)) unsupportedSchema();
  const [users, flushes] = await db.batch([
    db.prepare(`SELECT 1 FROM review_users WHERE role IS NULL
      OR role NOT IN (${roles.map(() => '?').join(',')}) LIMIT 1`).bind(...roles),
    invalidFlushStatus(db),
  ]);
  if (users.results.length || flushes.results.length) unsupportedSchema();
}

export async function settings(env) {
  const authMode = env.AUTH_MODE || 'passcode';
  if (!['none', 'passcode', 'accounts'].includes(authMode)) {
    fail('ERR_AUTH_CONFIG', 'Invalid authentication mode', 503);
  }
  const allowSignup = authMode === 'accounts' && env.AUTH_ALLOW_SIGNUP !== 'false';
  const prefix = { passcode: 'AUTH_PASSCODE_', accounts: 'AUTH_INVITE_' }[authMode];
  const codeRoles = authMode === 'passcode' ? roles : shareRoles;
  const codes = new Map(prefix ? codeRoles.map(role => [role, env[prefix + role.toUpperCase()]])
    .filter(([, code]) => text(code)) : []);
  const duplicate = new Set(codes.values()).size !== codes.size;
  const passcodeVersions = authMode === 'passcode'
    ? await syncPasscodeVersions(env, duplicate ? new Map() : codes) : null;
  if (duplicate || (authMode === 'passcode' && !codes.size)) {
    fail('ERR_AUTH_CONFIG', 'Configure distinct codes for each enabled role', 503);
  }
  return { authMode, allowSignup, codes, passcodeVersions,
    defaultUser: text(env.AUTH_DEFAULT_USER).slice(0, 40) || 'Author' };
}

export function publicSettings({ authMode, allowSignup, codes, defaultUser }) {
  return { authMode, allowSignup, inviteRequired: allowSignup && codes.size > 0, defaultUser };
}

export function shareLinks({ authMode, allowSignup, codes }) {
  const links = shareRoles.flatMap(role => {
    const code = codes.get(role);
    return code && (authMode === 'passcode' || allowSignup) ?
      [{ role, fragment: formatShareFragment(code) }] : [];
  });
  return { ok: true, links };
}

async function constantEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const [left, right] = await Promise.all([sha256(a), sha256(b)]);
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return difference === 0;
}

async function roleForCode(codes, candidate) {
  const matches = await Promise.all([...codes].map(async ([role, code]) =>
    await constantEqual(candidate, code) ? role : null));
  return matches.find(Boolean) ?? null;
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
  let secret = env.AUTH_TOKEN_SECRET;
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

async function syncPasscodeVersions(env, codes) {
  const key = await signingKey(env);
  const entries = await Promise.all(roles.map(async name => {
    const code = codes.get(name);
    const hash = code ? bearer64(new Uint8Array(
      await crypto.subtle.sign('HMAC', key, encoder.encode(`fineleaf-passcode-v1:${name}:${code}`))
    ).subarray(0, 16)) : null;
    return [name, hash];
  }));
  const select = env.DB.prepare("SELECT value FROM review_config WHERE name='passcode_versions'");
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await select.first();
    const current = row ? JSON.parse(row.value) : {};
    let changed = !row;
    const next = {};
    for (const [name, hash] of entries) {
      if (current[name]?.hash === hash && current[name]?.gen) next[name] = current[name];
      else {
        changed = true;
        next[name] = { hash, gen: crypto.randomUUID() };
      }
    }
    if (!changed) return new Map(entries.map(([name, hash]) => [name, hash ? next[name].gen : null]));
    const serialized = JSON.stringify(next);
    if (row) {
      await env.DB.prepare("UPDATE review_config SET value=? WHERE name='passcode_versions' AND value=?")
        .bind(serialized, row.value).run();
    } else {
      await env.DB.prepare("INSERT OR IGNORE INTO review_config VALUES ('passcode_versions',?)")
        .bind(serialized).run();
    }
  }
  const row = await select.first();
  const finalState = row ? JSON.parse(row.value) : {};
  return new Map(entries.map(([name, hash]) => [
    name,
    hash && finalState[name]?.hash === hash && finalState[name]?.gen ? finalState[name].gen : null,
  ]));
}

async function tokenResult(env, { authMode, passcodeVersions }, user) {
  const key = await signingKey(env);
  const payload = { u: user.username, role: user.role, mode: authMode, aid: user.actorId,
    exp: Math.floor(Date.now() / 1000) + ttl };
  if (authMode === 'accounts') Object.assign(payload, { tv: user.token_version, ep: user.epoch });
  if (authMode === 'passcode') {
    const pv = passcodeVersions?.get(user.role);
    if (!pv) fail('ERR_REVISION_CONFLICT', 'Try signing in again', 409);
    payload.pv = pv;
  }
  const encoded = bearer64(encoder.encode(JSON.stringify(payload)));
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(encoded));
  return { ok: true, token: encoded + '.' + bearer64(new Uint8Array(signature)), tokenType: 'Bearer',
    ...identity(user), authMode,
    ...(user.id ? { user: publicUser(user) } : {}),
  };
}

function bumpUsersVersionIf(db, currentUv, nextUv, id, username, extraWhere = '', extraBinds = []) {
  const exists = `EXISTS (SELECT 1 FROM review_users WHERE id=? AND username=?${extraWhere})`;
  return currentUv
    ? db.prepare(`UPDATE review_config SET value=? WHERE name='users_version' AND value=? AND ${exists}`)
        .bind(nextUv, currentUv, id, username, ...extraBinds)
    : db.prepare(`INSERT OR IGNORE INTO review_config(name,value) SELECT 'users_version',? WHERE ${exists}`)
        .bind(nextUv, id, username, ...extraBinds);
}

async function readUserSnapshot(db) {
  const [meta, users] = await db.batch([
    db.prepare(`SELECT ${usersVersion} AS uv, ${snapshotEpoch} AS epoch`),
    db.prepare('SELECT id,username FROM review_users'),
  ]);
  return { ...meta.results[0], users: users.results };
}

function checkNormalizedUsername(users, username, selfId = null) {
  const folded = username.toLowerCase();
  if (users.some(row => row.id !== selfId && row.username.toLowerCase() === folded)) {
    fail('ERR_USER_EXISTS', 'That email or username is already in use', 409);
  }
}

export async function updateProfile(env, config, user, body) {
  if (user.sync) fail('ERR_FORBIDDEN', 'Sign in as a workspace user to edit your display name', 403);
  const username = text(body.username);
  if (config.authMode === 'accounts') {
    if (!nameOk(username)) fail('ERR_USERNAME', 'Use a display name between 2 and 40 characters');
    for (let attempt = 0; attempt < 6; attempt++) {
      const { uv, epoch, users } = await readUserSnapshot(env.DB);
      if (epoch !== user.epoch) fail('ERR_UNAUTHORIZED', 'Sign in to continue', 401);
      checkNormalizedUsername(users, username, user.actorId);
      const nextUv = crypto.randomUUID();
      const extraWhere = ` AND token_version=? AND role=? AND ${snapshotEpoch}=?`;
      const extraBinds = [user.token_version, user.role, user.epoch];
      let updated, after;
      try {
        [updated, , after] = await env.DB.batch([
          env.DB.prepare(`UPDATE review_users SET username=?
            WHERE id=? AND token_version=? AND role=? AND ${snapshotEpoch}=? AND ${usersVersion}=?
            RETURNING ${publicColumns},${snapshotEpoch} AS epoch`)
            .bind(username, user.actorId, user.token_version, user.role, user.epoch, uv),
          bumpUsersVersionIf(env.DB, uv, nextUv, user.actorId, username, extraWhere, extraBinds),
          env.DB.prepare(`SELECT ${usersVersion} AS uv`),
        ]);
      } catch (error) { checkConflict(error); }
      const row = updated.results[0];
      if (row) {
        await touchPresence(env.DB, { actorId: user.actorId, username: row.username });
        return tokenResult(env, config, accountActor(row));
      }
      if (after.results[0].uv === uv) fail('ERR_UNAUTHORIZED', 'Sign in to continue', 401);
    }
    fail('ERR_REVISION_CONFLICT', 'Try again', 409);
  }
  if (!username || username.length > 40 || /[\p{Cc}]/u.test(username)) {
    fail('ERR_USERNAME', 'Enter a valid display name, up to 40 characters');
  }
  await touchPresence(env.DB, { actorId: user.actorId, username });
  return tokenResult(env, config, { username, role: user.role, actorId: user.actorId });
}

export async function authenticate(request, env, { authMode, passcodeVersions }) {
  const key = request.headers.get('X-Sync-Key'), actor = text(request.headers.get('X-Sync-Actor')).slice(0, 40);
  if (env.SYNC_API_KEY && await constantEqual(key, env.SYNC_API_KEY)) {
    if (/[\p{Cc}]/u.test(actor)) fail('ERR_USERNAME', 'Invalid display name');
    const username = actor || 'Fineleaf Sync';
    return { username, role: 'owner', actorId: 'sync:' + username, sync: true };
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
  const signing = await signingKey(env);
  if (!await crypto.subtle.verify('HMAC', signing, signature, encoder.encode(parts[0])) ||
      payload?.mode !== authMode || !Number.isSafeInteger(payload.exp) || payload.exp <= Date.now() / 1000 ||
      typeof payload.u !== 'string' || !isRole(payload.role) || !payload.aid || typeof payload.aid !== 'string') return null;
  if (authMode === 'accounts') {
    if (!Number.isSafeInteger(payload.tv) || typeof payload.ep !== 'string' || !payload.ep) return null;
    const row = await env.DB.prepare(`SELECT id,username,role,token_version,${snapshotEpoch} AS epoch
      FROM review_users WHERE id=?`).bind(payload.aid).first();
    return row?.token_version === payload.tv && row.role === payload.role &&
      row.epoch === payload.ep ? accountActor(row) : null;
  }
  if (authMode === 'passcode') {
    const expected = passcodeVersions?.get(payload.role);
    if (!expected || !await constantEqual(payload.pv, expected)) return null;
  }
  return { username: payload.u, role: payload.role, actorId: payload.aid };
}

const accountActor = user => ({ ...user, actorId: user.id });

export async function login(env, config, body, action, request) {
  const { authMode, allowSignup, codes, defaultUser } = config;
  if (action === 'register') {
    if (authMode !== 'accounts') fail('ERR_AUTH_MODE', 'Account registration is unavailable', 404);
    if (!allowSignup) fail('ERR_SIGNUP_DISABLED', 'Account registration is disabled', 403);
    const role = codes.size ? await roleForCode(codes, body.inviteCode) : 'reviewer';
    if (!role) fail('ERR_INVITE_CODE', 'The invite code is incorrect', 403);
    return tokenResult(env, config, accountActor(await createUser(env.DB, body, { register: true, role })));
  }
  if (authMode === 'none') {
    const username = text(body.username).slice(0, 40) || defaultUser;
    if (/[\p{Cc}]/u.test(username)) fail('ERR_USERNAME', 'Invalid display name');
    const session = await authenticate(request, env, config);
    const actorId = session && !session.sync ? session.actorId : crypto.randomUUID();
    return tokenResult(env, config, { username, role: 'owner', actorId });
  }
  if (action === 'guest') fail('ERR_AUTH_MODE', 'Guest access is unavailable', 404);
  if (authMode === 'passcode') {
    const username = text(body.username).slice(0, 40);
    if (!username || /[\p{Cc}]/u.test(username)) fail('ERR_USERNAME', 'Enter a display name');
    const role = await roleForCode(codes, body.passcode);
    if (!role) fail('ERR_PASSCODE', 'The passcode is incorrect', 401);
    return tokenResult(env, config, { username, role, actorId: crypto.randomUUID() });
  }
  const identifier = text(body.identifier);
  const folded = identifier.toLowerCase();
  const candidates = (await env.DB.prepare(`SELECT ${authColumns} FROM review_users
    WHERE email=? COLLATE NOCASE OR username=? COLLATE NOCASE
    ORDER BY email=? COLLATE NOCASE DESC LIMIT 2`).bind(folded, folded, folded).all()).results;
  // SQLite's NOCASE index folds ASCII. Display names can contain other scripts.
  if (identifier && (!candidates.length || /[^\x00-\x7f]/.test(identifier))) {
    const unicode = await env.DB.prepare(`SELECT ${authColumns} FROM review_users
      WHERE length(username) != length(CAST(username AS BLOB))`).all();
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
      if (await verifyPassword(body.password, user.password_hash)) return tokenResult(env, config, accountActor(user));
    }
  }
  fail('ERR_CREDENTIALS', 'The username, email, or password is incorrect', 401);
}

function publicUser({ id, email, username, role, token_version, created_at }) {
  return { id, email, username, role, tokenVersion: token_version, createdAt: created_at };
}

function checkRole(role) {
  if (!isRole(role)) fail('ERR_ROLE', 'Invalid account role');
}

function checkPassword(password) {
  if (!passwordOk(password)) fail('ERR_PASSWORD', 'Use a password between 8 and 1024 characters');
}

function checkConflict(error) {
  const message = String(error) + String(error.cause);
  if (/UNIQUE constraint failed: review_users\.role|review_users_single_owner/i.test(message)) {
    fail('ERR_OWNER_EXISTS', 'The workspace already has an owner', 409);
  }
  if (/UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE/i.test(message)) {
    fail('ERR_USER_EXISTS', 'That email or username is already in use', 409);
  }
  throw error;
}

async function createUser(db, body, { register = false, role = 'reviewer' }) {
  const username = text(body.username), email = text(body.email).toLowerCase() || null;
  if (!nameOk(username)) fail('ERR_USERNAME', 'Use a display name between 2 and 40 characters');
  if ((register || email) && !emailOk(email ?? '')) fail('ERR_EMAIL', 'Enter a valid email address');
  checkPassword(body.password);
  if (!register) checkRole(role);
  const id = crypto.randomUUID(), hash = await hashPassword(body.password), now = new Date().toISOString();
  for (let attempt = 0; attempt < 6; attempt++) {
    const { uv, users } = await readUserSnapshot(db);
    checkNormalizedUsername(users, username);
    const nextUv = crypto.randomUUID();
    const stmt = register
      ? db.prepare(`INSERT INTO review_users (id,email,username,password_hash,role,created_at)
          SELECT ?,?,?,?,CASE WHEN NOT EXISTS (SELECT 1 FROM review_users) THEN 'owner' ELSE ? END,?
          WHERE ${usersVersion}=? RETURNING ${publicColumns},${snapshotEpoch} AS epoch`)
          .bind(id, email, username, hash, role, now, uv)
      : db.prepare(`INSERT INTO review_users (id,email,username,password_hash,role,created_at)
          SELECT ?,?,?,?,?,? WHERE (?<>'owner' OR NOT ${ownerExists}) AND ${usersVersion}=?
          RETURNING ${publicColumns}`).bind(id, email, username, hash, role, now, role, uv);
    let inserted, after;
    try {
      [inserted, , after] = await db.batch([
        stmt,
        bumpUsersVersionIf(db, uv, nextUv, id, username),
        db.prepare(`SELECT ${usersVersion} AS uv`),
      ]);
    } catch (error) { checkConflict(error); }
    if (inserted.results[0]) return inserted.results[0];
    if (after.results[0].uv === uv) fail('ERR_OWNER_EXISTS', 'The workspace already has an owner', 409);
  }
  fail('ERR_REVISION_CONFLICT', 'Try again', 409);
}

const ownerRequired = () => fail('ERR_OWNER_REQUIRED', 'Transfer ownership before removing the owner role', 409);
const userNotFound = () => fail('ERR_USER_NOT_FOUND', 'Account not found', 404);

async function transferOwner(db, id, actor) {
  const owner = await db.prepare("SELECT id,token_version FROM review_users WHERE role='owner'").first();
  if (!owner) return ownerRequired();
  if (actor.id && (actor.id !== owner.id || actor.token_version !== owner.token_version)) {
    fail('ERR_FORBIDDEN', 'Workspace owner access is required', 403);
  }
  if (id === owner.id) fail('ERR_OWNER_EXISTS', 'This account already owns the workspace', 409);
  const [, promoted] = await db.batch([
    db.prepare(`UPDATE review_users SET role='author', token_version=token_version+1
      WHERE id=? AND role='owner' AND token_version=? AND EXISTS (SELECT 1 FROM review_users WHERE id=?)`)
      .bind(owner.id, owner.token_version, id),
    db.prepare(`UPDATE review_users SET role='owner', token_version=token_version+1
      WHERE id=? AND NOT ${ownerExists} AND EXISTS (
        SELECT 1 FROM review_users WHERE id=? AND role='author' AND token_version=?
      ) RETURNING ${publicColumns}`).bind(id, owner.id, owner.token_version + 1),
  ]);
  if (promoted.results.length) return publicUser(promoted.results[0]);
  if (!await db.prepare('SELECT id FROM review_users WHERE id=?').bind(id).first()) return userNotFound();
  fail('ERR_OWNER_CONFLICT', 'Ownership changed concurrently. Try again.', 409);
}

export async function adminUsers(db, method, id, body, actor) {
  if (method === 'GET' && !id) {
    const rows = await db.prepare(`SELECT ${publicColumns} FROM review_users ORDER BY created_at,id`).all();
    return { ok: true, users: rows.results.map(publicUser) };
  }
  if (method === 'POST' && !id) return { ok: true, user: publicUser(await createUser(db, body, { role: body.role })) };
  if (method === 'PATCH' && id) {
    const { role, password, transferOwner: transfer } = body;
    const revoke = body.revoke === true;
    if (transfer === true) {
      if (role !== undefined || password !== undefined || revoke) {
        fail('ERR_NO_CHANGES', 'Transfer ownership in a separate request');
      }
      return { ok: true, user: await transferOwner(db, id, actor) };
    }
    if (role !== undefined) checkRole(role);
    if (password !== undefined) checkPassword(password);
    if (role === undefined && password === undefined && !revoke) fail('ERR_NO_CHANGES', 'No account changes were supplied');
    const hash = password === undefined ? null : await hashPassword(password);
    try {
      const row = await db.prepare(`UPDATE review_users SET role=coalesce(?,role),password_hash=coalesce(?,password_hash),
        token_version=token_version+1 WHERE id=? AND (role<>'owner' OR coalesce(?,role)='owner')
        RETURNING ${publicColumns}`).bind(role ?? null, hash, id, role ?? null).first();
      if (row) return { ok: true, user: publicUser(row) };
    } catch (error) { checkConflict(error); }
    if (await db.prepare('SELECT id FROM review_users WHERE id=?').bind(id).first()) return ownerRequired();
    return userNotFound();
  }
  if (method === 'DELETE' && id) {
    const row = await db.prepare("DELETE FROM review_users WHERE id=? AND role<>'owner' RETURNING id").bind(id).first();
    if (!row) {
      if (await db.prepare('SELECT id FROM review_users WHERE id=?').bind(id).first()) return ownerRequired();
      return userNotFound();
    }
    return { ok: true };
  }
  fail('ERR_ROUTE', 'Unknown API endpoint', 404);
}
