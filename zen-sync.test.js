// OxyZen sync Phase 1 tests. Run: node --test zen-sync.test.js
// The database tests run the real SQL against pg-mem (an
// in-memory Postgres) when it is installed:
//   npm install --no-save pg-mem
// Without pg-mem those tests skip; validation, password and
// flag-off behaviour are always tested. No network, no secrets,
// cheap scrypt parameters injected for speed (production
// defaults are asserted separately below).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import {
  createSyncService, hashPassword, verifyPassword,
  normalizeEmail, validatePassword, decodeBase64,
  SYNC_LIMITS, SYNC_COLLECTIONS,
} from './zen-sync.js';

let pgMem = null;
try { pgMem = await import('pg-mem'); } catch (_) { /* optional */ }
const dbTest = pgMem ? test : (name, fn) => test(name, { skip: 'pg-mem not installed' }, fn);

const CHEAP_SCRYPT = { N: 1024, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };
const b64 = (n) => crypto.randomBytes(n).toString('base64');

// Minimal express-shaped harness: captures the routes the
// service registers and dispatches fake req/res through the
// real middleware chain, including the error handler.
function fakeApp() {
  const layers = [];
  const compile = (pattern) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:[A-Za-z_]+/g, (m) => {
      keys.push(m.slice(1));
      return '([^/]+)';
    }) + '$');
    return { re, keys };
  };
  const app = {
    use(prefix, fn) { layers.push({ kind: 'use', prefix, fn }); },
    get(pattern, ...handlers) { layers.push({ kind: 'route', method: 'GET', ...compile(pattern), handlers }); },
    post(pattern, ...handlers) { layers.push({ kind: 'route', method: 'POST', ...compile(pattern), handlers }); },
    put(pattern, ...handlers) { layers.push({ kind: 'route', method: 'PUT', ...compile(pattern), handlers }); },
    delete(pattern, ...handlers) { layers.push({ kind: 'route', method: 'DELETE', ...compile(pattern), handlers }); },
  };
  async function dispatch(method, path, { body, token, query = {}, ip = '203.0.113.7' } = {}) {
    const req = {
      method, path, body, query, ip, params: {},
      get: (name) => (name.toLowerCase() === 'authorization' && token
        ? `Bearer ${token}` : undefined),
    };
    const res = {
      statusCode: 200, headers: {}, body: undefined, headersSent: false,
      set(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      status(code) { this.statusCode = code; return this; },
      json(obj) { this.body = obj; this.headersSent = true; return this; },
      end() { this.headersSent = true; return this; },
    };
    const chain = [];
    for (const layer of layers) {
      if (layer.kind === 'use') {
        if (path === layer.prefix || path.startsWith(`${layer.prefix}/`)) {
          chain.push(layer.fn);
        }
      } else if (layer.method === method) {
        const m = layer.re.exec(path);
        if (m) {
          layer.keys.forEach((k, i) => { req.params[k] = decodeURIComponent(m[i + 1]); });
          chain.push(...layer.handlers);
        }
      }
    }
    const run = async (index, err) => {
      if (res.headersSent) return;
      let i = index;
      while (i < chain.length) {
        const fn = chain[i];
        i += 1;
        const isErrorHandler = fn.length === 4;
        if (err && !isErrorHandler) continue;
        if (!err && isErrorHandler) continue;
        let pending = null;
        const next = (e) => { pending = run(i, e); return pending; };
        try {
          if (isErrorHandler) await fn(err, req, res, next);
          else await fn(req, res, next);
        } catch (e) {
          await run(i, e);
          return;
        }
        if (pending) await pending;
        return;
      }
      if (err) throw err;
      if (!res.headersSent) { res.statusCode = 404; res.body = { error: 'no_route' }; }
    };
    await run(0);
    return res;
  }
  return { app, dispatch };
}

async function makeService(env = {}) {
  const db = pgMem.newDb();
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();
  const mail = [];
  let clock = Date.parse('2027-01-02T12:00:00Z');
  const service = createSyncService({
    pool,
    env,
    scryptParams: CHEAP_SCRYPT,
    now: () => clock,
    fetchImpl: async (url, opts) => {
      mail.push({ url, ...JSON.parse(opts.body) });
      return { ok: true };
    },
  });
  assert.equal(await service.init(), true);
  const { app, dispatch } = fakeApp();
  service.registerRoutes(app);
  return {
    service, pool, dispatch, mail,
    advance: (ms) => { clock += ms; },
  };
}

const registerBody = (over = {}) => ({
  email: 'User@Example.com',
  password: 'correct horse battery',
  device: { name: 'Pixel', platform: 'android' },
  wrapped_keys: [
    { method: 'password', wrapped_key: b64(72), kdf_params: { kdf: 'argon2id', salt: b64(16) } },
    { method: 'recovery', wrapped_key: b64(72), kdf_params: { kdf: 'hkdf' } },
  ],
  ...over,
});
const record = (id, baseVersion, over = {}) => ({
  record_id: id, base_version: baseVersion,
  ciphertext: b64(64), nonce: b64(24), ...over,
});

// ----------------------------------------------------------------
test('validation helpers', () => {
  assert.equal(normalizeEmail('  A@B.Co '), 'a@b.co');
  assert.equal(normalizeEmail('not-an-email'), null);
  assert.equal(normalizeEmail('a@b'), null);
  assert.equal(normalizeEmail(42), null);
  assert.equal(validatePassword('short'), null);
  assert.equal(validatePassword('long enough password'), 'long enough password');
  assert.equal(validatePassword('x'.repeat(257)), null);
  assert.equal(decodeBase64('!!!not base64!!!'), null);
  assert.equal(decodeBase64(b64(10), { min: 16 }), null);
  assert.equal(decodeBase64(b64(20), { min: 16 }).length, 20);
  assert.deepEqual(SYNC_COLLECTIONS, ['bookmarks', 'tabs', 'settings']);
  assert.equal(SYNC_LIMITS.quotaBytes, 10 * 1024 * 1024);
  assert.equal(SYNC_LIMITS.maxDevices, 5);
  assert.equal(SYNC_LIMITS.batchMaxRecords, 500);
  assert.equal(SYNC_LIMITS.batchMaxCiphertextBytes, 1024 * 1024);
});

test('scrypt password hash round-trip, wrong password rejected', async () => {
  const stored = await hashPassword('correct horse battery', CHEAP_SCRYPT);
  assert.match(stored, /^scrypt\$1024\$8\$1\$/);
  assert.equal(await verifyPassword('correct horse battery', stored), true);
  assert.equal(await verifyPassword('wrong password here', stored), false);
  assert.equal(await verifyPassword('correct horse battery', 'garbage'), false);
  // Production defaults stay strong (N=32768) even though the
  // tests inject cheap parameters.
  const prod = await hashPassword('correct horse battery');
  assert.match(prod, /^scrypt\$32768\$8\$1\$/);
});

test('flag off / no DATABASE_URL: every sync route is 503', async () => {
  for (const env of [{}, { ZEN_SYNC_ENABLED: 'true' }, { DATABASE_URL: 'postgres://u:p@localhost/db' }]) {
    const service = createSyncService({ env, scryptParams: CHEAP_SCRYPT });
    assert.equal(await service.init(), false);
    const { app, dispatch } = fakeApp();
    service.registerRoutes(app);
    for (const [method, path] of [
      ['GET', '/api/sync/status'],
      ['POST', '/api/sync/register'],
      ['POST', '/api/sync/login'],
      ['GET', '/api/sync/bookmarks'],
      ['POST', '/api/sync/bookmarks/batch'],
    ]) {
      const res = await dispatch(method, path, { body: {} });
      assert.equal(res.statusCode, 503, `${method} ${path}`);
      assert.equal(res.body.error, 'sync_disabled');
      assert.equal(res.body.enabled, false);
    }
    await service.close();
  }
});

// ----------------------------------------------------------------
dbTest('register -> login -> keys -> batch -> delta -> conflict -> tombstone', async () => {
  const { dispatch, pool } = await makeService();
  const reg = await dispatch('POST', '/api/sync/register', { body: registerBody() });
  assert.equal(reg.statusCode, 201);
  assert.equal(reg.body.email, 'user@example.com');
  assert.match(reg.body.access_token, /^oat_/);
  assert.match(reg.body.refresh_token, /^ort_/);
  assert.equal(reg.body.wrapped_keys.length, 2);
  assert.equal(reg.body.quotas.quota_bytes, SYNC_LIMITS.quotaBytes);
  const token = reg.body.access_token;

  // Tokens and passwords are never stored in plaintext.
  const sessions = await pool.query('SELECT access_token_hash, refresh_token_hash FROM sync_sessions');
  assert.notEqual(sessions.rows[0].access_token_hash, token);
  assert.match(sessions.rows[0].access_token_hash, /^[0-9a-f]{64}$/);
  const accounts = await pool.query('SELECT password_hash FROM sync_accounts');
  assert.match(accounts.rows[0].password_hash, /^scrypt\$/);

  // Duplicate registration and bad login are clean errors.
  const dup = await dispatch('POST', '/api/sync/register', { body: registerBody() });
  assert.equal(dup.statusCode, 409);
  assert.equal(dup.body.error, 'email_already_registered');
  const badLogin = await dispatch('POST', '/api/sync/login',
    { body: { email: 'user@example.com', password: 'wrong password!' } });
  assert.equal(badLogin.statusCode, 401);
  assert.equal(badLogin.body.error, 'invalid_credentials');
  const ghostLogin = await dispatch('POST', '/api/sync/login',
    { body: { email: 'ghost@example.com', password: 'wrong password!' } });
  assert.equal(ghostLogin.statusCode, 401);
  assert.equal(ghostLogin.body.error, 'invalid_credentials');

  // Login reusing the same device keeps one device.
  const login = await dispatch('POST', '/api/sync/login', {
    body: { email: 'user@example.com', password: 'correct horse battery', device_id: reg.body.device_id },
  });
  assert.equal(login.statusCode, 200);
  assert.equal(login.body.device_id, reg.body.device_id);
  assert.equal(login.body.wrapped_keys.length, 2);

  // No auth / bad collection.
  assert.equal((await dispatch('GET', '/api/sync/bookmarks')).statusCode, 401);
  const badCollection = await dispatch('GET', '/api/sync/history', { token });
  assert.equal(badCollection.statusCode, 404);
  assert.equal(badCollection.body.error, 'unknown_collection');

  // First batch: two bookmarks at base_version 0.
  const batch1 = await dispatch('POST', '/api/sync/bookmarks/batch', {
    token, body: { records: [record('bm-1', 0), record('bm-2', 0)] },
  });
  assert.equal(batch1.statusCode, 200);
  assert.deepEqual(batch1.body.results.map((r) => r.version), [1, 1]);
  assert.ok(batch1.body.storage_bytes > 0);

  // Delta from 0, then from the cursor (empty), pagination.
  const delta = await dispatch('GET', '/api/sync/bookmarks', { token, query: { since: '0' } });
  assert.equal(delta.body.records.length, 2);
  assert.equal(delta.body.has_more, false);
  const empty = await dispatch('GET', '/api/sync/bookmarks',
    { token, query: { since: String(delta.body.next_cursor) } });
  assert.equal(empty.body.records.length, 0);
  const page = await dispatch('GET', '/api/sync/bookmarks',
    { token, query: { since: '0', limit: '1' } });
  assert.equal(page.body.records.length, 1);
  assert.equal(page.body.has_more, true);

  // Stale base_version: whole batch 409s, nothing is written.
  const conflict = await dispatch('POST', '/api/sync/bookmarks/batch', {
    token, body: { records: [record('bm-1', 0), record('bm-3', 0)] },
  });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.body.error, 'version_conflict');
  assert.deepEqual(conflict.body.conflicts.map((c) => [c.record_id, c.current_version]),
    [['bm-1', 1]]);
  const after = await dispatch('GET', '/api/sync/bookmarks', { token, query: { since: '0' } });
  assert.equal(after.body.records.length, 2, 'bm-3 must not be written on conflict');

  // Correct base_version updates; tombstone deletes ciphertext.
  const update = await dispatch('POST', '/api/sync/bookmarks/batch', {
    token, body: { records: [record('bm-1', 1)] },
  });
  assert.equal(update.body.results[0].version, 2);
  const tomb = await dispatch('POST', '/api/sync/bookmarks/batch', {
    token,
    body: { records: [{ record_id: 'bm-2', base_version: 1, deleted: true }] },
  });
  assert.equal(tomb.statusCode, 200);
  const delta2 = await dispatch('GET', '/api/sync/bookmarks',
    { token, query: { since: String(delta.body.next_cursor) } });
  const tombstone = delta2.body.records.find((r) => r.record_id === 'bm-2');
  assert.equal(tombstone.deleted, true);
  assert.equal(tombstone.ciphertext, null);
  assert.equal(tombstone.nonce, null);

  // Tombstone with ciphertext, plaintext-shaped payloads and
  // duplicate ids are rejected before touching the database.
  for (const [body, error] of [
    [{ records: [{ record_id: 'bm-9', base_version: 0, deleted: true, ciphertext: b64(32), nonce: b64(24) }] }, 'tombstone_has_ciphertext'],
    [{ records: [{ record_id: 'bm-9', base_version: 0, ciphertext: 'https://example.com/', nonce: b64(24) }] }, 'invalid_ciphertext'],
    [{ records: [record('bm-9', 0), record('bm-9', 0)] }, 'duplicate_record_id'],
    [{ records: [] }, 'invalid_batch'],
  ]) {
    const res = await dispatch('POST', '/api/sync/bookmarks/batch', { token, body });
    assert.equal(res.statusCode, 400, error);
    assert.equal(res.body.error, error);
  }

  // Account summary counts live records only.
  const account = await dispatch('GET', '/api/sync/account', { token });
  assert.equal(account.body.collections.bookmarks, 1);
  assert.equal(account.body.device_count, 1);
});

dbTest('wrapped keys: opaque round-trip with version conflicts', async () => {
  const { dispatch } = await makeService();
  const reg = await dispatch('POST', '/api/sync/register',
    { body: registerBody({ wrapped_keys: [] }) });
  const token = reg.body.access_token;
  const put1 = await dispatch('PUT', '/api/sync/keys', {
    token,
    body: { keys: [{ method: 'password', wrapped_key: b64(72), kdf_params: { kdf: 'argon2id' }, base_version: 0 }] },
  });
  assert.equal(put1.statusCode, 200);
  assert.deepEqual(put1.body.keys, [{ method: 'password', version: 1 }]);
  const stale = await dispatch('PUT', '/api/sync/keys', {
    token,
    body: { keys: [{ method: 'password', wrapped_key: b64(72), base_version: 0 }] },
  });
  assert.equal(stale.statusCode, 409);
  assert.deepEqual(stale.body.conflicts, [{ method: 'password', current_version: 1 }]);
  const keys = await dispatch('GET', '/api/sync/keys', { token });
  assert.equal(keys.body.wrapped_keys[0].method, 'password');
  assert.equal(keys.body.wrapped_keys[0].stale, false);
  const badMethod = await dispatch('PUT', '/api/sync/keys', {
    token, body: { keys: [{ method: 'sms', wrapped_key: b64(72), base_version: 0 }] },
  });
  assert.equal(badMethod.statusCode, 400);
});

dbTest('refresh rotation, grace retry, reuse revokes session', async () => {
  const { dispatch, advance } = await makeService();
  const reg = await dispatch('POST', '/api/sync/register', { body: registerBody() });
  const r1 = reg.body.refresh_token;
  const rot1 = await dispatch('POST', '/api/sync/refresh', { body: { refresh_token: r1 } });
  assert.equal(rot1.statusCode, 200);
  assert.notEqual(rot1.body.refresh_token, r1);
  // Immediate retry with the old token (lost reply) still works.
  const retry = await dispatch('POST', '/api/sync/refresh', { body: { refresh_token: r1 } });
  assert.equal(retry.statusCode, 200);
  // After the grace window the rotated-out token is theft.
  advance(61 * 1000);
  const reuse = await dispatch('POST', '/api/sync/refresh', { body: { refresh_token: r1 } });
  assert.equal(reuse.statusCode, 401);
  // Session is gone: even the latest refresh token now fails.
  const after = await dispatch('POST', '/api/sync/refresh',
    { body: { refresh_token: retry.body.refresh_token } });
  assert.equal(after.statusCode, 401);
  const account = await dispatch('GET', '/api/sync/account',
    { token: retry.body.access_token });
  assert.equal(account.statusCode, 401);
});

dbTest('device limit, revoke, logout', async () => {
  const { dispatch } = await makeService();
  const reg = await dispatch('POST', '/api/sync/register', { body: registerBody() });
  const loginAsNewDevice = () => dispatch('POST', '/api/sync/login', {
    body: { email: 'user@example.com', password: 'correct horse battery', device: { name: 'Other' } },
  });
  const devices = [reg.body.device_id];
  for (let i = 0; i < 4; i += 1) {
    const res = await loginAsNewDevice();
    assert.equal(res.statusCode, 200);
    devices.push(res.body.device_id);
  }
  const sixth = await loginAsNewDevice();
  assert.equal(sixth.statusCode, 403);
  assert.equal(sixth.body.error, 'device_limit');

  const token = reg.body.access_token;
  const list = await dispatch('GET', '/api/sync/devices', { token });
  assert.equal(list.body.devices.filter((d) => !d.revoked).length, 5);
  assert.equal(list.body.devices.find((d) => d.current).device_id, reg.body.device_id);

  // Revoking frees a slot; the revoked device cannot log back
  // in under its old id.
  const revoke = await dispatch('POST', `/api/sync/devices/${devices[4]}/revoke`, { token });
  assert.equal(revoke.statusCode, 200);
  const relogin = await dispatch('POST', '/api/sync/login', {
    body: { email: 'user@example.com', password: 'correct horse battery', device_id: devices[4] },
  });
  assert.equal(relogin.statusCode, 403);
  assert.equal(relogin.body.error, 'device_revoked');
  assert.equal((await loginAsNewDevice()).statusCode, 200);

  // Logout by refresh token kills that session.
  const out = await dispatch('POST', '/api/sync/logout',
    { body: { refresh_token: reg.body.refresh_token } });
  assert.equal(out.statusCode, 204);
  assert.equal((await dispatch('GET', '/api/sync/account', { token })).statusCode, 401);
});

dbTest('batch limits and storage quota', async () => {
  const { dispatch } = await makeService();
  const reg = await dispatch('POST', '/api/sync/register', { body: registerBody() });
  const token = reg.body.access_token;
  const tooMany = await dispatch('POST', '/api/sync/tabs/batch', {
    token,
    body: { records: Array.from({ length: 501 }, (_, i) => record(`t-${i}`, 0)) },
  });
  assert.equal(tooMany.statusCode, 413);
  assert.equal(tooMany.body.error, 'batch_too_large');
  const tooBig = await dispatch('POST', '/api/sync/tabs/batch', {
    token,
    body: {
      records: [0, 1, 2].map((i) => record(`big-${i}`, 0,
        { ciphertext: b64(400 * 1024) })),
    },
  });
  assert.equal(tooBig.statusCode, 413);
  assert.equal(tooBig.body.error, 'batch_too_large');
  // Fill towards the 10 MB quota with 1 MB batches; the batch
  // that would cross it is rejected whole.
  let last;
  for (let i = 0; i < 12; i += 1) {
    last = await dispatch('POST', '/api/sync/settings/batch', {
      token,
      body: {
        records: [0, 1].map((j) => record(`s-${i}-${j}`, 0,
          { ciphertext: b64(500 * 1024) })),
      },
    });
    if (last.statusCode !== 200) break;
  }
  assert.equal(last.statusCode, 413);
  assert.equal(last.body.error, 'quota_exceeded');
  assert.equal(last.body.quota_bytes, SYNC_LIMITS.quotaBytes);
  const account = await dispatch('GET', '/api/sync/account', { token });
  assert.ok(account.body.storage_bytes <= SYNC_LIMITS.quotaBytes);
});

dbTest('export is ciphertext-only; account deletion wipes everything', async () => {
  const { dispatch, pool } = await makeService();
  const reg = await dispatch('POST', '/api/sync/register', { body: registerBody() });
  const token = reg.body.access_token;
  await dispatch('POST', '/api/sync/bookmarks/batch',
    { token, body: { records: [record('bm-1', 0)] } });
  const exp = await dispatch('GET', '/api/sync/export', { token });
  assert.equal(exp.statusCode, 200);
  assert.equal(exp.body.format, 'oxyzen-sync-export');
  assert.equal(exp.body.collections.bookmarks.length, 1);
  assert.equal(exp.body.wrapped_keys.length, 2);
  assert.ok(!JSON.stringify(exp.body).includes('correct horse'));

  const noConfirm = await dispatch('DELETE', '/api/sync/account',
    { token, body: { password: 'correct horse battery' } });
  assert.equal(noConfirm.statusCode, 400);
  const wrongPw = await dispatch('DELETE', '/api/sync/account',
    { token, body: { password: 'wrong password!', confirm: 'DELETE' } });
  assert.equal(wrongPw.statusCode, 401);
  const del = await dispatch('DELETE', '/api/sync/account',
    { token, body: { password: 'correct horse battery', confirm: 'DELETE' } });
  assert.equal(del.statusCode, 204);
  for (const table of ['sync_accounts', 'sync_devices', 'sync_sessions',
    'sync_wrapped_keys', 'sync_records', 'sync_audit']) {
    const rows = await pool.query(`SELECT COUNT(*) AS c FROM ${table}`);
    assert.equal(Number(rows.rows[0].c), 0, table);
  }
  assert.equal((await dispatch('GET', '/api/sync/account', { token })).statusCode, 401);
});

dbTest('email verification gate + password reset marks key stale', async () => {
  const { dispatch, mail } = await makeService({
    ZEN_SYNC_REQUIRE_EMAIL_VERIFICATION: 'true',
    ZEN_SYNC_MAIL_WEBHOOK_URL: 'https://mail.example.test/hook',
  });
  const reg = await dispatch('POST', '/api/sync/register', { body: registerBody() });
  const token = reg.body.access_token;
  // Data endpoints are gated until verified; account is not.
  const gated = await dispatch('POST', '/api/sync/bookmarks/batch',
    { token, body: { records: [record('bm-1', 0)] } });
  assert.equal(gated.statusCode, 403);
  assert.equal(gated.body.error, 'email_not_verified');
  assert.equal((await dispatch('GET', '/api/sync/account', { token })).statusCode, 200);
  // The verification token arrived via the mail webhook only.
  await new Promise((r) => setTimeout(r, 20));
  const verifyMail = mail.find((m) => m.kind === 'verify_email');
  assert.ok(verifyMail, 'verify mail sent');
  const verify = await dispatch('POST', '/api/sync/verify-email',
    { body: { email: 'user@example.com', token: verifyMail.token } });
  assert.equal(verify.statusCode, 200);
  // Token is single-use.
  const again = await dispatch('POST', '/api/sync/verify-email',
    { body: { email: 'user@example.com', token: verifyMail.token } });
  assert.equal(again.statusCode, 400);
  const ok = await dispatch('POST', '/api/sync/bookmarks/batch',
    { token, body: { records: [record('bm-1', 0)] } });
  assert.equal(ok.statusCode, 200);

  // Reset: generic 202 even for unknown emails, token by mail,
  // sessions revoked, password wrapped key marked stale.
  const unknown = await dispatch('POST', '/api/sync/password/reset-request',
    { body: { email: 'ghost@example.com' } });
  assert.equal(unknown.statusCode, 202);
  await dispatch('POST', '/api/sync/password/reset-request',
    { body: { email: 'user@example.com' } });
  await new Promise((r) => setTimeout(r, 20));
  const resetMail = mail.find((m) => m.kind === 'password_reset');
  assert.ok(resetMail, 'reset mail sent');
  const reset = await dispatch('POST', '/api/sync/password/reset', {
    body: { email: 'user@example.com', token: resetMail.token, new_password: 'brand new password' },
  });
  assert.equal(reset.statusCode, 200);
  assert.equal((await dispatch('GET', '/api/sync/account', { token })).statusCode, 401);
  const login = await dispatch('POST', '/api/sync/login', {
    body: { email: 'user@example.com', password: 'brand new password', device_id: reg.body.device_id },
  });
  assert.equal(login.statusCode, 200);
  const pwKey = login.body.wrapped_keys.find((k) => k.method === 'password');
  const recKey = login.body.wrapped_keys.find((k) => k.method === 'recovery');
  assert.equal(pwKey.stale, true);
  assert.equal(recKey.stale, false);
});

dbTest('login lockout after repeated failures', async () => {
  const { dispatch, advance } = await makeService();
  await dispatch('POST', '/api/sync/register', { body: registerBody() });
  for (let i = 0; i < 5; i += 1) {
    const res = await dispatch('POST', '/api/sync/login',
      { body: { email: 'user@example.com', password: 'wrong password!' } });
    assert.equal(res.statusCode, 401);
  }
  const locked = await dispatch('POST', '/api/sync/login',
    { body: { email: 'user@example.com', password: 'correct horse battery' } });
  assert.equal(locked.statusCode, 429);
  assert.equal(locked.body.error, 'account_locked');
  advance(61 * 1000);
  const ok = await dispatch('POST', '/api/sync/login',
    { body: { email: 'user@example.com', password: 'correct horse battery' } });
  assert.equal(ok.statusCode, 200);
});

dbTest('registration closed / account cap', async () => {
  const closed = await makeService({ ZEN_SYNC_REGISTRATION_OPEN: 'false' });
  const res = await closed.dispatch('POST', '/api/sync/register', { body: registerBody() });
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.error, 'registration_closed');
  const capped = await makeService({ ZEN_SYNC_MAX_ACCOUNTS: '1' });
  assert.equal((await capped.dispatch('POST', '/api/sync/register',
    { body: registerBody() })).statusCode, 201);
  const second = await capped.dispatch('POST', '/api/sync/register',
    { body: registerBody({ email: 'second@example.com' }) });
  assert.equal(second.statusCode, 403);
});

dbTest('status endpoint describes the contract', async () => {
  const { dispatch } = await makeService();
  const res = await dispatch('GET', '/api/sync/status');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.enabled, true);
  assert.deepEqual(res.body.collections, ['bookmarks', 'tabs', 'settings']);
  assert.equal(res.headers['cache-control'], 'no-store');
});

dbTest('QR pairing: approve transfers only ciphertext, claim is one-time', async () => {
  const { dispatch, pool, advance } = await makeService();
  const reg = await dispatch('POST', '/api/sync/register', { body: registerBody() });
  const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKey = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const start = await dispatch('POST', '/api/sync/pairing/start', {
    body: { public_key: publicKey, device: { name: 'New phone', platform: 'android' } },
  });
  assert.equal(start.statusCode, 201);
  assert.match(start.body.qr_payload, /^oxyzen-pair:v1:/);
  const pending = await dispatch('POST', '/api/sync/pairing/poll', {
    body: { pairing_id: start.body.pairing_id, pairing_secret: start.body.pairing_secret },
  });
  assert.equal(pending.statusCode, 202);

  // Old device encrypts a dummy master key to the new public key.
  const { pairingEncrypt } = await import('./zen-sync.js');
  const encryptedMasterKey = pairingEncrypt(publicKey, start.body.pairing_id,
    Buffer.alloc(32, 7));
  const approve = await dispatch('POST', '/api/sync/pairing/approve', {
    token: reg.body.access_token,
    body: {
      pairing_id: start.body.pairing_id,
      pairing_secret: start.body.pairing_secret,
      encrypted_master_key: encryptedMasterKey,
    },
  });
  assert.equal(approve.statusCode, 200);
  const stored = await pool.query(
    'SELECT encrypted_master_key, encrypted_session FROM sync_pairing_sessions');
  assert.ok(!stored.rows[0].encrypted_session.includes('oat_'));

  const claim = await dispatch('POST', '/api/sync/pairing/poll', {
    body: { pairing_id: start.body.pairing_id, pairing_secret: start.body.pairing_secret },
  });
  assert.equal(claim.statusCode, 200);
  const decrypt = (blob) => {
    const obj = JSON.parse(Buffer.from(blob, 'base64').toString('utf8'));
    const ephemeral = crypto.createPublicKey({
      key: Buffer.from(obj.ephemeral_public_key, 'base64'), format: 'der', type: 'spki',
    });
    const shared = crypto.diffieHellman({ privateKey: pair.privateKey, publicKey: ephemeral });
    const key = Buffer.from(crypto.hkdfSync('sha256', shared,
      Buffer.from(start.body.pairing_id), Buffer.from('oxyzen-pair-v1'), 32));
    const raw = Buffer.from(obj.ciphertext, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key,
      Buffer.from(obj.nonce, 'base64'));
    decipher.setAAD(Buffer.from(`oxyzen-pair-v1:${start.body.pairing_id}`));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    return Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]);
  };
  assert.deepEqual(decrypt(claim.body.encrypted_master_key), Buffer.alloc(32, 7));
  const session = JSON.parse(decrypt(claim.body.encrypted_session).toString('utf8'));
  assert.equal(session.email, 'user@example.com');
  assert.match(session.access_token, /^oat_/);
  const again = await dispatch('POST', '/api/sync/pairing/poll', {
    body: { pairing_id: start.body.pairing_id, pairing_secret: start.body.pairing_secret },
  });
  assert.equal(again.statusCode, 409);

  const start2 = await dispatch('POST', '/api/sync/pairing/start', {
    body: { public_key: publicKey, device: { name: 'Late', platform: 'android' } },
  });
  advance(6 * 60 * 1000);
  const expired = await dispatch('POST', '/api/sync/pairing/poll', {
    body: { pairing_id: start2.body.pairing_id, pairing_secret: start2.body.pairing_secret },
  });
  assert.equal(expired.statusCode, 410);
});

dbTest('recovery key rotation replaces wrap and revoke deletes it', async () => {
  const { dispatch } = await makeService();
  const reg = await dispatch('POST', '/api/sync/register', { body: registerBody() });
  const token = reg.body.access_token;
  const before = (await dispatch('GET', '/api/sync/keys', { token })).body
    .wrapped_keys.find((k) => k.method === 'recovery');
  const rotated = await dispatch('PUT', '/api/sync/keys', {
    token,
    body: { keys: [{ method: 'recovery', wrapped_key: b64(72),
      kdf_params: { kdf: 'hkdf-sha256' }, base_version: before.version }] },
  });
  assert.equal(rotated.statusCode, 200);
  const after = (await dispatch('GET', '/api/sync/keys', { token })).body
    .wrapped_keys.find((k) => k.method === 'recovery');
  assert.notEqual(after.wrapped_key, before.wrapped_key);
  assert.equal(after.version, before.version + 1);
  const revoked = await dispatch('DELETE', '/api/sync/keys/recovery', { token });
  assert.equal(revoked.statusCode, 200);
  assert.equal(revoked.body.revoked, true);
  const keys = (await dispatch('GET', '/api/sync/keys', { token })).body.wrapped_keys;
  assert.equal(keys.some((k) => k.method === 'recovery'), false);
  assert.equal(keys.some((k) => k.method === 'password'), true);
});
