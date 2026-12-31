// Audit 2026-12-31 (Z1-Z5 + Zen/server Medium/Low) regression
// tests. Run: node --test zen-pro.test.js
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-pro-test-'));
process.env.ZEN_PRO_STORE_FILE = path.join(tmpDir, 'store.json');
process.env.ZEN_PRO_ENABLED = 'true';
process.env.ZEN_PRO_SECRET = 'test-secret';
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
process.env.ZEN_OWNER_CODE_SHA256 = sha('owner-code-123456');

const zp = await import('./zen-pro.js');

function fakeReq({ headers = {}, body = {}, ip = '1.2.3.4' } = {}) {
  return {
    headers, body, ip,
    get(name) { return headers[String(name).toLowerCase()]; },
  };
}
function fakeRes() {
  const res = {
    statusCode: 200, body: null, headers: {}, listeners: {},
    set(k, v) { this.headers[k] = v; return this; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; this.emitFinish(); return this; },
    end() { this.emitFinish(); return this; },
    on(event, fn) { (this.listeners[event] ||= []).push(fn); },
    emitFinish() { (this.listeners.finish || []).forEach((fn) => fn()); },
  };
  return res;
}
function runGate(gate, req) {
  return new Promise((resolve) => {
    const res = fakeRes();
    gate(req, res, () => resolve({ res, next: true }));
    if (res.body) resolve({ res, next: false });
  });
}
function readStore() {
  // zen-store.js envelope: {__zenStore:{...}, data:{...}}
  const parsed = JSON.parse(fs.readFileSync(process.env.ZEN_PRO_STORE_FILE, 'utf8'));
  return parsed.data || parsed;
}
const month = () => {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

beforeEach(() => {
  fs.rmSync(process.env.ZEN_PRO_STORE_FILE, { force: true });
  fs.rmSync(`${process.env.ZEN_PRO_STORE_FILE}.bak`, { force: true });
  zp._resetStoreCacheForTests();
  zp._resetAgentTasksForTests();
  delete process.env.ZEN_OWNER_CODE_SCRYPT;
  process.env.ZEN_PRO_ENABLED = 'true';
});

test('Z1: express.json() is registered before Zen Pro routes', () => {
  const server = fs.readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  const jsonAt = server.indexOf('app.use(express.json(');
  const routesAt = server.indexOf('registerZenProRoutes(app');
  assert.ok(jsonAt > -1 && routesAt > -1 && jsonAt < routesAt);
  assert.match(server, /app\.post\('\/api\/chat\/title'/);
  assert.doesNotMatch(server, /details: error\.message/);
  assert.doesNotMatch(server, /version: '3\.4\.1'/);
});

test('owner: legacy sha256 still works, scrypt preferred path works', () => {
  assert.equal(zp.isOwner(fakeReq({ headers: { 'x-zen-owner-code': 'owner-code-123456' } })), true);
  assert.equal(zp.isOwner(fakeReq({ headers: { 'x-zen-owner-code': 'wrong' } })), false);
  process.env.ZEN_OWNER_CODE_SCRYPT = zp.hashOwnerCode('a-long-random-owner-code');
  zp._resetStoreCacheForTests();
  assert.equal(zp.isOwner(fakeReq({ headers: { 'x-zen-owner-code': 'a-long-random-owner-code' } })), true);
  assert.equal(zp.isOwner(fakeReq({ headers: { 'x-zen-owner-code': 'a-long-random-owner-codf' } })), false);
});

test('quota: reserves, refunds on >=400, 402 when exhausted', async () => {
  const gate = zp.zenProGate('summary');
  const req = fakeReq({ headers: { 'x-zen-install': 'install-a' } });
  const { res, next } = await runGate(gate, req);
  assert.equal(next, true);
  assert.equal(readStore().usage[`${month()}:${sha('install-a')}`].summary, 1);
  res.statusCode = 502; res.emitFinish(); // upstream failure refunds
  assert.equal(readStore().usage[`${month()}:${sha('install-a')}`].summary, 0);

  for (let i = 0; i < zp.FREE_LIMITS.summary; i += 1) {
    const r = await runGate(gate, fakeReq({ headers: { 'x-zen-install': 'install-a' } }));
    assert.equal(r.next, true);
  }
  const blocked = await runGate(gate, fakeReq({ headers: { 'x-zen-install': 'install-a' } }));
  assert.equal(blocked.next, false);
  assert.equal(blocked.res.statusCode, 402);
  assert.equal(blocked.res.body.error, 'zen_pro_limit');
});

test('quota: free IP ceiling blunts install-id rotation', async () => {
  const gate = zp.zenProGate('youtube'); // free limit 3, IP ceiling 9
  for (let i = 0; i < 9; i += 1) {
    const r = await runGate(gate, fakeReq({ headers: { 'x-zen-install': `rot-${i}` } }));
    assert.equal(r.next, true, `rotation ${i}`);
  }
  const blocked = await runGate(gate, fakeReq({ headers: { 'x-zen-install': 'rot-new' } }));
  assert.equal(blocked.res.statusCode, 402);
});

test('quota: flag off fails open, owner bypasses when on', async () => {
  process.env.ZEN_PRO_ENABLED = 'false';
  const gate = zp.zenProGate('message');
  for (let i = 0; i < 40; i += 1) {
    assert.equal((await runGate(gate, fakeReq({}))).next, true);
  }
  process.env.ZEN_PRO_ENABLED = 'true';
  const owner = await runGate(gate, fakeReq({ headers: { 'x-zen-owner-code': 'owner-code-123456' } }));
  assert.equal(owner.next, true);
  assert.equal(owner.res.headers['X-Zen-Owner'], '1');
});

test('Z2: agent gate counts server-side; step:2 cannot bypass', async () => {
  const gate = zp.zenAgentGate();
  const mk = (step, history = [{ role: 'observation', content: 'x' }]) => fakeReq({
    headers: { 'x-zen-install': 'agent-install' },
    body: { goal: 'do the thing', step, history },
  });
  // Attacker claims step 2 from the start: still one charged
  // task, capped at 20 steps, then charged again.
  for (let i = 0; i < zp.AGENT_MAX_STEPS_PER_TASK; i += 1) {
    assert.equal((await runGate(gate, mk(2))).next, true);
  }
  assert.equal(readStore().usage[`${month()}:${sha('agent-install')}`].agent, 1);
  assert.equal((await runGate(gate, mk(2))).next, true); // step 21 = new task
  assert.equal(readStore().usage[`${month()}:${sha('agent-install')}`].agent, 2);
  // A fresh step-1 with empty history is a new task even with
  // the same goal.
  assert.equal((await runGate(gate, mk(1, []))).next, true);
  assert.equal(readStore().usage[`${month()}:${sha('agent-install')}`].agent, 3);
});

test('entitlement binding: token only counts for its install', async () => {
  const publisher = () => ({
    purchases: {
      subscriptionsv2: {
        get: async () => ({
          data: {
            subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
            acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
            lineItems: [{ productId: 'zen_pro', expiryTime: new Date(Date.now() + 86400000).toISOString() }],
            externalAccountIdentifiers: { obfuscatedExternalAccountId: sha('install-a') },
          },
        }),
      },
      subscriptions: { acknowledge: async () => ({}) },
    },
  });
  const ok = await zp.verifyPurchase(publisher, 'token-1', 'install-a');
  assert.equal(ok.pro, true);
  assert.ok(zp.readEntitlement(ok.entitlement, 'install-a'));
  assert.equal(zp.readEntitlement(ok.entitlement, 'install-b'), null);
  assert.equal(zp.readEntitlement(ok.entitlement, ''), null);
  // Same token presented from another install: refused, and the
  // legitimate binding is not revoked/overwritten.
  const shared = await zp.verifyPurchase(publisher, 'token-1', 'install-b');
  assert.equal(shared.pro, false);
  assert.equal(shared.reason, 'binding_mismatch');
  assert.ok(zp.readEntitlement(ok.entitlement, 'install-a'));
});

test('store: atomic write keeps .bak; prune drops old data', async () => {
  const gate = zp.zenProGate('message');
  await runGate(gate, fakeReq({ headers: { 'x-zen-install': 'install-a' } }));
  assert.ok(fs.existsSync(process.env.ZEN_PRO_STORE_FILE));
  assert.ok(fs.existsSync(`${process.env.ZEN_PRO_STORE_FILE}.bak`));
  const store = {
    usage: { '2020-01:x': { message: 5 }, [`${month()}:x`]: { message: 1 } },
    revoked: { old: Date.now() - 500 * 86400000, fresh: Date.now() },
    entitlements: {
      old: { expiry: Date.now() - 200 * 86400000 },
      fresh: { expiry: Date.now() + 86400000 },
    },
  };
  zp.pruneStore(store);
  assert.deepEqual(Object.keys(store.usage), [`${month()}:x`]);
  assert.deepEqual(Object.keys(store.revoked), ['fresh']);
  assert.deepEqual(Object.keys(store.entitlements), ['fresh']);
});

test('search template validation (Z3)', () => {
  assert.equal(zp.validateSearchTemplate('https://example.com/search?q=%s'),
    'https://example.com/search?q=%s');
  for (const bad of [
    'http://example.com/search?q=%s', // cleartext
    'https://example.com/search?q=%s&x=%s', // two placeholders
    'https://example.com/search', // none
    'https://localhost/search?q=%s',
    'https://192.168.1.1/search?q=%s',
    'https://user:pass@example.com/search?q=%s',
    'javascript:alert(%s)',
  ]) {
    assert.equal(zp.validateSearchTemplate(bad), null, bad);
  }
  assert.equal(zp.isSafeHttpUrl('https://example.com/'), true);
  assert.equal(zp.isSafeHttpUrl('file:///etc/passwd'), false);
  assert.equal(zp.escapeHtml('<a href="x">'), '&lt;a href=&quot;x&quot;&gt;');
});

test('entitlement routes read JSON body (Z1 handler level)', async () => {
  const handlers = {};
  const fakeApp = {
    get: (route, ...fns) => { handlers[`GET ${route}`] = fns; },
    post: (route, ...fns) => { handlers[`POST ${route}`] = fns; },
  };
  zp.registerZenProRoutes(fakeApp, () => { throw new Error('no publisher'); });
  const run = async (key, req) => {
    const res = fakeRes();
    for (const fn of handlers[key]) {
      let advanced = false;
      await fn(req, res, () => { advanced = true; });
      if (!advanced) break;
    }
    return res;
  };
  // Owner by body (dead before Z1 fix).
  let res = await run('POST /api/entitlement/owner',
    fakeReq({ body: { ownerCode: 'owner-code-123456' } }));
  assert.equal(res.body.owner, true);
  // Verify without Play key: configured-off response, not a
  // spurious "missing token" from an unparsed body.
  delete process.env.PLAY_STORE_KEY_JSON;
  res = await run('POST /api/entitlement/verify',
    fakeReq({ body: { purchaseToken: 'tok', installId: 'install-a' } }));
  assert.equal(res.body.reason, 'not_configured');
  // RTDN with a body: ack 204.
  res = await run('POST /api/play/rtdn', fakeReq({
    body: { message: { data: Buffer.from(JSON.stringify({})).toString('base64') } },
  }));
  assert.equal(res.statusCode, 204);
});

test('store export/import routes are owner-only', async () => {
  const handlers = {};
  const fakeApp = {
    get: (route, ...fns) => { handlers[`GET ${route}`] = fns; },
    post: (route, ...fns) => { handlers[`POST ${route}`] = fns; },
  };
  zp.registerZenProRoutes(fakeApp, () => { throw new Error('no publisher'); });
  const run = async (key, req) => {
    const res = fakeRes();
    for (const fn of handlers[key]) {
      let advanced = false;
      await fn(req, res, () => { advanced = true; });
      if (!advanced) break;
    }
    return res;
  };
  // No owner code: export and import both refuse.
  let res = await run('GET /api/entitlement/store-export', fakeReq({}));
  assert.equal(res.statusCode, 403);
  res = await run('POST /api/entitlement/store-import',
    fakeReq({ body: { format: 'zen-store-export', docs: {} } }));
  assert.equal(res.statusCode, 403);
  // Owner: export carries the zen_pro document + backend status.
  res = await run('GET /api/entitlement/store-export',
    fakeReq({ headers: { 'x-zen-owner-code': 'owner-code-123456' } }));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.format, 'zen-store-export');
  assert.ok(res.body.docs.zen_pro);
  assert.equal(res.body.status.backend, 'file'); // no DATABASE_URL in tests
  assert.equal(res.body.status.durable, false);
  // Owner import of that snapshot round-trips; garbage is 400.
  const snapshot = res.body;
  res = await run('POST /api/entitlement/store-import', fakeReq({
    headers: { 'x-zen-owner-code': 'owner-code-123456' }, body: snapshot,
  }));
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.imported.includes('zen_pro'));
  res = await run('POST /api/entitlement/store-import', fakeReq({
    headers: { 'x-zen-owner-code': 'owner-code-123456' }, body: { nope: true },
  }));
  assert.equal(res.statusCode, 400);
  // Status route reports the store backend (owner can verify
  // DATABASE_URL took effect without seeing any secret).
  res = await run('GET /api/entitlement/status', fakeReq({}));
  assert.deepEqual(res.body.store, { backend: 'file', durable: false });
});
