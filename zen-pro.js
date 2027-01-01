// Zen Pro entitlement + quotas (3.6.0, hardened 2026-12-31 audit Z1-Z5).
// Feature flag: ZEN_PRO_ENABLED=true turns metering on. Until then
// (and until Play products + service account exist) nothing is
// locked for existing users and the browser is never gated:
// every gate below fails OPEN on misconfiguration or internal
// error; only a confirmed exhausted quota returns 402.
// Truth: Google Play Developer API purchases.subscriptionsv2.get.
// The app receives a short-lived HMAC entitlement token bound to
// the install it was verified for; purchase tokens are only
// stored hashed.
import crypto from 'crypto';
import path from 'path';
import { defineDoc, storeStatus, exportSnapshot, importSnapshot } from './zen-store.js';

export const FREE_LIMITS = { message: 30, agent: 5, summary: 10, connector: 50, youtube: 3,
  image: 5, quiz: 20, tts: 30, title: 100, weather: 1000, news: 1000, releaseNotes: 100 };
export const PRO_LIMITS = { message: 2000, agent: 300, summary: 500, connector: 3000, youtube: 100,
  image: 100, quiz: 500, tts: 1000, title: 2000, weather: 10000, news: 10000, releaseNotes: 1000 };
const PRODUCT_ID = process.env.ZEN_PRO_PRODUCT_ID || 'zen_pro';
const PACKAGE = process.env.PACKAGE_NAME || 'oxy.ozon.browser';
// Free quota is keyed by install id, which a data-clear resets.
// A generous per-IP ceiling (3x the free limit) blunts UUID
// rotation without punishing shared NATs; owner/pro are exempt.
const IP_CEILING_MULTIPLIER = 3;
// One agent task = at most this many server-counted steps,
// matching the app's MAX_STEPS. The client-sent `step` is never
// trusted for metering (audit Z2).
export const AGENT_MAX_STEPS_PER_TASK = 20;
const AGENT_TASK_TTL_MS = 30 * 60 * 1000;

const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const monthKey = (d = new Date()) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
function timingEq(a, b) {
  const ba = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// ----------------------------------------------------------------
// Owner bypass: unlimited Zen for the owner only. No secret in
// app or repo. The owner sets ONE of these on Render himself:
//  ZEN_OWNER_CODE_SCRYPT = scrypt hash of a long random owner
//    code (preferred; generate with hashOwnerCode below, e.g.
//    node -e "import('./zen-pro.js').then(m=>console.log(m.hashOwnerCode(process.argv[1])))" 'CODE')
//  ZEN_OWNER_CODE_SHA256 = legacy unsalted sha256 hex (kept so
//    the already-activated owner code keeps working; migrate to
//    scrypt when convenient - a leaked sha256 of a weak code is
//    brute-forceable offline, scrypt is not)
//  ZEN_OWNER_INSTALL_HASHES = comma-separated sha256(installId)
//    hashes shown in Settings > Zen Pro on his phone
// The code is typed once in Settings > Zen Pro and sent as the
// X-Zen-Owner-Code header on Zen calls.
const ownerCodeCache = new Map(); // sha(code) -> true, bounded
// Recent failures are cached briefly so a repeated wrong code
// cannot force a scrypt run on every request (the rate-limiter
// skip check calls isOwner); distinct guesses still pay scrypt.
const ownerCodeFailCache = new Map(); // sha(code) -> expiry
// M1: hard budget on scrypt runs (global + per-IP). isOwner is
// called from rate-limiter skip checks, i.e. before limiting, so
// distinct guesses must not each buy ~50-100ms of blocking CPU.
// Cached successes bypass; excess attempts fail closed fast.
const ownerScryptBudget = { windowStart: 0, count: 0, byIp: new Map() };
function scryptBudgetAllows(ip) {
  const now = Date.now();
  if (now - ownerScryptBudget.windowStart >= 60 * 1000) {
    ownerScryptBudget.windowStart = now; ownerScryptBudget.count = 0;
    ownerScryptBudget.byIp.clear();
  }
  const key = String(ip || 'anon');
  const ipCount = ownerScryptBudget.byIp.get(key) || 0;
  if (ownerScryptBudget.count >= 30 || ipCount >= 10) return false;
  ownerScryptBudget.count += 1;
  ownerScryptBudget.byIp.set(key, ipCount + 1);
  return true;
}
export function hashOwnerCode(code, salt = crypto.randomBytes(16)) {
  const N = 16384; const r = 8; const p = 1;
  const hash = crypto.scryptSync(String(code), salt, 32, { N, r, p });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}
function verifyOwnerCode(code, ip) {
  if (!code) return false;
  const cacheKey = sha(code);
  if (ownerCodeCache.get(cacheKey)) return true;
  if ((ownerCodeFailCache.get(cacheKey) || 0) > Date.now()) return false;
  let ok = false;
  const scryptEnv = (process.env.ZEN_OWNER_CODE_SCRYPT || '').trim();
  if (scryptEnv && scryptBudgetAllows(ip)) {
    try {
      const [tag, n, r, p, saltB64, hashB64] = scryptEnv.split('$');
      const N = Number(n); const rr = Number(r); const pp = Number(p);
      if (tag === 'scrypt' && N >= 1024 && N <= 65536 && rr >= 1 && rr <= 16 && pp >= 1 && pp <= 4) {
        const expected = Buffer.from(hashB64, 'base64');
        const actual = crypto.scryptSync(String(code), Buffer.from(saltB64, 'base64'),
          expected.length, { N, r: rr, p: pp });
        ok = expected.length > 0 && crypto.timingSafeEqual(actual, expected);
      }
    } catch (_) { ok = false; }
  }
  if (!ok) {
    const codeHash = (process.env.ZEN_OWNER_CODE_SHA256 || '').trim().toLowerCase();
    if (codeHash) ok = timingEq(sha(code), codeHash);
  }
  if (ok) {
    if (ownerCodeCache.size > 100) ownerCodeCache.clear();
    ownerCodeCache.set(cacheKey, true);
  } else if (scryptEnv) {
    if (ownerCodeFailCache.size > 1000) ownerCodeFailCache.clear();
    ownerCodeFailCache.set(cacheKey, Date.now() + 10 * 60 * 1000);
  }
  return ok;
}
export function isOwner(req) {
  try {
    const code = String(req.get?.('x-zen-owner-code') || req.body?.ownerCode || '');
    if (code && verifyOwnerCode(code, req.ip)) return true;
    const allow = (process.env.ZEN_OWNER_INSTALL_HASHES || '')
      .split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
    const install = String(req.get?.('x-zen-install') || req.body?.installId || '');
    if (allow.length && install) {
      const installHash = sha(install);
      // Compare against every entry (no early exit on position).
      let match = false;
      for (const entry of allow) match = timingEq(installHash, entry) || match;
      if (match) return true;
    }
  } catch (_) { /* fail closed for owner, gates fail open separately */ }
  return false;
}
export function zenProEnabled() {
  return process.env.ZEN_PRO_ENABLED === 'true'
    && Boolean(process.env.ZEN_PRO_SECRET);
}

// ----------------------------------------------------------------
// Store: entitlement/quota/revocation state lives in the shared
// persistent store (zen-store.js): Postgres when DATABASE_URL +
// the pg package are present, otherwise an atomic JSON file with
// .bak + checksum + corruption quarantine. In-memory copy is
// authoritative for the sync gates (Render free = one instance);
// every mutation is written through. Pruned on save: old usage
// months, long-expired entitlements, ancient revocations.
const storeFile = process.env.ZEN_PRO_STORE_FILE
  || path.join(process.cwd(), 'zen_pro_store.json');
function emptyStore() { return { usage: {}, revoked: {}, entitlements: {} }; }
function normalizeStore(parsed) {
  if (!parsed || typeof parsed !== 'object') return emptyStore();
  return {
    usage: parsed.usage && typeof parsed.usage === 'object' ? parsed.usage : {},
    revoked: parsed.revoked && typeof parsed.revoked === 'object' ? parsed.revoked : {},
    entitlements: parsed.entitlements && typeof parsed.entitlements === 'object'
      ? parsed.entitlements : {},
  };
}
const zenProDoc = defineDoc('zen_pro', {
  file: storeFile, defaultValue: emptyStore, sanitize: normalizeStore,
  pgDebounceMs: 0, // revocations/quota: write through immediately
});
function loadStore() { return zenProDoc.get(); }
export function pruneStore(store, now = Date.now()) {
  const month = monthKey(new Date(now));
  for (const k of Object.keys(store.usage)) {
    if (!k.startsWith(`${month}:`)) delete store.usage[k];
  }
  // M6: bound within-month growth (install/IP rotation) so every
  // save stays O(cap), not O(attackers). IP-ceiling keys go first.
  const maxUsage = Number(process.env.ZEN_MAX_USAGE_KEYS || 10000);
  let usageKeys = Object.keys(store.usage);
  if (usageKeys.length > maxUsage) {
    const ipKeys = usageKeys.filter((k) => k.includes(':ip:'));
    for (const k of ipKeys.slice(0, usageKeys.length - maxUsage)) delete store.usage[k];
    usageKeys = Object.keys(store.usage);
    for (const k of usageKeys.slice(0, Math.max(0, usageKeys.length - maxUsage))) {
      delete store.usage[k];
    }
  }
  for (const [th, ent] of Object.entries(store.entitlements)) {
    if (ent && ent.expiry && ent.expiry < now - 90 * 24 * 3600 * 1000) {
      delete store.entitlements[th];
    }
  }
  for (const [th, at] of Object.entries(store.revoked)) {
    if (Number(at) < now - 400 * 24 * 3600 * 1000) delete store.revoked[th];
  }
  return store;
}
function saveStore(store) {
  pruneStore(store);
  if (store !== zenProDoc.get()) zenProDoc.replace(store);
  else zenProDoc.save();
}
// Test hook: drop the in-memory copy so the next load re-reads disk.
export function _resetStoreCacheForTests() {
  zenProDoc.reload();
  ownerCodeCache.clear(); ownerCodeFailCache.clear();
  ownerScryptBudget.count = 0; ownerScryptBudget.byIp.clear();
}

// ----------------------------------------------------------------
// Entitlement tokens (HMAC, bound to install).
function signEntitlement(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', process.env.ZEN_PRO_SECRET)
    .update(body).digest('base64url');
  return `${body}.${sig}`;
}
// installId: when the token was bound at verify time, it only
// counts as pro for that same install (audit: token sharing).
// M4: unbound legacy tokens (install ''/sha('')) are rejected -
// they were shareable by anyone. The app re-verifies with its
// install id and gets a bound token. Escape hatch for a staged
// rollout only: ZEN_ALLOW_UNBOUND_ENTITLEMENT=true.
export function readEntitlement(token, installId) {
  if (!token || !process.env.ZEN_PRO_SECRET) return null;
  const [body, sig] = String(token).split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', process.env.ZEN_PRO_SECRET)
    .update(body).digest('base64url');
  if (sig.length !== expected.length
      || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.pro || payload.exp < Date.now()) return null;
    const unbound = !payload.install || payload.install === sha('');
    if (unbound && process.env.ZEN_ALLOW_UNBOUND_ENTITLEMENT !== 'true') return null;
    if (!unbound && (!installId || payload.install !== sha(installId))) return null;
    const store = loadStore();
    if (payload.th && store.revoked[payload.th]) return null;
    // A rebind (new phone) invalidates tokens issued to the old
    // install even though their HMAC/expiry are still fine.
    const bound = payload.th ? store.entitlements[payload.th]?.install : '';
    if (bound && bound !== sha('') && payload.install !== bound) return null;
    return payload;
  } catch (_) { return null; }
}
function requestInstallId(req) {
  return String(req.get?.('x-zen-install') || req.body?.installId || '');
}
export function isProRequest(req) {
  return Boolean(readEntitlement(req.get?.('x-zen-entitlement'), requestInstallId(req)));
}

const INACTIVE_STATES = new Set([
  'SUBSCRIPTION_STATE_ON_HOLD',
  'SUBSCRIPTION_STATE_PAUSED',
  'SUBSCRIPTION_STATE_EXPIRED',
]);
const ACTIVE_STATES = new Set([
  'SUBSCRIPTION_STATE_ACTIVE',
  'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
  'SUBSCRIPTION_STATE_CANCELED', // access until expiryTime
]);

// installId: string for app-initiated verify; null for RTDN
// re-verification (keeps the existing install binding untouched).
export async function verifyPurchase(getPublisher, purchaseToken, installId) {
  const publisher = getPublisher();
  const res = await publisher.purchases.subscriptionsv2.get({
    packageName: PACKAGE, token: purchaseToken,
  });
  const sub = res.data || {};
  const line = (sub.lineItems || []).find((l) => l.productId === PRODUCT_ID)
    || (sub.lineItems || [])[0];
  const expiry = line?.expiryTime ? Date.parse(line.expiryTime) : 0;
  const tokenHash = sha(purchaseToken);
  const store = loadStore();
  const existing = store.entitlements[tokenHash];

  // Binding (audit: entitlement not bound to install/account).
  // 1) Play-side: the app sets obfuscatedAccountId = sha256(installId)
  //    at purchase time; if Play reports one, it must match.
  // 2) Server-side: a token already bound to another install
  //    cannot be re-bound by presenting it from a new install.
  // M4 rebind: a token bound to another install may move (new
  // phone / reinstall) at most once per cooldown (default 30d);
  // the move invalidates the old install's tokens via the store
  // binding check in readEntitlement. Legacy bindings without a
  // boundAt timestamp may move once immediately. Within the
  // cooldown, sharing stays refused.
  let rebind = false;
  if (installId) {
    const installHash = sha(installId);
    const boundElsewhere = existing?.install && existing.install !== sha('')
      && existing.install !== installHash;
    if (boundElsewhere) {
      const cooldownMs = Number(process.env.ZEN_REBIND_COOLDOWN_DAYS || 30) * 86400000;
      const boundAt = Number(existing.boundAt) || 0;
      if (boundAt && Date.now() - boundAt < cooldownMs) {
        return { pro: false, reason: 'binding_mismatch', state: sub.subscriptionState || '',
          expiryTime: line?.expiryTime || null, entitlement: '', entitlementExpiry: 0 };
      }
      rebind = true;
    }
    const playObfuscated = sub.externalAccountIdentifiers?.obfuscatedExternalAccountId || '';
    if (!rebind && playObfuscated
        && !timingEq(playObfuscated.toLowerCase(), installHash)) {
      return { pro: false, reason: 'binding_mismatch', state: sub.subscriptionState || '',
        expiryTime: line?.expiryTime || null, entitlement: '', entitlementExpiry: 0 };
    }
  }

  const pro = Boolean(line && line.productId === PRODUCT_ID
    && ACTIVE_STATES.has(sub.subscriptionState) && expiry > Date.now());
  if (pro && sub.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING') {
    try {
      await publisher.purchases.subscriptions.acknowledge({
        packageName: PACKAGE, subscriptionId: PRODUCT_ID,
        token: purchaseToken, requestBody: {},
      });
    } catch (e) { console.error('Zen Pro acknowledge:', e.message); }
  }
  const newInstall = installId ? sha(installId) : (existing?.install || '');
  store.entitlements[tokenHash] = {
    state: sub.subscriptionState || '', expiry,
    install: newInstall,
    boundAt: (rebind || !existing || existing.install !== newInstall)
      ? Date.now() : (existing.boundAt || 0),
    updated: Date.now(),
  };
  if (pro) {
    delete store.revoked[tokenHash];
  } else if ((expiry && expiry <= Date.now())
      || INACTIVE_STATES.has(sub.subscriptionState)) {
    // M5: ON_HOLD/PAUSED/EXPIRED revoke immediately, even with a
    // future expiryTime; do not let issued tokens ride up to 7d.
    store.revoked[tokenHash] = Date.now();
  }
  saveStore(store);
  const entitlementExpiry = Math.min(expiry, Date.now() + 7 * 24 * 3600 * 1000);
  return {
    pro, state: sub.subscriptionState || '', expiryTime: line?.expiryTime || null,
    entitlement: pro ? signEntitlement({
      pro: true, exp: entitlementExpiry, th: tokenHash,
      install: installId ? sha(installId) : (existing?.install || ''),
    }) : '',
    entitlementExpiry: pro ? entitlementExpiry : 0,
  };
}

// ----------------------------------------------------------------
// Quota reservation. A unit is reserved when the gate passes and
// refunded automatically if the response ends >= 400, so failed
// validation / upstream errors no longer burn quota (audit:
// quota semantics). Routes may also refund/swap explicitly, e.g.
// chat -> AGENT (the agent task counts itself) or chat ->
// connector (counts as connector, not message).
function reserveQuota(req, res, kind) {
  const entitlement = readEntitlement(req.get?.('x-zen-entitlement'), requestInstallId(req));
  const pro = Boolean(entitlement);
  const install = requestInstallId(req) || req.ip || 'anon';
  const key = `${monthKey()}:${pro ? entitlement.th : sha(install)}`;
  const ipKey = pro ? null : `${monthKey()}:ip:${sha(req.ip || 'anon')}`;
  const store = loadStore();
  const limit = (pro ? PRO_LIMITS : FREE_LIMITS)[kind];
  const used = store.usage[key]?.[kind] || 0;
  const ipUsed = ipKey ? (store.usage[ipKey]?.[kind] || 0) : 0;
  if (used >= limit || (ipKey && ipUsed >= limit * IP_CEILING_MULTIPLIER)) {
    res.status(402).json({
      error: 'zen_pro_limit', kind, used, limit, pro,
      message: pro
        ? 'Zen Pro fair-use limit reached for this month.'
        : 'Free Zen limit reached for this month. Zen Pro raises it.',
    });
    return false;
  }
  store.usage[key] = store.usage[key] || {};
  store.usage[key][kind] = used + 1;
  if (ipKey) {
    store.usage[ipKey] = store.usage[ipKey] || {};
    store.usage[ipKey][kind] = ipUsed + 1;
  }
  saveStore(store);
  req.zenQuota = { key, ipKey, kind, settled: false };
  res.set?.('X-Zen-Usage', `${kind}:${used + 1}/${limit}`);
  if (typeof res.on === 'function') {
    res.on('finish', () => {
      if (res.statusCode >= 400) refundQuota(req);
    });
  }
  return true;
}
export function refundQuota(req) {
  const q = req.zenQuota;
  if (!q || q.settled) return;
  q.settled = true;
  try {
    const store = loadStore();
    for (const key of [q.key, q.ipKey]) {
      if (key && store.usage[key]?.[q.kind] > 0) store.usage[key][q.kind] -= 1;
    }
    saveStore(store);
  } catch (e) { console.error('Zen Pro refund:', e.message); }
}
// Move a reserved unit to another kind (chat message that turned
// into a connector call). No limit re-check: the work is done;
// the unit simply lands in the right bucket.
export function swapQuotaKind(req, toKind, res) {
  const q = req.zenQuota;
  if (!q || q.settled || q.kind === toKind || !(toKind in FREE_LIMITS)) return true;
  try {
    const store = loadStore();
    // L9: re-check the destination bucket before moving the unit.
    const entitlement = readEntitlement(req.get?.('x-zen-entitlement'), requestInstallId(req));
    const limit = (entitlement ? PRO_LIMITS : FREE_LIMITS)[toKind];
    const used = store.usage[q.key]?.[toKind] || 0;
    const ipUsed = q.ipKey ? (store.usage[q.ipKey]?.[toKind] || 0) : 0;
    if (used >= limit || (q.ipKey && ipUsed >= limit * IP_CEILING_MULTIPLIER)) {
      refundQuota(req);
      if (res) {
        res.status(402).json({ error: 'zen_pro_limit', kind: toKind, used, limit,
          pro: Boolean(entitlement),
          message: 'Free Zen limit reached for this month. Zen Pro raises it.' });
      }
      return false;
    }
    for (const key of [q.key, q.ipKey]) {
      if (!key) continue;
      store.usage[key] = store.usage[key] || {};
      if (store.usage[key][q.kind] > 0) store.usage[key][q.kind] -= 1;
      store.usage[key][toKind] = (store.usage[key][toKind] || 0) + 1;
    }
    q.kind = toKind;
    saveStore(store);
    return true;
  } catch (e) { console.error('Zen Pro quota swap:', e.message); return true; }
}

// Express middleware factory. kind: message|agent|summary|connector|youtube
// Fail-safe: flag off or misconfigured -> allow. Only a confirmed
// exhausted quota returns 402 with a friendly, machine-readable body.
export function zenProGate(kind, kindFromBody) {
  return (req, res, next) => {
    if (isOwner(req)) return next(); // M1: no owner oracle header
    if (!zenProEnabled()) return next();
    try {
      const actualKind = kindFromBody ? kindFromBody(req) : kind;
      if (!actualKind || !(actualKind in FREE_LIMITS)) return next();
      if (!reserveQuota(req, res, actualKind)) return undefined;
      return next();
    } catch (e) {
      // L7 conscious choice: gate bugs fail OPEN (never lock the
      // browser); quota exhaustion is the only 402.
      console.error('Zen Pro gate fail-open:', e.message);
      return next(); // never lock the browser on our bug
    }
  };
}

// Agent metering (audit Z2): the server counts steps per task
// itself. A task is (install, goal); it is charged ONE agent unit
// when it starts and may run at most AGENT_MAX_STEPS_PER_TASK
// steps - step 21, a new goal, or a fresh step-1 with empty
// history starts (and charges) a new task, whatever `step` the
// client claims. Flag off: no charging, steps still counted so
// the cap + endpoint rate limit bound abuse; owner unlimited.
const agentTasks = new Map(); // taskKey -> {steps, lastAt}
function pruneAgentTasks(now) {
  for (const [k, t] of agentTasks) {
    if (now - t.lastAt > AGENT_TASK_TTL_MS) agentTasks.delete(k);
  }
  if (agentTasks.size > 5000) agentTasks.clear();
}
export function zenAgentGate() {
  return (req, res, next) => {
    if (isOwner(req)) return next(); // M1: no owner oracle header
    try {
      const goal = String(req.body?.goal || '').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 2000); // L7 punctuation variants = same task
      const install = requestInstallId(req) || req.ip || 'anon';
      const taskKey = sha(`${install}|${goal}`);
      const now = Date.now();
      pruneAgentTasks(now);
      const task = agentTasks.get(taskKey);
      const clientStep = Number(req.body?.step) || 1;
      const historyEmpty = !Array.isArray(req.body?.history) || req.body.history.length === 0;
      const startsNewTask = !task
        || task.steps >= AGENT_MAX_STEPS_PER_TASK
        || (clientStep <= 1 && historyEmpty && task.steps >= 1);
      if (startsNewTask) {
        if (zenProEnabled() && !reserveQuota(req, res, 'agent')) return undefined;
        agentTasks.set(taskKey, { steps: 1, lastAt: now });
        // If the first step fails, refundQuota (via finish hook)
        // also drops the task so a retry is a clean new task.
        if (typeof res.on === 'function') {
          res.on('finish', () => {
            if (res.statusCode >= 400) agentTasks.delete(taskKey);
          });
        }
      } else {
        task.steps += 1;
        task.lastAt = now;
      }
      return next();
    } catch (e) {
      console.error('Zen Agent gate fail-open:', e.message);
      return next();
    }
  };
}
export function _resetAgentTasksForTests() { agentTasks.clear(); }

// ----------------------------------------------------------------
// Tiny in-memory rate limiter for the entitlement routes (the
// owner/status endpoints are a code-guessing oracle; audit:
// owner hash strength/oracle). Failed owner-code attempts get a
// stricter per-IP budget plus a fixed delay.
export function simpleRateLimit({ windowMs, max, skip }) {
  const hits = new Map();
  return (req, res, next) => {
    if (skip && skip(req)) return next();
    const now = Date.now();
    const key = req.ip || 'anon';
    let entry = hits.get(key);
    if (!entry || now - entry.start >= windowMs) {
      entry = { start: now, count: 0 };
      hits.set(key, entry);
      if (hits.size > 10000) hits.clear();
    }
    entry.count += 1;
    if (entry.count > max) {
      return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    }
    return next();
  };
}
const ownerFailures = new Map(); // ip -> {start, count}
function ownerOracleGuard(req, res) {
  const now = Date.now();
  const entry = ownerFailures.get(req.ip || 'anon');
  if (entry && now - entry.start < 15 * 60 * 1000 && entry.count >= 10) {
    res.status(429).json({ error: 'Too many attempts. Please try again later.' });
    return false;
  }
  return true;
}
async function noteOwnerResult(req, owner) {
  const codePresented = Boolean(req.get?.('x-zen-owner-code') || req.body?.ownerCode);
  if (owner || !codePresented) return;
  const now = Date.now();
  const key = req.ip || 'anon';
  let entry = ownerFailures.get(key);
  if (!entry || now - entry.start >= 15 * 60 * 1000) {
    entry = { start: now, count: 0 };
    ownerFailures.set(key, entry);
    if (ownerFailures.size > 10000) ownerFailures.clear();
  }
  entry.count += 1;
  await new Promise((resolve) => { setTimeout(resolve, 250); });
}

let googleCertsCache = { at: 0, keys: [] };
async function verifyGoogleOidc(token) {
  const audience = (process.env.RTDN_OIDC_AUDIENCE || '').trim();
  if (!audience || !token) return false;
  const parts = String(token).split('.');
  if (parts.length !== 3) return false;
  let header; let payload;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch (_) { return false; }
  if (header.alg !== 'RS256' || !header.kid) return false;
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss)) return false;
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(audience)) return false;
  if (!payload.exp || payload.exp * 1000 < Date.now()) return false;
  const expectedEmail = (process.env.RTDN_OIDC_SERVICE_ACCOUNT_EMAIL || '').trim().toLowerCase();
  if (expectedEmail && (String(payload.email || '').toLowerCase() !== expectedEmail
      || payload.email_verified !== true)) return false;
  if (Date.now() - googleCertsCache.at > 3600 * 1000 || !googleCertsCache.keys.length) {
    const upstream = await fetch('https://www.googleapis.com/oauth2/v3/certs',
      { signal: AbortSignal.timeout(5000) });
    if (!upstream.ok) return false;
    const jwks = await upstream.json();
    googleCertsCache = { at: Date.now(), keys: Array.isArray(jwks.keys) ? jwks.keys : [] };
  }
  const jwk = googleCertsCache.keys.find((k) => k.kid === header.kid);
  if (!jwk) return false;
  try {
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    return crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`),
      key, Buffer.from(parts[2], 'base64url'));
  } catch (_) { return false; }
}
export async function rtdnAuthenticated(req) {
  const secret = (process.env.RTDN_SHARED_SECRET || process.env.ZEN_RTDN_SECRET || '').trim();
  if (secret) {
    const presented = String(req.get?.('x-rtdn-secret')
      || req.query?.token || '');
    if (presented && timingEq(presented, secret)) return true;
  }
  const auth = String(req.get?.('authorization') || '');
  if (auth.startsWith('Bearer ') && process.env.RTDN_OIDC_AUDIENCE) {
    return verifyGoogleOidc(auth.slice(7));
  }
  return false;
}

export function registerZenProRoutes(app, getPublisher) {
  // NOTE (audit Z1): these routes read req.body, so server.js must
  // register express.json() BEFORE calling registerZenProRoutes.
  const statusLimiter = simpleRateLimit({ windowMs: 60 * 1000, max: 30 });
  const verifyLimiter = simpleRateLimit({ windowMs: 60 * 1000, max: 10 });
  const rtdnLimiter = simpleRateLimit({ windowMs: 60 * 1000, max: 30 });

  app.get('/api/entitlement/status', statusLimiter, async (req, res) => {
    if (!ownerOracleGuard(req, res)) return;
    const entitlement = readEntitlement(req.get('x-zen-entitlement'), requestInstallId(req));
    const owner = isOwner(req);
    await noteOwnerResult(req, owner);
    res.json({
      enabled: zenProEnabled(), pro: Boolean(entitlement) || owner,
      owner, unlimited: owner,
      freeLimits: FREE_LIMITS, proLimits: PRO_LIMITS, productId: PRODUCT_ID,
      store: { backend: storeStatus().backend, durable: storeStatus().durable },
    });
  });

  app.post('/api/entitlement/owner', statusLimiter, async (req, res) => {
    if (!ownerOracleGuard(req, res)) return;
    const owner = isOwner(req);
    await noteOwnerResult(req, owner);
    res.json({ owner, unlimited: owner, pro: owner });
  });
  // Backup/restore of the whole persistent store (entitlements,
  // quota, chat history, notifier state). Owner-only: the export
  // contains chat contents and hashed entitlement data, so it is
  // never served to anyone else and failures feed the same
  // oracle guard as the owner-code check.
  const storeLimiter = simpleRateLimit({ windowMs: 60 * 1000, max: 5 });
  app.get('/api/entitlement/store-export', storeLimiter, async (req, res) => {
    if (!ownerOracleGuard(req, res)) return;
    const owner = isOwner(req);
    await noteOwnerResult(req, owner);
    if (!owner) return res.status(403).json({ error: 'Owner only.' });
    res.set('Content-Disposition', 'attachment; filename="zen-store-export.json"');
    return res.json({ ...exportSnapshot(), status: storeStatus() });
  });
  app.post('/api/entitlement/store-import', storeLimiter, async (req, res) => {
    if (!ownerOracleGuard(req, res)) return;
    const owner = isOwner(req);
    await noteOwnerResult(req, owner);
    if (!owner) return res.status(403).json({ error: 'Owner only.' });
    try {
      const imported = importSnapshot(req.body);
      return res.json({ imported, store: storeStatus() });
    } catch (e) {
      console.error('Store import rejected:', e.message);
      return res.status(400).json({ error: 'Import rejected.' });
    }
  });
  app.post('/api/entitlement/verify', verifyLimiter, async (req, res) => {
    if (!zenProEnabled() || !process.env.PLAY_STORE_KEY_JSON) {
      return res.json({ enabled: false, pro: false, reason: 'not_configured' });
    }
    const purchaseToken = String(req.body?.purchaseToken || '');
    const installId = String(req.body?.installId || '');
    if (!purchaseToken || purchaseToken.length > 4096) {
      return res.status(400).json({ error: 'Missing purchase token.' });
    }
    if (!installId || installId.length > 200) {
      // Entitlements are bound to an install; the app always sends it.
      return res.status(400).json({ error: 'Missing install id.' });
    }
    try {
      const result = await verifyPurchase(getPublisher, purchaseToken, installId);
      return res.json({ enabled: true, ...result });
    } catch (e) {
      console.error('Zen Pro verify:', e.message);
      return res.status(502).json({ error: 'Verification unavailable.' });
    }
  });

  // RTDN H3: authenticated Pub/Sub push. Configure ONE of:
  //  RTDN_SHARED_SECRET (or ZEN_RTDN_SECRET): push URL ?token=...
  //    or header x-rtdn-secret, timing-safe compared.
  //  RTDN_OIDC_AUDIENCE (+ optional RTDN_OIDC_SERVICE_ACCOUNT_EMAIL):
  //    Google-signed OIDC JWT in Authorization: Bearer, verified
  //    against Google JWKS (iss/aud/exp/email).
  // With Zen Pro enabled and neither configured, RTDN fails
  // closed (401) instead of trusting anonymous POSTs. With the
  // flag off nothing is acted on, so ack as before.
  app.post('/api/play/rtdn', rtdnLimiter, async (req, res) => {
    try {
      if (!zenProEnabled() || !process.env.PLAY_STORE_KEY_JSON) {
        return res.status(204).end();
      }
      if (!(await rtdnAuthenticated(req))) {
        return res.status(401).json({ error: 'Unauthorized.' });
      }
      const data = req.body?.message?.data;
      if (!data || String(data).length > 65536) return res.status(204).end();
      const event = JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
      if (event.packageName && event.packageName !== PACKAGE) {
        return res.status(204).end(); // not our app: ack + ignore
      }
      if (!event.packageName) return res.status(204).end();
      const token = event.subscriptionNotification?.purchaseToken
        || event.voidedPurchaseNotification?.purchaseToken;
      if (token && String(token).length <= 4096) {
        if (event.voidedPurchaseNotification) {
          const store = loadStore();
          const th = sha(token);
          if (store.entitlements[th]) {
            // Known token: voided/refunded revokes immediately.
            store.revoked[th] = Date.now();
            saveStore(store);
          } else {
            // Unknown token: never revoke on the notification
            // alone; re-verify with Play and only act on that.
            const result = await verifyPurchase(getPublisher, token, null);
            if (!result.pro) {
              const fresh = loadStore();
              fresh.revoked[th] = Date.now();
              saveStore(fresh);
            }
          }
        } else {
          await verifyPurchase(getPublisher, token, null);
        }
      }
      return res.status(204).end();
    } catch (e) {
      console.error('RTDN:', e.message);
      return res.status(204).end(); // ack to avoid Pub/Sub retry storm
    }
  });
}

// ----------------------------------------------------------------
// Shared pure validation helpers (used by server.js; unit-tested).
export const KNOWN_SEARCH_ENGINES = {
  google: 'https://www.google.com/search?q=%s',
  bing: 'https://www.bing.com/search?q=%s',
  duckduckgo: 'https://duckduckgo.com/?q=%s',
  yahoo: 'https://search.yahoo.com/search?p=%s',
  brave: 'https://search.brave.com/search?q=%s',
  ecosia: 'https://www.ecosia.org/search?q=%s',
  startpage: 'https://www.startpage.com/sp/search?query=%s',
};
// M10: agent/chat navigation must not be steered at LAN,
// loopback, link-local (cloud metadata) or reserved hosts by
// prompt injection. Public http/https only, no credentials.
export function isPrivateOrReservedHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '')
    .replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost')
      || host.endsWith('.local') || host.endsWith('.internal')
      || host.endsWith('.home.arpa') || !host.includes('.') && !host.includes(':')) {
    return true;
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
      || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19))
      || (a === 198 && b === 51) || (a === 203 && b === 0);
  }
  if (host.includes(':')) { // IPv6 literal
    const h = host;
    return h === '::' || h === '::1' || h.startsWith('fe8') || h.startsWith('fe9')
      || h.startsWith('fea') || h.startsWith('feb') || h.startsWith('fc')
      || h.startsWith('fd') || h.startsWith('ff') || h.startsWith('2001:db8')
      || h.startsWith('::ffff:127.') || h.startsWith('::ffff:10.')
      || h.startsWith('::ffff:192.168.') || h.startsWith('::ffff:169.254.');
  }
  return false;
}
export function isSafeHttpUrl(value) {
  try {
    const parsed = new URL(String(value || ''));
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && !parsed.username && !parsed.password
      && !isPrivateOrReservedHost(parsed.hostname);
  } catch (_) { return false; }
}
// Custom search template (audit Z3): https only, exactly one %s,
// no credentials, no localhost/IP-literal host (queries must not
// be silently shipped to a LAN/loopback endpoint), bounded length.
// Returns the normalized template or null.
export function validateSearchTemplate(value) {
  const template = String(value || '').trim();
  if (!template || template.length > 500) return null;
  if ((template.match(/%s/g) || []).length !== 1) return null;
  let parsed;
  try { parsed = new URL(template.replace('%s', 'QUERY')); } catch (_) { return null; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrReservedHost(host) || host.includes(':')) return null;
  return template;
}
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
