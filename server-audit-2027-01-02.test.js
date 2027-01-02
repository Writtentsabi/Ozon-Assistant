// Regression tests for the 2027-01-02 server audit
// (H1-H4, M1-M9, Low). Behaviour tests for zen-pro/zen-store;
// static source checks for server.js (it boots listeners/bots).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-audit0102-'));
process.env.ZEN_PRO_STORE_FILE = path.join(tmpDir, 'store.json');
process.env.ZEN_PRO_ENABLED = 'true';
process.env.ZEN_PRO_SECRET = 'test-secret-that-is-at-least-32-chars-long';
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
process.env.ZEN_OWNER_CODE_SHA256 = sha('owner-code-123456');
delete process.env.ZEN_GLOBAL_DAILY_COST_UNITS;

const zp = await import('./zen-pro.js');
const store = await import('./zen-store.js');
const server = fs.readFileSync(new URL('./server.js', import.meta.url), 'utf8');
const zenPro = fs.readFileSync(new URL('./zen-pro.js', import.meta.url), 'utf8');

function fakeReq({ headers = {}, body = {}, ip = '1.2.3.4', query = {} } = {}) {
  return { headers, body, ip, query,
    get(name) { return headers[String(name).toLowerCase()]; } };
}
function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {}, listeners: {},
    set(k, v) { this.headers[k] = v; return this; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; this.emitFinish(); return this; },
    end() { this.emitFinish(); return this; },
    on(event, fn) { (this.listeners[event] ||= []).push(fn); },
    emitFinish() { (this.listeners.finish || []).forEach((fn) => fn()); },
  };
}
async function runGate(gate, req) {
  const result = await new Promise((resolve) => {
    const res = fakeRes();
    gate(req, res, () => resolve({ res, next: true }));
    if (res.body) resolve({ res, next: false });
  });
  await store.flushStore();
  return result;
}
beforeEach(async () => {
  fs.rmSync(process.env.ZEN_PRO_STORE_FILE, { force: true });
  fs.rmSync(`${process.env.ZEN_PRO_STORE_FILE}.bak`, { force: true });
  zp._resetStoreCacheForTests();
  zp._resetAgentTasksForTests();
  delete process.env.ZEN_OWNER_CODE_SCRYPT;
  delete process.env.ZEN_OWNER_INSTALL_HASHES;
  delete process.env.ZEN_MAX_USAGE_KEYS;
  delete process.env.ZEN_GLOBAL_DAILY_COST_UNITS;
  process.env.ZEN_PRO_ENABLED = 'true';
  process.env.ZEN_PRO_SECRET = 'test-secret-that-is-at-least-32-chars-long';
});

test('M1: IPv6 mapped/NAT64/6to4/Teredo private bypasses are closed', () => {
  for (const bad of [
    'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/',
    'http://[::ffff:7f00:0001]/', 'http://[::ffff:a9fe:a9fe]/',
    'http://[64:ff9b::a9fe:a9fe]/', // NAT64 -> 169.254.169.254
    'http://[64:ff9b:1::7f00:1]/',
    'http://[2002:7f00:1::]/', // 6to4 -> 127.0.0.1
    'http://[2001:0:7f00:1::]/', // Teredo
    'http://[fe80::1]/', 'http://[fd00::1]/', 'http://[::]/',
    'http://2130706433/', 'http://0x7f000001/', 'http://0177.0.0.1/',
    'http://127.1/', 'https://example.test/', 'https://foo.invalid/',
  ]) assert.equal(zp.isSafeHttpUrl(bad), false, bad);
  for (const good of [
    'https://example.com/', 'http://8.8.8.8/',
    'http://[2606:4700:4700::1111]/', 'http://[::ffff:808:808]/',
    'http://[64:ff9b::808:808]/',
  ]) assert.equal(zp.isSafeHttpUrl(good), true, good);
});

test('M1: search template placeholder cannot be in the authority', () => {
  for (const bad of [
    'https://%s.example.com/search',
    'https://example.com.%s/search',
    'https://8.8.8.8/search?q=%s',
    'https://[2606:4700:4700::1111]/search?q=%s',
    'https://example.com:8443/search?q=%s',
    'https://example/search?q=%s',
  ]) assert.equal(zp.validateSearchTemplate(bad), null, bad);
  assert.equal(zp.validateSearchTemplate('https://example.com/search?q=%s'),
    'https://example.com/search?q=%s');
});

test('H2: flag on + weak/missing secret fails closed, owner bypasses', async () => {
  process.env.ZEN_PRO_SECRET = 'short';
  const gate = zp.zenProGate('message');
  const blocked = await runGate(gate, fakeReq({}));
  assert.equal(blocked.next, false);
  assert.equal(blocked.res.statusCode, 503);
  const owner = await runGate(gate,
    fakeReq({ headers: { 'x-zen-owner-code': 'owner-code-123456' } }));
  assert.equal(owner.next, true);
});

test('H2: global daily breaker applies with metering off; weighted', async () => {
  process.env.ZEN_PRO_ENABLED = 'false';
  process.env.ZEN_GLOBAL_DAILY_COST_UNITS = '5';
  const gate = zp.zenProGate('message', null, () => 3);
  assert.equal((await runGate(gate, fakeReq({}))).next, true);
  const blocked = await runGate(gate, fakeReq({}));
  assert.equal(blocked.next, false);
  assert.equal(blocked.res.statusCode, 503);
  assert.equal(blocked.res.body.error, 'zen_daily_capacity');
  // Owner exempt from the breaker.
  const owner = await runGate(gate,
    fakeReq({ headers: { 'x-zen-owner-code': 'owner-code-123456' } }));
  assert.equal(owner.next, true);
});

test('H2/M3: weighted quota charges units, refunds units', async () => {
  const gate = zp.zenProGate('summary', null, () => 4);
  const req = fakeReq({ headers: { 'x-zen-install': 'w-install' } });
  const { res, next } = await runGate(gate, req);
  assert.equal(next, true);
  assert.equal(res.headers['X-Zen-Usage'], 'summary:4/10');
  zp.refundQuota(req);
  await store.flushStore();
  const again = await runGate(gate,
    fakeReq({ headers: { 'x-zen-install': 'w-install' } }));
  assert.equal(again.res.headers['X-Zen-Usage'], 'summary:4/10');
});

test('M3: key-cap admission uses overflow bucket, never evicts', async () => {
  process.env.ZEN_MAX_USAGE_KEYS = '10';
  const gate = zp.zenProGate('message');
  for (let i = 0; i < 30; i += 1) {
    await runGate(gate, fakeReq({
      headers: { 'x-zen-install': `flood-${i}` }, ip: `10.0.0.${i}`,
    }));
  }
  const parsed = JSON.parse(
    fs.readFileSync(process.env.ZEN_PRO_STORE_FILE, 'utf8'));
  const usage = (parsed.data || parsed).usage;
  assert.ok(Object.keys(usage).length <= 11,
    `keys bounded: ${Object.keys(usage).length}`);
  assert.ok(Object.keys(usage).some((k) => k.endsWith(':overflow')));
});

test('H3: RTDN OIDC requires service-account email; secret header-only', async () => {
  process.env.RTDN_OIDC_AUDIENCE = 'https://example.com/rtdn';
  delete process.env.RTDN_OIDC_SERVICE_ACCOUNT_EMAIL;
  delete process.env.RTDN_SHARED_SECRET;
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'x' }))
    .toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: 'https://accounts.google.com', aud: 'https://example.com/rtdn',
    exp: Math.floor(Date.now() / 1000) + 600, email: 'a@b.c',
    email_verified: true,
  })).toString('base64url');
  const token = `${header}.${payload}.fakesig`;
  assert.equal(await zp.rtdnAuthenticated(
    fakeReq({ headers: { authorization: `Bearer ${token}` } })), false);
  delete process.env.RTDN_OIDC_AUDIENCE;
  process.env.RTDN_SHARED_SECRET = 'short';
  assert.equal(await zp.rtdnAuthenticated(
    fakeReq({ headers: { 'x-rtdn-secret': 'short' } })), false);
  process.env.RTDN_SHARED_SECRET = 'a-shared-secret-of-at-least-32-chars';
  assert.equal(await zp.rtdnAuthenticated(fakeReq({
    query: { token: 'a-shared-secret-of-at-least-32-chars' } })), false);
  assert.equal(await zp.rtdnAuthenticated(fakeReq({
    headers: { 'x-rtdn-secret': 'a-shared-secret-of-at-least-32-chars' } })),
    true);
  delete process.env.RTDN_SHARED_SECRET;
});

test('M4: install-hash owner cannot export; scrypt disables legacy SHA', async () => {
  process.env.ZEN_OWNER_INSTALL_HASHES = sha('owner-install');
  const byInstall = fakeReq({ headers: { 'x-zen-install': 'owner-install' } });
  // Audit 203: install-hash owner is opt-in only (bearer value).
  delete process.env.ZEN_OWNER_ALLOW_INSTALL_HASH;
  assert.equal(zp.isOwner(byInstall), false);
  process.env.ZEN_OWNER_ALLOW_INSTALL_HASH = 'true';
  assert.equal(zp.isOwner(byInstall), true);
  delete process.env.ZEN_OWNER_ALLOW_INSTALL_HASH;
  assert.equal(zp.isOwner(byInstall, { codeOnly: true }), false);
  process.env.ZEN_OWNER_CODE_SCRYPT = zp.hashOwnerCode('new-long-owner-code');
  zp._resetStoreCacheForTests();
  // Legacy code no longer works once scrypt is configured.
  assert.equal(zp.isOwner(
    fakeReq({ headers: { 'x-zen-owner-code': 'owner-code-123456' } })), false);
  assert.equal(zp.isOwner(
    fakeReq({ headers: { 'x-zen-owner-code': 'new-long-owner-code' } })), true);
});

test('M9: rebind cap - third rebind in a year is refused', async () => {
  const publisher = () => ({
    purchases: {
      subscriptionsv2: { get: async () => ({ data: {
        subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
        acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
        lineItems: [{ productId: 'zen_pro',
          expiryTime: new Date(Date.now() + 86400000).toISOString() }],
      } }) },
      subscriptions: { acknowledge: async () => ({}) },
    },
  });
  await zp.verifyPurchase(publisher, 'tok-rebinds', 'install-a');
  // Seed two past rebinds + an old binding, then try to move.
  const parsed = JSON.parse(
    fs.readFileSync(process.env.ZEN_PRO_STORE_FILE, 'utf8'));
  const data = parsed.data || parsed;
  const ent = data.entitlements[sha('tok-rebinds')];
  ent.boundAt = Date.now() - 200 * 86400000;
  ent.rebinds = [Date.now() - 100 * 86400000, Date.now() - 50 * 86400000];
  fs.writeFileSync(process.env.ZEN_PRO_STORE_FILE, JSON.stringify(data));
  zp._resetStoreCacheForTests();
  const moved = await zp.verifyPurchase(publisher, 'tok-rebinds', 'install-b');
  assert.equal(moved.pro, false);
  assert.equal(moved.reason, 'binding_mismatch');
});

test('M2: encrypted export round-trips; key loss preserves files', async () => {
  await store._resetStoreForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-store0102-'));
  const file = path.join(dir, 'doc.json');
  process.env.ZEN_STORE_ENCRYPTION_KEY = 'b'.repeat(64);
  try {
    const doc = store.defineDoc('chat_history', { file });
    doc.get().sess = { title: 'secret-title', messages: [] };
    doc.save();
    const snapshot = store.exportSnapshot();
    assert.equal(snapshot.encrypted, true);
    assert.ok(!JSON.stringify(snapshot).includes('secret-title'));
    doc.replace({});
    store.importSnapshot(snapshot);
    assert.equal(doc.get().sess.title, 'secret-title');
    // Lose the key: files preserved, saves refused, no reset.
    const before = fs.readFileSync(file, 'utf8');
    delete process.env.ZEN_STORE_ENCRYPTION_KEY;
    const reloaded = doc.reload();
    assert.deepEqual(reloaded, {});
    assert.ok(doc.loadError);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    doc.get().sess2 = { title: 'x', messages: [] };
    const result = doc.save();
    assert.equal(result.ok, false);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    // Key back: data readable again.
    process.env.ZEN_STORE_ENCRYPTION_KEY = 'b'.repeat(64);
    assert.equal(doc.reload().sess.title, 'secret-title');
  } finally {
    delete process.env.ZEN_STORE_ENCRYPTION_KEY;
    await store._resetStoreForTests();
  }
});

test('H1: GitHub connector never sends the token; poller is fixed-repo', () => {
  const connectorAt = server.indexOf('function githubHeaders()');
  const connectorBlock = server.slice(connectorAt, connectorAt + 700);
  assert.doesNotMatch(connectorBlock, /Authorization/);
  assert.match(server, /is:public/);
  assert.match(server, /repoData\.private === true/);
  // Exactly one token use remains: the fixed OxyZen-Releases poller.
  assert.equal((server.match(/process\.env\.GITHUB_TOKEN/g) || []).length, 2); // if + assign, poller only
  assert.match(server, /api\.github\.com\/repos\/Writtentsabi\/OxyZen-Releases/);
});

test('H4: Telegram DM/group fail-closed, channel rate-limited', () => {
  assert.match(server, /TELEGRAM_ALLOW_PUBLIC_DM/);
  assert.match(server, /telegramChannelAllows/);
  assert.match(server, /TELEGRAM_GROUP_CHAT_HOURLY_LIMIT/);
  assert.doesNotMatch(server,
    /if \(!isPrivateChat && TARGET_GROUP_ID\s*\n\s*&& String\(chatId\) !== String\(TARGET_GROUP_ID\)/);
});

test('M5/M7/M8: webhook dedupe, secret required, sort probes to DM', () => {
  assert.match(server, /x-github-delivery/);
  assert.match(server, /seenTelegramUpdates/);
  assert.match(server, /telegramWebhookSecret\.length >= 16/);
  assert.match(server, /webhook disabled \(fail-closed\)/);
  assert.match(server, /forwardMessage\(sortProbeChatId, chatId, id/);
  assert.doesNotMatch(server, /forwardMessage\(chatId, chatId, id/);
  assert.match(server, /TELEGRAM_SORT_MAX_PROBES/);
  assert.match(server, /preParserLimiter/);
  assert.match(server, /aiSemaphore/);
  assert.match(server, /withAbortTimeout/);
  assert.match(zenPro, /rtdnSeen/);
});

test('Low: TTS cache refund/dedupe, CORS, trust proxy, no-op refunds', () => {
  assert.match(server, /ttsInFlight/);
  assert.match(server, /Per-install cache key/);
  assert.match(server, /req\.get\('origin'\) === 'null'/);
  assert.doesNotMatch(server, /Access-Control-Allow-Origin', '\*'/);
  assert.match(server, /parseTrustProxy/);
  assert.match(server, /streamTruncated/);
  assert.match(server, /noCharge/);
  assert.doesNotMatch(server, /Number\(process\.env\./);
  assert.doesNotMatch(zenPro, /Number\(process\.env\./);
});

test('audit 203: privacy/deletion pages and signed deletion request', async () => {
  const privacy = await import('./zen-privacy.js');
  const env = { ZEN_PRIVACY_CONTACT_EMAIL: 'privacy@example.com' };
  assert.match(privacy.privacyHtml(env), /end-to-end/);
  assert.match(privacy.privacyHtml(env), /privacy@example\.com/);
  assert.match(privacy.deletionHtml(env), /account-deletion\/request/);
  assert.equal(privacy.privacyContact({ ZEN_PRIVACY_CONTACT_EMAIL: 'nope' }), '');
  const serverSrc = fs.readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  assert.match(serverSrc, /Content-Security-Policy/);
  assert.match(serverSrc, /data_collection/);
  assert.match(serverSrc, /GITHUB_WEBHOOK_POST_PRIVATE/);
  assert.match(serverSrc, /_user_\$\{ctx\.from/);
});

test('code 205: Zen website stays non-embeddable; app opens native chat', () => {
  assert.match(server, /X-Frame-Options', 'DENY'/);
  assert.match(server, /frame-ancestors 'none'/);
  assert.doesNotMatch(server, /frame-ancestors[^"']*(file:|oxyzen|start)/i);
});
