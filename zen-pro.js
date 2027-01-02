// Zen Pro entitlement + quotas (3.6.0, hardened 2026-12-31 audit
// Z1-Z5 and 2027-01-02 audit H2/H3/M2-M4/M9).
// Feature flag: ZEN_PRO_ENABLED=true turns per-user metering on.
// Until the owner enables it (Play products + merchant account),
// free users are NOT locked out - but cost endpoints are no
// longer unbounded: weighted quotas, input/output caps in
// server.js and a global daily cost circuit breaker below apply
// whether or not the flag is on. If the flag IS on but the
// secret is missing/weak, gates fail CLOSED (503) instead of
// silently metering nobody; the owner code still bypasses.
// Truth: Google Play Developer API purchases.subscriptionsv2.get.
// The app receives a short-lived HMAC entitlement token bound to
// the install it was verified for; purchase tokens are only
// stored hashed.
import crypto from 'crypto';
import path from 'path';
import { defineDoc, storeStatus, exportSnapshot, importSnapshot, envNum } from './zen-store.js';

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
//    hashes shown in Settings > Zen Pro on his phone. An
//    install id is a bearer value sent on every call, so this
//    path is OFF unless ZEN_OWNER_ALLOW_INSTALL_HASH=true is
//    also set (audit 203 Medium: owner install bearer). The
//    owner code above is the supported path.
// The code is typed once in Settings > Zen Pro and sent as the
// X-Zen-Owner-Code header on Zen calls.
const ownerCodeCache = new Map(); // sha(code) -> {at, envFp}, TTL-bounded
const OWNER_CACHE_TTL_MS = 15 * 60 * 1000;
// Recent failures are cached briefly so a repeated wrong code
// cannot force a scrypt run on every request (the rate-limiter
// skip check calls isOwner); distinct guesses still pay scrypt.
const ownerCodeFailCache = new Map(); // sha(code) -> expiry
// Hard budget on scrypt runs. isOwner is called from
// rate-limiter skip checks, i.e. before limiting, so distinct
// guesses must not each buy ~50-100ms of blocking CPU. Audit M4:
// the old tight GLOBAL budget let an attacker lock the owner
// out; the binding limit is now per-IP, the global ceiling is
// only a CPU backstop, and cached successes bypass both.
const ownerScryptBudget = { windowStart: 0, count: 0, byIp: new Map() };
function scryptBudgetAllows(ip) {
  const now = Date.now();
  if (now - ownerScryptBudget.windowStart >= 60 * 1000) {
    ownerScryptBudget.windowStart = now; ownerScryptBudget.count = 0;
    ownerScryptBudget.byIp.clear();
  }
  const key = String(ip || 'anon');
  const ipCount = ownerScryptBudget.byIp.get(key) || 0;
  if (ownerScryptBudget.count >= 240 || ipCount >= 10) return false;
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
  if (!code || String(code).length > 256) return false;
  const cacheKey = sha(code);
  // Cache entries expire and are tied to the configured hash, so
  // rotating the owner code on Render takes effect within the
  // TTL at the latest, immediately for a changed env value.
  const envFp = sha(`${process.env.ZEN_OWNER_CODE_SCRYPT || ''}|${process.env.ZEN_OWNER_CODE_SHA256 || ''}`);
  const cached = ownerCodeCache.get(cacheKey);
  if (cached && cached.envFp === envFp
      && Date.now() - cached.at < OWNER_CACHE_TTL_MS) return true;
  if (cached) ownerCodeCache.delete(cacheKey);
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
  if (!ok && !scryptEnv) {
    // Legacy unsalted SHA only while no scrypt hash is set: once
    // the owner migrates, the weaker check must not remain as a
    // parallel door (audit M4). Migrate by setting
    // ZEN_OWNER_CODE_SCRYPT and removing ZEN_OWNER_CODE_SHA256.
    const codeHash = (process.env.ZEN_OWNER_CODE_SHA256 || '').trim().toLowerCase();
    if (codeHash) ok = timingEq(sha(code), codeHash);
  }
  if (ok) {
    if (ownerCodeCache.size > 100) ownerCodeCache.clear();
    ownerCodeCache.set(cacheKey, { at: Date.now(), envFp });
  } else if (scryptEnv) {
    if (ownerCodeFailCache.size > 1000) ownerCodeFailCache.clear();
    ownerCodeFailCache.set(cacheKey, Date.now() + 10 * 60 * 1000);
  }
  return ok;
}
// codeOnly: store export/import require the owner CODE itself,
// never the install-hash allowlist (an install id is a bearer
// value the app sends on every call - audit M4). The code is
// accepted from the header only, not the JSON body, so it cannot
// end up in request-body logs.
export function isOwner(req, { codeOnly = false } = {}) {
  try {
    const code = String(req.get?.('x-zen-owner-code') || '');
    if (code && verifyOwnerCode(code, req.ip)) return true;
    if (codeOnly) return false;
    if (process.env.ZEN_OWNER_ALLOW_INSTALL_HASH !== 'true') return false;
    const allow = (process.env.ZEN_OWNER_INSTALL_HASHES || '')
      .split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
    const install = String(req.get?.('x-zen-install') || '');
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
export function zenProSecretOk() {
  // Entitlement HMAC key must be a real secret, not a word
  // (audit M9): at least 32 characters, owner-generated.
  return String(process.env.ZEN_PRO_SECRET || '').trim().length >= 32;
}
export function zenProEnabled() {
  return process.env.ZEN_PRO_ENABLED === 'true' && zenProSecretOk();
}
// Flag on but secret missing/weak = misconfiguration. Gates fail
// closed in that state (audit H2) instead of metering nobody.
export function zenProMisconfigured() {
  return process.env.ZEN_PRO_ENABLED === 'true' && !zenProSecretOk();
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
function emptyStore() {
  return { usage: {}, revoked: {}, entitlements: {}, rtdnSeen: {} };
}
const isHashKey = (k) => /^[a-f0-9]{64}$/.test(k);
const finiteNum = (v, max = Number.MAX_SAFE_INTEGER) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : 0;
};
// Deep sanitizer (audit M2): imported/merged documents are
// rebuilt field by field - unknown shapes, oversized strings
// and non-numeric counters never reach the gates.
function normalizeStore(parsed) {
  if (!parsed || typeof parsed !== 'object') return emptyStore();
  const usage = {};
  if (parsed.usage && typeof parsed.usage === 'object') {
    for (const [key, kinds] of Object.entries(parsed.usage).slice(0, 20000)) {
      if (!/^\d{4}-\d{2}:(ip:)?[a-f0-9]{64}$/.test(key)
          && !/^\d{4}-\d{2}:overflow$/.test(key)) continue;
      if (!kinds || typeof kinds !== 'object') continue;
      const clean = {};
      for (const kind of Object.keys(FREE_LIMITS)) {
        const n = finiteNum(kinds[kind], 10000000);
        if (n) clean[kind] = Math.floor(n);
      }
      if (Object.keys(clean).length) usage[key] = clean;
    }
  }
  const revoked = {};
  if (parsed.revoked && typeof parsed.revoked === 'object') {
    for (const [th, at] of Object.entries(parsed.revoked).slice(0, 20000)) {
      if (isHashKey(th) && finiteNum(at)) revoked[th] = finiteNum(at);
    }
  }
  const entitlements = {};
  if (parsed.entitlements && typeof parsed.entitlements === 'object') {
    for (const [th, ent] of Object.entries(parsed.entitlements).slice(0, 20000)) {
      if (!isHashKey(th) || !ent || typeof ent !== 'object') continue;
      entitlements[th] = {
        state: String(ent.state || '').slice(0, 80),
        expiry: finiteNum(ent.expiry),
        install: isHashKey(String(ent.install || '')) ? ent.install : '',
        boundAt: finiteNum(ent.boundAt),
        updated: finiteNum(ent.updated),
        rebinds: Array.isArray(ent.rebinds)
          ? ent.rebinds.map((t) => finiteNum(t)).filter(Boolean).slice(-10) : [],
      };
    }
  }
  const rtdnSeen = {};
  if (parsed.rtdnSeen && typeof parsed.rtdnSeen === 'object') {
    for (const [id, at] of Object.entries(parsed.rtdnSeen).slice(0, 5000)) {
      if (/^[A-Za-z0-9_-]{1,128}$/.test(id) && finiteNum(at)) {
        rtdnSeen[id] = finiteNum(at);
      }
    }
  }
  return { usage, revoked, entitlements, rtdnSeen };
}
// Merge for the Postgres write path (audit M2): revocations and
// RTDN dedupe union, usage takes the max per counter, the newer
// entitlement record wins. A stale instance can no longer
// resurrect a revoked token by saving last.
function mergeZenProStore(remote, local) {
  const a = normalizeStore(remote);
  const b = normalizeStore(local);
  const usage = { ...a.usage };
  for (const [key, kinds] of Object.entries(b.usage)) {
    usage[key] = { ...(usage[key] || {}) };
    for (const [kind, n] of Object.entries(kinds)) {
      usage[key][kind] = Math.max(usage[key][kind] || 0, n);
    }
  }
  const revoked = { ...a.revoked };
  for (const [th, at] of Object.entries(b.revoked)) {
    revoked[th] = Math.max(revoked[th] || 0, at);
  }
  const entitlements = { ...a.entitlements };
  for (const [th, ent] of Object.entries(b.entitlements)) {
    if (!entitlements[th]
        || (ent.updated || 0) >= (entitlements[th].updated || 0)) {
      entitlements[th] = ent;
    }
  }
  return { usage, revoked, entitlements,
    rtdnSeen: { ...a.rtdnSeen, ...b.rtdnSeen } };
}
const zenProDoc = defineDoc('zen_pro', {
  file: storeFile, defaultValue: emptyStore, sanitize: normalizeStore,
  merge: mergeZenProStore,
  pgDebounceMs: 0, // revocations write through immediately
});
function loadStore() { return zenProDoc.get(); }
export function pruneStore(store, now = Date.now()) {
  const month = monthKey(new Date(now));
  for (const k of Object.keys(store.usage)) {
    if (!k.startsWith(`${month}:`)) delete store.usage[k];
  }
  // Audit M3: live counters are NEVER evicted to make room -
  // eviction let a key flood reset the attacker's (or a
  // victim's) quota. Growth is bounded at admission instead:
  // reserveQuota routes new keys to a shared overflow bucket
  // once ZEN_MAX_USAGE_KEYS is reached. Only empty counters go.
  for (const [k, kinds] of Object.entries(store.usage)) {
    if (!kinds || !Object.values(kinds).some((n) => n > 0)) {
      delete store.usage[k];
    }
  }
  store.rtdnSeen = store.rtdnSeen || {};
  for (const [id, at] of Object.entries(store.rtdnSeen)) {
    if (Number(at) < now - 30 * 24 * 3600 * 1000) delete store.rtdnSeen[id];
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
// urgent=false coalesces the file write (quota counters);
// revocations/entitlement changes always persist immediately.
function saveStore(store, { urgent = true } = {}) {
  pruneStore(store);
  const options = urgent ? {} : { deferFileMs: 2000 };
  if (store !== zenProDoc.get()) zenProDoc.replace(store, options);
  else zenProDoc.save(options);
}
// Test hook: drop the in-memory copy so the next load re-reads disk.
export function _resetStoreCacheForTests() {
  zenProDoc.reload();
  globalCost.day = ''; globalCost.units = 0;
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
      const cooldownMs = envNum('ZEN_REBIND_COOLDOWN_DAYS', 90,
        { min: 1, max: 3650 }) * 86400000;
      // A stolen token must not hop installs repeatedly: at most
      // 2 rebinds in any rolling year (audit M9).
      const recentRebinds = (existing.rebinds || [])
        .filter((t) => Date.now() - t < 365 * 86400000);
      if (recentRebinds.length >= 2) {
        return { pro: false, reason: 'binding_mismatch', state: sub.subscriptionState || '',
          expiryTime: line?.expiryTime || null, entitlement: '', entitlementExpiry: 0 };
      }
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
    rebinds: rebind
      ? [...(existing.rebinds || []), Date.now()].slice(-10)
      : (existing?.rebinds || []),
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
// Global daily cost circuit breaker (audit H2): weighted units
// across every cost endpoint, enforced whether or not Zen Pro
// metering is enabled, so a publicised endpoint cannot burn
// unbounded model spend before the paywall exists. Owner exempt.
// Tune with ZEN_GLOBAL_DAILY_COST_UNITS (0 disables - not advised).
const globalCost = { day: '', units: 0 };
const COST_KINDS = new Set(['message', 'image', 'agent', 'summary',
  'youtube', 'quiz', 'tts', 'connector', 'title']);
export function globalCostAllows(kind, weight) {
  if (!COST_KINDS.has(kind)) return true;
  const cap = envNum('ZEN_GLOBAL_DAILY_COST_UNITS', 20000, { min: 0 });
  if (!cap) return true;
  const day = new Date().toISOString().slice(0, 10);
  if (globalCost.day !== day) { globalCost.day = day; globalCost.units = 0; }
  if (globalCost.units + weight > cap) return false;
  globalCost.units += weight;
  return true;
}
function globalCostRefund(kind, weight) {
  if (COST_KINDS.has(kind)) {
    globalCost.units = Math.max(0, globalCost.units - weight);
  }
}
export function _globalCostForTests() { return { ...globalCost }; }

function reserveQuota(req, res, kind, weight = 1) {
  const units = Math.max(1, Math.min(50, Math.round(Number(weight) || 1)));
  if (!globalCostAllows(kind, units)) {
    res.status(503).json({
      error: 'zen_daily_capacity', kind,
      message: 'Zen reached its daily capacity. Please try again tomorrow.',
    });
    return false;
  }
  const entitlement = readEntitlement(req.get?.('x-zen-entitlement'), requestInstallId(req));
  const pro = Boolean(entitlement);
  const install = requestInstallId(req) || req.ip || 'anon';
  const store = loadStore();
  // Admission bound (audit M3): at the key cap, new installs/IPs
  // share one overflow bucket instead of evicting live counters.
  const maxKeys = envNum('ZEN_MAX_USAGE_KEYS', 10000, { min: 10 });
  const admit = (candidate) => (store.usage[candidate]
    || Object.keys(store.usage).length < maxKeys)
    ? candidate : `${monthKey()}:overflow`;
  const key = admit(`${monthKey()}:${pro ? entitlement.th : sha(install)}`);
  const ipKey = pro ? null : admit(`${monthKey()}:ip:${sha(req.ip || 'anon')}`);
  const limit = (pro ? PRO_LIMITS : FREE_LIMITS)[kind];
  const used = store.usage[key]?.[kind] || 0;
  const ipUsed = ipKey && ipKey !== key ? (store.usage[ipKey]?.[kind] || 0) : 0;
  if (used + units > limit
      || (ipKey && ipKey !== key && ipUsed + units > limit * IP_CEILING_MULTIPLIER)) {
    globalCostRefund(kind, units);
    res.status(402).json({
      error: 'zen_pro_limit', kind, used, limit, pro,
      message: pro
        ? 'Zen Pro fair-use limit reached for this month.'
        : 'Free Zen limit reached for this month. Zen Pro raises it.',
    });
    return false;
  }
  store.usage[key] = store.usage[key] || {};
  store.usage[key][kind] = used + units;
  if (ipKey && ipKey !== key) {
    store.usage[ipKey] = store.usage[ipKey] || {};
    store.usage[ipKey][kind] = ipUsed + units;
  }
  saveStore(store, { urgent: false });
  req.zenQuota = { key, ipKey, kind, weight: units, settled: false };
  res.set?.('X-Zen-Usage', `${kind}:${used + units}/${limit}`);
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
    if (q.breakerOnly) { globalCostRefund(q.kind, q.weight || 1); return; }
    const store = loadStore();
    for (const key of new Set([q.key, q.ipKey])) {
      if (key && store.usage[key]?.[q.kind] > 0) {
        store.usage[key][q.kind] = Math.max(0,
          store.usage[key][q.kind] - (q.weight || 1));
      }
    }
    globalCostRefund(q.kind, q.weight || 1);
    saveStore(store, { urgent: false });
  } catch (e) { console.error('Zen Pro refund:', e.message); }
}
// Move a reserved unit to another kind (chat message that turned
// into a connector call). No limit re-check: the work is done;
// the unit simply lands in the right bucket.
export function swapQuotaKind(req, toKind, res) {
  const q = req.zenQuota;
  if (!q || q.settled || q.kind === toKind || !(toKind in FREE_LIMITS)) return true;
  if (q.breakerOnly) {
    globalCostRefund(q.kind, q.weight || 1);
    if (!globalCostAllows(toKind, q.weight || 1)) {
      globalCostAllows(q.kind, q.weight || 1);
    } else q.kind = toKind;
    return true;
  }
  try {
    const store = loadStore();
    // L9: re-check the destination bucket before moving the unit.
    const entitlement = readEntitlement(req.get?.('x-zen-entitlement'), requestInstallId(req));
    const limit = (entitlement ? PRO_LIMITS : FREE_LIMITS)[toKind];
    const used = store.usage[q.key]?.[toKind] || 0;
    const ipUsed = q.ipKey ? (store.usage[q.ipKey]?.[toKind] || 0) : 0;
    if (used + (q.weight || 1) > limit
        || (q.ipKey && q.ipKey !== q.key
          && ipUsed + (q.weight || 1) > limit * IP_CEILING_MULTIPLIER)) {
      refundQuota(req);
      if (res) {
        res.status(402).json({ error: 'zen_pro_limit', kind: toKind, used, limit,
          pro: Boolean(entitlement),
          message: 'Free Zen limit reached for this month. Zen Pro raises it.' });
      }
      return false;
    }
    globalCostRefund(q.kind, q.weight || 1);
    if (!globalCostAllows(toKind, q.weight || 1)) {
      // Breaker tripped by the swap: keep the original charge.
      globalCostAllows(q.kind, q.weight || 1);
      return true;
    }
    for (const key of new Set([q.key, q.ipKey])) {
      if (!key) continue;
      store.usage[key] = store.usage[key] || {};
      if (store.usage[key][q.kind] > 0) {
        store.usage[key][q.kind] = Math.max(0,
          store.usage[key][q.kind] - (q.weight || 1));
      }
      store.usage[key][toKind] = (store.usage[key][toKind] || 0) + (q.weight || 1);
    }
    q.kind = toKind;
    saveStore(store, { urgent: false });
    return true;
  } catch (e) { console.error('Zen Pro quota swap:', e.message); return true; }
}

// Express middleware factory. kind: message|agent|summary|connector|youtube
// Fail-safe: flag off or misconfigured -> allow. Only a confirmed
// exhausted quota returns 402 with a friendly, machine-readable body.
export function zenProGate(kind, kindFromBody, weightFromBody) {
  return (req, res, next) => {
    if (isOwner(req)) return next(); // no owner oracle header
    try {
      const actualKind = kindFromBody ? kindFromBody(req) : kind;
      if (!actualKind || !(actualKind in FREE_LIMITS)) return next();
      const weight = weightFromBody ? weightFromBody(req, actualKind) : 1;
      if (zenProMisconfigured()) {
        return res.status(503).json({
          error: 'zen_pro_misconfigured',
          message: 'Zen is temporarily unavailable.',
        });
      }
      if (!zenProEnabled()) {
        // Metering off (pre-launch): per-user quotas do not lock
        // anyone out, but the global daily cost breaker and the
        // refund-on-failure bookkeeping still apply (audit H2).
        const units = Math.max(1, Math.min(50, Math.round(Number(weight) || 1)));
        if (!globalCostAllows(actualKind, units)) {
          return res.status(503).json({
            error: 'zen_daily_capacity', kind: actualKind,
            message: 'Zen reached its daily capacity. Please try again tomorrow.',
          });
        }
        req.zenQuota = { key: null, ipKey: null, kind: actualKind,
          weight: units, settled: false, breakerOnly: true };
        if (typeof res.on === 'function') {
          res.on('finish', () => {
            if (res.statusCode >= 400) refundQuota(req);
          });
        }
        return next();
      }
      if (!reserveQuota(req, res, actualKind, weight)) return undefined;
      return next();
    } catch (e) {
      console.error('Zen Pro gate error:', e.message);
      return res.status(503).json({ error: 'Zen is temporarily unavailable.' });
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
        if (zenProMisconfigured()) {
          return res.status(503).json({ error: 'zen_pro_misconfigured',
            message: 'Zen is temporarily unavailable.' });
        }
        // Weight by snapshot size: a 12k-char page + 120 elements
        // costs several plain steps (audit H2).
        const snapshotChars = JSON.stringify(req.body?.page || {}).length
          + JSON.stringify(req.body?.browser || {}).length;
        const weight = Math.min(3, 1 + Math.floor(snapshotChars / 16000));
        if (zenProEnabled()) {
          if (!reserveQuota(req, res, 'agent', weight)) return undefined;
        } else if (!globalCostAllows('agent', weight)) {
          return res.status(503).json({ error: 'zen_daily_capacity',
            kind: 'agent',
            message: 'Zen reached its daily capacity. Please try again tomorrow.' });
        } else {
          req.zenQuota = { key: null, ipKey: null, kind: 'agent',
            weight, settled: false, breakerOnly: true };
          if (typeof res.on === 'function') {
            res.on('finish', () => {
              if (res.statusCode >= 400) refundQuota(req);
            });
          }
        }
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
      console.error('Zen Agent gate error:', e.message);
      return res.status(503).json({ error: 'Zen is temporarily unavailable.' });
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
  const codePresented = Boolean(req.get?.('x-zen-owner-code'));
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
  // Audit H3: audience alone is not authentication - any Google
  // account can mint a token for a public audience. The service
  // account email is REQUIRED; without it OIDC auth fails closed.
  const expectedEmail = (process.env.RTDN_OIDC_SERVICE_ACCOUNT_EMAIL || '')
    .trim().toLowerCase();
  if (!audience || !expectedEmail || !token
      || String(token).length > 8192) return false;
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
  const nowSec = Date.now() / 1000;
  if (!payload.exp || payload.exp < nowSec - 60) return false;
  if (payload.nbf && payload.nbf > nowSec + 60) return false;
  if (payload.iat && payload.iat > nowSec + 300) return false;
  if (String(payload.email || '').toLowerCase() !== expectedEmail
      || payload.email_verified !== true) return false;
  if (Date.now() - googleCertsCache.at > 3600 * 1000 || !googleCertsCache.keys.length) {
    const upstream = await fetch('https://www.googleapis.com/oauth2/v3/certs',
      { signal: AbortSignal.timeout(5000) });
    if (!upstream.ok) return false;
    // Cap the JWKS body/keys (audit H3): never parse an
    // unbounded upstream document on an auth path.
    const declared = Number(upstream.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > 65536) return false;
    const text = (await upstream.text()).slice(0, 65537);
    if (text.length > 65536) return false;
    const jwks = JSON.parse(text);
    googleCertsCache = { at: Date.now(),
      keys: (Array.isArray(jwks.keys) ? jwks.keys : []).slice(0, 20)
        .filter((k) => k && typeof k.kid === 'string' && k.kid.length <= 128) };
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
  // Header only, never ?token= (query strings land in logs -
  // audit H3), and the secret must be long enough to matter.
  if (secret.length >= 32) {
    const presented = String(req.get?.('x-rtdn-secret') || '');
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

  app.use('/api/entitlement', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.get('/api/entitlement/status', statusLimiter, async (req, res) => {
    if (!ownerOracleGuard(req, res)) return;
    const entitlement = readEntitlement(req.get('x-zen-entitlement'), requestInstallId(req));
    const owner = isOwner(req);
    await noteOwnerResult(req, owner);
    res.json({
      enabled: zenProEnabled(), pro: Boolean(entitlement) || owner,
      owner, unlimited: owner,
      freeLimits: FREE_LIMITS, proLimits: PRO_LIMITS, productId: PRODUCT_ID,
      // Store backend is operational detail: owner only (M6).
      ...(owner ? { store: { backend: storeStatus().backend,
        durable: storeStatus().durable,
        documentErrors: storeStatus().documentErrors } } : {}),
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
    const owner = isOwner(req, { codeOnly: true });
    await noteOwnerResult(req, owner);
    if (!owner) return res.status(403).json({ error: 'Owner only.' });
    res.set('Cache-Control', 'no-store');
    res.set('Content-Disposition', 'attachment; filename="zen-store-export.json"');
    return res.json({ ...exportSnapshot(), status: storeStatus() });
  });
  app.post('/api/entitlement/store-import', storeLimiter, async (req, res) => {
    if (!ownerOracleGuard(req, res)) return;
    const owner = isOwner(req, { codeOnly: true });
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

  // RTDN: authenticated Pub/Sub push. Configure ONE of:
  //  RTDN_SHARED_SECRET (>=32 chars): header x-rtdn-secret on
  //    the push subscription, timing-safe compared. Query-string
  //    tokens are no longer accepted.
  //  RTDN_OIDC_AUDIENCE + RTDN_OIDC_SERVICE_ACCOUNT_EMAIL (both
  //    required): Google-signed OIDC JWT in Authorization:
  //    Bearer, verified against Google JWKS (iss/aud/exp/email).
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
      // Replay/dedupe (audit M7): Pub/Sub redelivers; a seen
      // messageId is acked without re-acting.
      const messageId = String(req.body?.message?.messageId || '');
      if (/^[A-Za-z0-9_-]{1,128}$/.test(messageId)) {
        const store = loadStore();
        store.rtdnSeen = store.rtdnSeen || {};
        if (store.rtdnSeen[messageId]) return res.status(204).end();
        store.rtdnSeen[messageId] = Date.now();
        saveStore(store);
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
// Parse an IPv4 literal in dotted, integer, hex or octal form
// (URL parsers normalize most, but validateSearchTemplate and
// direct callers may see raw forms). Returns [a,b,c,d] or null.
function parseIpv4(host) {
  const part = (v) => {
    if (/^0x[0-9a-f]+$/i.test(v)) return parseInt(v, 16);
    if (/^0[0-7]+$/.test(v) && v.length > 1) return parseInt(v, 8);
    if (/^\d+$/.test(v)) return Number(v);
    return NaN;
  };
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    const n = part(host);
    if (!Number.isFinite(n) || n > 0xffffffff) return null;
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  }
  const parts = host.split('.');
  if (parts.length < 2 || parts.length > 4) return null;
  const nums = parts.map(part);
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
  // inet_aton shorthand: last part spans the remaining bytes.
  const lastMax = [0, 0xffffff, 0xffff, 0xff][parts.length - 1];
  if (nums.slice(0, -1).some((n) => n > 255) || nums[nums.length - 1] > lastMax) {
    return null;
  }
  const bytes = nums.slice(0, -1);
  let rest = nums[nums.length - 1];
  for (let i = bytes.length; i < 4; i += 1) {
    const shift = (3 - i) * 8;
    bytes.push((rest >>> shift) & 255);
  }
  return bytes;
}
function isPrivateIpv4([a, b, c]) {
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
    || (a === 192 && b === 88 && c === 99); // 6to4 relay anycast (deprecated)
}
// Expand an IPv6 literal to 8 groups, resolving an embedded
// dotted-quad tail. Returns null when malformed.
function parseIpv6(host) {
  let h = host.split('%')[0]; // strip zone id
  const v4Tail = h.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Tail) {
    const v4 = parseIpv4(v4Tail[1]);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    h = `${h.slice(0, h.length - v4Tail[1].length)}${hi}:${lo}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side) => (side === '' ? []
    : side.split(':').map((g) => (/^[0-9a-f]{1,4}$/i.test(g)
      ? parseInt(g, 16) : NaN)));
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if ([...left, ...right].some((g) => !Number.isFinite(g))) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  if (left.length + right.length > 7) return null;
  return [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
}
function embeddedIpv4(groups) {
  return [(groups[6] >> 8) & 255, groups[6] & 255,
    (groups[7] >> 8) & 255, groups[7] & 255];
}
export function isPrivateOrReservedHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '')
    .replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost')
      || host.endsWith('.local') || host.endsWith('.internal')
      || host.endsWith('.home.arpa') || host.endsWith('.invalid')
      || host.endsWith('.test') || host.endsWith('.example')
      || (!host.includes('.') && !host.includes(':'))) {
    return true;
  }
  const v4 = parseIpv4(host);
  if (v4) return isPrivateIpv4(v4);
  if (host.includes(':')) {
    const g = parseIpv6(host);
    if (!g) return true; // malformed literal: fail closed
    const [a, b] = g;
    if (g.every((x) => x === 0)) return true; // ::
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
    if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
    if ((a & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (a === 0x2001 && b === 0x0db8) return true; // documentation
    if (a === 0x0100 && (b & 0xffc0) === 0) return true; // 100::/64 discard
    if (a === 0x2001 && (b & 0xfff0) === 0x0010) return true; // ORCHID
    if (a === 0x2001 && b === 0x0002) return true; // benchmarking
    // IPv4-mapped ::ffff:0:0/96 and IPv4-compatible ::/96,
    // in dotted AND hex form (::ffff:7f00:1) - audit M1.
    if (g.slice(0, 5).every((x) => x === 0)
        && (g[5] === 0xffff || g[5] === 0)) {
      return isPrivateIpv4(embeddedIpv4(g));
    }
    // NAT64 64:ff9b::/96 and local-use 64:ff9b:1::/48 embed the
    // real IPv4 in the low 32 bits.
    if (a === 0x0064 && b === 0xff9b) {
      return isPrivateIpv4(embeddedIpv4(g));
    }
    // 6to4 2002::/16 embeds the IPv4 in groups 1-2.
    if (a === 0x2002) {
      return isPrivateIpv4([(g[1] >> 8) & 255, g[1] & 255,
        (g[2] >> 8) & 255, g[2] & 255]);
    }
    // Teredo 2001:0000::/32 embeds a server IPv4; treat the
    // whole prefix as non-public for navigation purposes.
    if (a === 0x2001 && b === 0x0000) return true;
    return false;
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
// Custom search template (audit Z3 + 2027-01-02 M1): https only,
// exactly one %s and it must be in the path/query - never in the
// authority, where the query text would become (part of) the
// host and leak to an attacker-chosen endpoint. No credentials,
// no IP-literal host of any form, no custom port, public host.
export function validateSearchTemplate(value) {
  const template = String(value || '').trim();
  if (!template || template.length > 500) return null;
  if ((template.match(/%s/g) || []).length !== 1) return null;
  const authorityEnd = template.indexOf('/', 'https://'.length);
  const placeholderAt = template.indexOf('%s');
  if (!template.startsWith('https://') || authorityEnd === -1
      || placeholderAt < authorityEnd) return null;
  let parsed;
  try { parsed = new URL(template.replace('%s', 'QUERY')); } catch (_) { return null; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password
      || parsed.port) return null;
  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrReservedHost(host) || host.includes(':')
      || parseIpv4(host) || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)
      || !/\.[a-z]{2,}$/.test(host)) return null;
  return template;
}
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
