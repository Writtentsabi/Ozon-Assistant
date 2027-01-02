// Static regression checks for the 2027-01-01 Part B server
// audit (H1-H3, M1-M10, L1-L10). server.js is not importable in
// tests (it boots listeners/bots), so these assert the guards
// exist in source; behaviour-level tests live in zen-pro.test.js
// and zen-store.test.js. Run: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const server = fs.readFileSync(new URL('./server.js', import.meta.url), 'utf8');
const zenPro = fs.readFileSync(new URL('./zen-pro.js', import.meta.url), 'utf8');

test('H1: GitHub webhook is HMAC-verified and fail-closed', () => {
  assert.match(server, /GITHUB_WEBHOOK_SECRET/);
  assert.match(server, /x-hub-signature-256/);
  assert.match(server, /timingSafeEqual\(Buffer\.from\(presented\)/);
  assert.match(server, /req\.rawBody = buf/);
  assert.match(server, /GITHUB_WEBHOOK_REPOSITORIES/);
  assert.match(server, /escapeTelegramMarkdown/);
});

test('H2: Telegram admin/allowlist/quota guards', () => {
  assert.match(server, /TELEGRAM_ALLOWED_CHANNEL_IDS/);
  assert.match(server, /TELEGRAM_ALLOWED_USER_IDS/);
  assert.match(server, /TELEGRAM_ALLOWED_CHAT_IDS/);
  assert.match(server, /telegramQuotaAllows/);
  assert.match(server, /isTelegramAdmin\(ctx\)/);
  // Dangerous commands are admin-gated, incl. unpin-all path.
  const pinAt = server.indexOf("userPrompt.startsWith('/pin')");
  assert.equal(pinAt, -1, 'unguarded /pin prefix check must be gone');
  assert.match(server, /Admins only/);
});

test('H3/M4/M5: RTDN auth, rebind, ON_HOLD in zen-pro', () => {
  assert.match(zenPro, /RTDN_SHARED_SECRET/);
  assert.match(zenPro, /RTDN_OIDC_AUDIENCE/);
  assert.match(zenPro, /event\.packageName !== PACKAGE/);
  assert.match(zenPro, /SUBSCRIPTION_STATE_ON_HOLD/);
  assert.match(zenPro, /ZEN_REBIND_COOLDOWN_DAYS/);
  assert.match(zenPro, /ZEN_ALLOW_UNBOUND_ENTITLEMENT/);
});

test('M2: quota gates on quiz/tts/title/weather/news/image', () => {
  for (const kind of ['quiz', 'tts', 'title', 'weather', 'news', 'releaseNotes']) {
    assert.match(server, new RegExp(`zenProGate\\('${kind}'[,)]`), kind);
  }
  assert.match(server, /swapQuotaKind\(req, 'image', res\)/);
});

test('M3: legacy unbound sessions denied by default', () => {
  assert.match(server, /ZEN_ALLOW_LEGACY_UNBOUND_SESSIONS/);
  assert.match(server, /per-owner cap/);
});

test('M8: GitHub connector rejects .. traversal', () => {
  assert.match(server, /repo\.includes\('\.\.'\)/);
  assert.match(server, /encodeURIComponent\(owner\)/);
});

test('M9: timeouts/caps/edits.delete', () => {
  assert.ok((server.match(/edits\.delete/g) || []).length >= 2);
  assert.match(server, /readBodyCapped/);
  assert.match(server, /AbortSignal\.timeout/);
  // Only the capped reader's fallback may use arrayBuffer.
  assert.equal((server.match(/\.arrayBuffer\(\)/g) || []).length, 1);
});

test('L1/L2/L4/L6/L8: headers, body limits, webhook secret, mime', () => {
  assert.match(server, /disable\('x-powered-by'\)/);
  assert.match(server, /Strict-Transport-Security/);
  assert.match(server, /limit: '512kb'/);
  assert.match(server, /TELEGRAM_WEBHOOK_SECRET/);
  assert.match(server, /api\/wakeup', endpointLimiter/);
  assert.match(server, /Unsupported image type/);
  assert.match(server, /Unsupported aspect ratio/);
});

test('L5: no whole error objects in logs', () => {
  assert.doesNotMatch(server, /console\.error\("[^"]*", (error|err|globalError|openRouterErr|relErr)\)/);
});

test('L10: package.json lists only imported packages', () => {
  const pkg = JSON.parse(fs.readFileSync(
    new URL('./package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.main, 'server.js');
  assert.equal(pkg.type, 'module');
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), [
    '@google/genai', 'dotenv', 'express', 'express-rate-limit',
    'googleapis', 'grammy', 'pg', 'youtubei.js',
  ]);
  // Exact pins + committed lockfile (2027-01-02 Low).
  for (const v of Object.values(pkg.dependencies)) {
    assert.doesNotMatch(v, /^[\^~]/);
  }
  assert.ok(fs.existsSync(new URL('./package-lock.json', import.meta.url)));
});
