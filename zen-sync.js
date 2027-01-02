// OxyZen account + E2E-encrypted sync, Phase 1 (bookmarks /
// tabs / settings). Plan: oxyzen-account-sync-plan.md.
//
// Hard rules enforced here:
//  - Postgres only. Sync is OFF (503 on every /api/sync/*
//    route) unless ZEN_SYNC_ENABLED=true AND DATABASE_URL is
//    set AND the schema init succeeded. There is deliberately
//    NO file fallback for accounts: a redeploy must never be
//    able to silently reset or fork account data.
//  - The server stores ciphertext only. Record payloads and
//    wrapped master keys are opaque base64 blobs; nothing in
//    this module can decrypt them, and no plaintext (password,
//    token, email, ciphertext) is ever written to logs.
//  - Login password != encryption key. The password is hashed
//    with scrypt for login only; the master key is wrapped
//    client-side (password / recovery / passkey methods) and
//    stored here as an opaque blob per method.
//  - Access tokens (15 min) and rotating refresh tokens are
//    stored as SHA-256 hashes only. Refresh reuse after a
//    short grace window revokes the session.
//  - Writes carry base_version; a mismatch is a 409 conflict
//    and the whole batch is rejected (all-or-nothing), so the
//    client merges and retries. Quotas: 10 MB ciphertext and
//    5 devices per account, batch <= 500 records / 1 MB.
//
// Owner env vars (set on Render himself, never in code):
//  ZEN_SYNC_ENABLED=true            master switch (default off)
//  DATABASE_URL=postgres://...      required; sync stays 503
//                                   without it even if enabled
//  ZEN_SYNC_REGISTRATION_OPEN=false close sign-ups, logins keep
//                                   working (default open)
//  ZEN_SYNC_MAX_ACCOUNTS=<n>        hard account cap (0 = none)
//  ZEN_SYNC_REQUIRE_EMAIL_VERIFICATION=true
//                                   block data endpoints until
//                                   the email is verified; only
//                                   sensible together with the
//                                   mail webhook below
//  ZEN_SYNC_MAIL_WEBHOOK_URL=https://...
//                                   receives POST {kind, email,
//                                   token, expires_at} for
//                                   verify_email / password_reset
//  ZEN_SYNC_MAIL_WEBHOOK_SECRET=... sent as X-Zen-Sync-Mail-Secret
//  ZEN_DB_SSL / ZEN_DB_ALLOW_PLAINTEXT: same TLS rules as
//  zen-store.js (shared sslOption).
import crypto from 'crypto';
import { sslOption } from './zen-store.js';

export const SYNC_COLLECTIONS = ['bookmarks', 'tabs', 'settings'];
export const SYNC_KEY_METHODS = ['password', 'recovery', 'passkey'];
export const SYNC_LIMITS = Object.freeze({
  quotaBytes: 10 * 1024 * 1024,
  maxDevices: 5,
  maxRecordsPerAccount: 100000,
  batchMaxRecords: 500,
  batchMaxCiphertextBytes: 1024 * 1024,
  recordMaxCiphertextBytes: 512 * 1024,
  pageMaxRecords: 500,
  accessTokenTtlMs: 15 * 60 * 1000,
  refreshTokenTtlMs: 60 * 24 * 3600 * 1000,
  tombstoneRetentionMs: 90 * 24 * 3600 * 1000,
  pairingTtlMs: 5 * 60 * 1000,
});

// scrypt parameters for login passwords. N=32768 (~32 MB per
// run) is the Render-free compromise; the stored format is
// versioned (scrypt$N$r$p$salt$hash) and hashes are upgraded
// transparently on login if these constants rise later.
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64, maxmem: 128 * 1024 * 1024 };
const REFRESH_GRACE_MS = 60 * 1000; // retry window for rotation
const INIT_RETRY_MS = 30 * 1000;

const sha256Hex = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const nowIso = (ms) => new Date(ms).toISOString();
const toMs = (v) => (v instanceof Date ? v.getTime() : Date.parse(v) || 0);
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// Never log a connection string or payload: strip URL-shaped
// credentials and cap length, same rule as zen-store.js.
function safeError(e) {
  return String(e?.message || e || 'unknown error')
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgres://<redacted>')
    .slice(0, 300);
}

class SyncError extends Error {
  constructor(status, code, extra = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
const bad = (code = 'invalid_request') => new SyncError(400, code);

// ----------------------------------------------------------------
// Validation. Everything client-sent is untrusted; ciphertext is
// validated for shape/size only, never interpreted.
export function normalizeEmail(raw) {
  if (typeof raw !== 'string') return null;
  const email = raw.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return null;
  return email;
}
export function validatePassword(raw) {
  if (typeof raw !== 'string') return null;
  if (raw.length < 10 || raw.length > 256) return null;
  return raw;
}
const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
export function decodeBase64(raw, { min = 1, max = Infinity } = {}) {
  if (typeof raw !== 'string' || raw.length === 0 || !B64_RE.test(raw)) return null;
  const buf = Buffer.from(raw, 'base64');
  if (buf.length < min || buf.length > max) return null;
  return buf;
}
const RECORD_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanLabel(raw, max) {
  if (typeof raw !== 'string') return '';
  // Printable only, no control chars; device labels are the one
  // piece of client plaintext metadata we keep, so keep it tiny.
  return raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}
function parseDevice(raw) {
  if (raw === undefined || raw === null) return { name: '', platform: '' };
  if (!isPlainObject(raw)) throw bad('invalid_device');
  return { name: cleanLabel(raw.name, 80), platform: cleanLabel(raw.platform, 32) };
}
function parseWrappedKey(raw) {
  if (!isPlainObject(raw)) throw bad('invalid_wrapped_key');
  if (!SYNC_KEY_METHODS.includes(raw.method)) throw bad('invalid_key_method');
  const wrapped = decodeBase64(raw.wrapped_key, { min: 32, max: 8192 });
  if (!wrapped) throw bad('invalid_wrapped_key');
  let kdfParams = {};
  if (raw.kdf_params !== undefined && raw.kdf_params !== null) {
    if (!isPlainObject(raw.kdf_params)) throw bad('invalid_kdf_params');
    if (JSON.stringify(raw.kdf_params).length > 2048) throw bad('invalid_kdf_params');
    kdfParams = raw.kdf_params;
  }
  let baseVersion = 0;
  if (raw.base_version !== undefined) {
    if (!Number.isSafeInteger(raw.base_version) || raw.base_version < 0) {
      throw bad('invalid_base_version');
    }
    baseVersion = raw.base_version;
  }
  return {
    method: raw.method,
    wrappedKey: raw.wrapped_key,
    kdfParams,
    baseVersion,
  };
}
function parseRecord(raw) {
  if (!isPlainObject(raw)) throw bad('invalid_record');
  if (typeof raw.record_id !== 'string' || !RECORD_ID_RE.test(raw.record_id)) {
    throw bad('invalid_record_id');
  }
  if (!Number.isSafeInteger(raw.base_version) || raw.base_version < 0) {
    throw bad('invalid_base_version');
  }
  const deleted = raw.deleted === true;
  if (deleted) {
    // Tombstones carry no ciphertext, ever.
    if (raw.ciphertext != null || raw.nonce != null) throw bad('tombstone_has_ciphertext');
    return { recordId: raw.record_id, baseVersion: raw.base_version,
      deleted: true, ciphertext: null, nonce: null, sizeBytes: 0 };
  }
  const ct = decodeBase64(raw.ciphertext,
    { min: 16, max: SYNC_LIMITS.recordMaxCiphertextBytes });
  const nonce = decodeBase64(raw.nonce, { min: 12, max: 32 });
  if (!ct) throw bad('invalid_ciphertext');
  if (!nonce) throw bad('invalid_nonce');
  return { recordId: raw.record_id, baseVersion: raw.base_version,
    deleted: false, ciphertext: raw.ciphertext, nonce: raw.nonce,
    sizeBytes: ct.length + nonce.length };
}

// ----------------------------------------------------------------
// Password hashing (async scrypt, bounded concurrency so a login
// flood cannot pin every CPU / blow the heap with 32 MB runs).
let scryptActive = 0;
const scryptWaiters = [];
function scryptRun(password, salt, keylen, params) {
  return new Promise((resolve, reject) => {
    const start = () => {
      scryptActive += 1;
      crypto.scrypt(password, salt, keylen, params, (err, derived) => {
        scryptActive -= 1;
        const next = scryptWaiters.shift();
        if (next) next();
        if (err) reject(err); else resolve(derived);
      });
    };
    if (scryptActive < 4) start();
    else if (scryptWaiters.length < 32) scryptWaiters.push(start);
    else reject(new SyncError(429, 'too_many_requests', { retry_after_seconds: 5 }));
  });
}
export async function hashPassword(password, params = SCRYPT) {
  const salt = crypto.randomBytes(16);
  const derived = await scryptRun(password, salt, params.keylen, params);
  return ['scrypt', params.N, params.r, params.p,
    salt.toString('base64'), derived.toString('base64')].join('$');
}
export async function verifyPassword(password, stored) {
  try {
    const [tag, n, r, p, saltB64, hashB64] = String(stored || '').split('$');
    const N = Number(n); const rr = Number(r); const pp = Number(p);
    if (tag !== 'scrypt' || !(N >= 1024 && N <= 262144)
        || !(rr >= 1 && rr <= 16) || !(pp >= 1 && pp <= 4)) return false;
    const expected = Buffer.from(hashB64 || '', 'base64');
    if (expected.length < 32 || expected.length > 128) return false;
    const actual = await scryptRun(password, Buffer.from(saltB64 || '', 'base64'),
      expected.length, { N, r: rr, p: pp, maxmem: 512 * 1024 * 1024 });
    return crypto.timingSafeEqual(actual, expected);
  } catch (e) {
    if (e instanceof SyncError) throw e;
    return false;
  }
}
const passwordNeedsRehash = (stored, params = SCRYPT) => {
  const [, n, r, p] = String(stored || '').split('$');
  return Number(n) < params.N || Number(r) < params.r || Number(p) < params.p;
};
// Dummy hash so unknown-email logins pay the same scrypt cost
// as wrong-password logins (no timing oracle for account
// existence). Generated once per process.
const dummyHashByParams = new Map();
const dummyHash = (params = SCRYPT) => {
  const key = `${params.N}/${params.r}/${params.p}`;
  if (!dummyHashByParams.has(key)) {
    dummyHashByParams.set(key,
      hashPassword(crypto.randomBytes(24).toString('base64'), params));
  }
  return dummyHashByParams.get(key);
};

const newToken = (prefix) => `${prefix}_${crypto.randomBytes(32).toString('base64url')}`;

// ----------------------------------------------------------------
// Rate limiter: fixed window, keyed by IP or account. Separate
// from the global /api limiter (server.js skips /api/sync there;
// these per-endpoint ceilings are the sync abuse bound).
function rateLimit({ windowMs, max, keyFn }) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const key = keyFn(req);
    let entry = hits.get(key);
    if (!entry || now - entry.start >= windowMs) {
      entry = { start: now, count: 0 };
      hits.set(key, entry);
      if (hits.size > 20000) hits.clear();
    }
    entry.count += 1;
    if (entry.count > max) {
      const retry = Math.max(1, Math.ceil((entry.start + windowMs - now) / 1000));
      res.set('Retry-After', String(retry));
      return res.status(429).json({ error: 'too_many_requests', retry_after_seconds: retry });
    }
    return next();
  };
}
const ipKey = (req) => `ip:${req.ip || 'anon'}`;
const accountKey = (req) => `acct:${req.syncAuth?.accountId || req.ip || 'anon'}`;

// ----------------------------------------------------------------
// Schema. App-generated UUIDs (no pgcrypto dependency), JSON
// kept as text (kdf_params is opaque client data), one sequence
// for the delta-sync cursor. All tables prefixed sync_.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sync_accounts (
     id uuid PRIMARY KEY,
     email text NOT NULL UNIQUE,
     password_hash text NOT NULL,
     email_verified_at timestamptz,
     failed_logins integer NOT NULL DEFAULT 0,
     locked_until timestamptz,
     storage_bytes bigint NOT NULL DEFAULT 0,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS sync_devices (
     id uuid PRIMARY KEY,
     account_id uuid NOT NULL REFERENCES sync_accounts(id) ON DELETE CASCADE,
     name text NOT NULL DEFAULT '',
     platform text NOT NULL DEFAULT '',
     created_at timestamptz NOT NULL DEFAULT now(),
     last_seen_at timestamptz NOT NULL DEFAULT now(),
     revoked_at timestamptz
   )`,
  `CREATE INDEX IF NOT EXISTS sync_devices_account_idx
     ON sync_devices (account_id)`,
  `CREATE TABLE IF NOT EXISTS sync_sessions (
     id uuid PRIMARY KEY,
     account_id uuid NOT NULL REFERENCES sync_accounts(id) ON DELETE CASCADE,
     device_id uuid NOT NULL REFERENCES sync_devices(id) ON DELETE CASCADE,
     access_token_hash text NOT NULL UNIQUE,
     access_expires_at timestamptz NOT NULL,
     refresh_token_hash text NOT NULL UNIQUE,
     refresh_expires_at timestamptz NOT NULL,
     prev_refresh_token_hash text,
     prev_refresh_rotated_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT now(),
     last_used_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS sync_sessions_account_idx
     ON sync_sessions (account_id)`,
  // Hashes of rotated-out refresh tokens, kept until the
  // session dies, so reuse of ANY old token (not just the
  // previous generation) is detected and revokes the session.
  `CREATE TABLE IF NOT EXISTS sync_refresh_history (
     session_id uuid NOT NULL REFERENCES sync_sessions(id) ON DELETE CASCADE,
     token_hash text NOT NULL UNIQUE,
     rotated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS sync_wrapped_keys (
     account_id uuid NOT NULL REFERENCES sync_accounts(id) ON DELETE CASCADE,
     method text NOT NULL CHECK (method IN ('password','recovery','passkey')),
     wrapped_key text NOT NULL,
     kdf_params text NOT NULL DEFAULT '{}',
     version integer NOT NULL DEFAULT 1,
     stale boolean NOT NULL DEFAULT false,
     updated_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (account_id, method)
   )`,
  `CREATE SEQUENCE IF NOT EXISTS sync_records_seq`,
  `CREATE TABLE IF NOT EXISTS sync_records (
     account_id uuid NOT NULL REFERENCES sync_accounts(id) ON DELETE CASCADE,
     collection text NOT NULL CHECK (collection IN ('bookmarks','tabs','settings')),
     record_id text NOT NULL,
     version bigint NOT NULL,
     ciphertext text,
     nonce text,
     deleted boolean NOT NULL DEFAULT false,
     size_bytes integer NOT NULL DEFAULT 0,
     device_id uuid,
     seq bigint NOT NULL,
     updated_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (account_id, collection, record_id)
   )`,
  `CREATE INDEX IF NOT EXISTS sync_records_cursor_idx
     ON sync_records (account_id, collection, seq)`,
  `CREATE TABLE IF NOT EXISTS sync_email_tokens (
     id uuid PRIMARY KEY,
     account_id uuid NOT NULL REFERENCES sync_accounts(id) ON DELETE CASCADE,
     kind text NOT NULL CHECK (kind IN ('verify_email','password_reset')),
     token_hash text NOT NULL UNIQUE,
     expires_at timestamptz NOT NULL,
     used_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS sync_pairing_sessions (
     id uuid PRIMARY KEY,
     secret_hash text NOT NULL,
     public_key text NOT NULL,
     device_name text NOT NULL DEFAULT '',
     device_platform text NOT NULL DEFAULT '',
     account_id uuid REFERENCES sync_accounts(id) ON DELETE CASCADE,
     approver_device_id uuid,
     encrypted_master_key text,
     encrypted_session text,
     status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','claimed')),
     expires_at timestamptz NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS sync_pairing_expiry_idx
     ON sync_pairing_sessions (expires_at)`,
  // Metadata-only audit trail: event names + timestamps, never
  // email, IP, or content. No FK on account_id so account
  // deletion can wipe its rows explicitly (and does).
  `CREATE TABLE IF NOT EXISTS sync_audit (
     id uuid PRIMARY KEY,
     account_id uuid,
     event text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
];


// ---- QR device pairing crypto -------------------------------------
// Ephemeral ECDH P-256 -> HKDF-SHA256 -> AES-256-GCM. The server
// encrypts only the session bundle it mints; the master key blob is
// encrypted device-to-device and is opaque here.
export function pairingEncrypt(publicKeyB64, pairingId, plaintext) {
  const publicKey = crypto.createPublicKey({
    key: Buffer.from(publicKeyB64, 'base64'), format: 'der', type: 'spki',
  });
  const ephemeralPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const shared = crypto.diffieHellman({ privateKey: ephemeralPair.privateKey, publicKey });
  const key = Buffer.from(crypto.hkdfSync('sha256', shared,
    Buffer.from(pairingId), Buffer.from('oxyzen-pair-v1'), 32));
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`oxyzen-pair-v1:${pairingId}`));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  const ephemeral = ephemeralPair.publicKey.export({ format: 'der', type: 'spki' });
  return Buffer.from(JSON.stringify({
    v: 1,
    ephemeral_public_key: ephemeral.toString('base64'),
    nonce: nonce.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  })).toString('base64');
}
function parsePairingPublicKey(value) {
  if (typeof value !== 'string' || value.length > 512) return null;
  try {
    const der = Buffer.from(value, 'base64');
    if (der.length < 80 || der.length > 160 || der.toString('base64') !== value) return null;
    const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ec'
        || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return null;
    return value;
  } catch (_) { return null; }
}
function parsePairingBlob(value) {
  if (typeof value !== 'string' || value.length > 8192) return null;
  try {
    const raw = Buffer.from(value, 'base64');
    if (raw.toString('base64') !== value) return null;
    const obj = JSON.parse(raw.toString('utf8'));
    if (!isPlainObject(obj) || obj.v !== 1
        || !parsePairingPublicKey(obj.ephemeral_public_key)) return null;
    const nonce = Buffer.from(String(obj.nonce || ''), 'base64');
    const ciphertext = Buffer.from(String(obj.ciphertext || ''), 'base64');
    if (nonce.length !== 12 || ciphertext.length < 48 || ciphertext.length > 4096) return null;
    return value;
  } catch (_) { return null; }
}

// ----------------------------------------------------------------
export function createSyncService(options = {}) {
  const env = options.env || process.env;
  const now = options.now || (() => Date.now());
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const scryptParams = options.scryptParams || SCRYPT;
  // An injected pool (tests) counts as "database configured";
  // production builds its own pool from DATABASE_URL in init().
  let pool = options.pool || null;
  let ownPool = false;
  let ready = false;
  let initPromise = null;
  let lastInitAttempt = 0;
  let cleanupTimer = null;
  let warnedDisabled = false;
  const warnedConfig = new Set();
  const warnConfigOnce = (key, message) => {
    if (warnedConfig.has(key)) return;
    warnedConfig.add(key);
    console.error(message);
  };

  const flagOn = () => options.pool ? true : env.ZEN_SYNC_ENABLED === 'true';
  const databaseUrl = () => (env.DATABASE_URL || '').trim();
  const enabled = () => ready && Boolean(pool);
  const registrationOpen = () => env.ZEN_SYNC_REGISTRATION_OPEN !== 'false';
  const maxAccounts = () => {
    const n = Number(env.ZEN_SYNC_MAX_ACCOUNTS);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  };
  const requireVerified = () => env.ZEN_SYNC_REQUIRE_EMAIL_VERIFICATION === 'true';

  async function audit(client, accountId, event) {
    try {
      await client.query(
        'INSERT INTO sync_audit (id, account_id, event) VALUES ($1, $2, $3)',
        [crypto.randomUUID(), accountId, event]);
    } catch (_) { /* audit must never break the request */ }
  }

  async function sendMailToken(kind, email, token, expiresAtMs) {
    const url = (env.ZEN_SYNC_MAIL_WEBHOOK_URL || '').trim();
    if (!url || typeof fetchImpl !== 'function') return false;
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(env.ZEN_SYNC_MAIL_WEBHOOK_SECRET
            ? { 'X-Zen-Sync-Mail-Secret': env.ZEN_SYNC_MAIL_WEBHOOK_SECRET } : {}),
        },
        body: JSON.stringify({ kind, email, token, expires_at: nowIso(expiresAtMs) }),
        signal: AbortSignal.timeout(5000),
      });
      return Boolean(res && res.ok);
    } catch (_) {
      console.error('[sync] mail webhook delivery failed');
      return false;
    }
  }
  async function issueEmailToken(accountId, email, kind, ttlMs) {
    const token = newToken(kind === 'verify_email' ? 'oev' : 'opr');
    const expiresAt = now() + ttlMs;
    await pool.query(
      'DELETE FROM sync_email_tokens WHERE account_id = $1 AND kind = $2 AND used_at IS NULL',
      [accountId, kind]);
    await pool.query(
      `INSERT INTO sync_email_tokens (id, account_id, kind, token_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [crypto.randomUUID(), accountId, kind, sha256Hex(token), nowIso(expiresAt)]);
    await sendMailToken(kind, email, token, expiresAt);
  }

  // ---- init ------------------------------------------------------
  async function init() {
    if (ready) return true;
    if (initPromise) return initPromise;
    lastInitAttempt = now();
    initPromise = (async () => {
      try {
        if (!flagOn()) {
          if (!warnedDisabled) {
            warnedDisabled = true;
            console.log('[sync] ZEN_SYNC_ENABLED is not true; sync disabled (503)');
          }
          return false;
        }
        if (!pool) {
          if (!databaseUrl()) {
            warnConfigOnce('no-database-url', '[sync] enabled but DATABASE_URL '
              + 'is not set; sync stays disabled (503), no file fallback for accounts');
            return false;
          }
          let pg;
          try { pg = await import('pg'); } catch (_) {
            warnConfigOnce('no-pg', '[sync] DATABASE_URL set but "pg" package missing; sync disabled (503)');
            return false;
          }
          const Pool = pg.Pool || pg.default?.Pool;
          if (!Pool) { console.error('[sync] pg exposes no Pool; sync disabled (503)'); return false; }
          let url;
          try {
            url = new URL(databaseUrl());
            if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('bad');
          } catch (_) {
            warnConfigOnce('bad-url', '[sync] DATABASE_URL is not a valid postgres:// URL; sync disabled (503)');
            return false;
          }
          let ssl;
          try { ssl = sslOption(url); } catch (e) {
            console.error('[sync] refusing database connection:', safeError(e));
            return false;
          }
          url.searchParams.delete('sslmode');
          url.searchParams.delete('channel_binding');
          pool = new Pool({
            connectionString: url.toString(),
            ssl,
            max: 3,
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 8000,
            query_timeout: 15000,
          });
          ownPool = true;
          pool.on?.('error', (e) => {
            console.error('[sync] postgres pool error:', safeError(e));
          });
        }
        for (const stmt of SCHEMA) await pool.query(stmt);
        ready = true;
        if (requireVerified() && !(env.ZEN_SYNC_MAIL_WEBHOOK_URL || '').trim()) {
          console.error('[sync] WARNING: email verification required but '
            + 'ZEN_SYNC_MAIL_WEBHOOK_URL is not set; nobody can verify');
        }
        console.log('[sync] account sync enabled (Postgres)');
        startCleanup();
        return true;
      } catch (e) {
        console.error('[sync] init failed; sync disabled (503):', safeError(e));
        if (ownPool && pool) { try { await pool.end(); } catch (_) { } pool = null; ownPool = false; }
        ready = false;
        return false;
      } finally {
        initPromise = null;
      }
    })();
    return initPromise;
  }
  function startCleanup() {
    if (cleanupTimer) return;
    const run = async () => {
      if (!enabled()) return;
      try {
        const t = now();
        await pool.query('DELETE FROM sync_records WHERE deleted = true AND updated_at < $1',
          [nowIso(t - SYNC_LIMITS.tombstoneRetentionMs)]);
        await pool.query('DELETE FROM sync_sessions WHERE refresh_expires_at < $1',
          [nowIso(t)]);
        await pool.query('DELETE FROM sync_email_tokens WHERE expires_at < $1',
          [nowIso(t)]);
      } catch (e) {
        console.error('[sync] cleanup failed:', safeError(e));
      }
    };
    cleanupTimer = setInterval(run, 24 * 3600 * 1000);
    cleanupTimer.unref?.();
    setTimeout(run, 60 * 1000).unref?.();
  }
  async function close() {
    if (cleanupTimer) { clearInterval(cleanupTimer); cleanupTimer = null; }
    if (ownPool && pool) { try { await pool.end(); } catch (_) { } }
    pool = options.pool || null;
    ownPool = false;
    ready = false;
  }

  // ---- helpers ---------------------------------------------------
  const quotasJson = () => ({
    quota_bytes: SYNC_LIMITS.quotaBytes,
    max_devices: SYNC_LIMITS.maxDevices,
    batch_max_records: SYNC_LIMITS.batchMaxRecords,
    batch_max_ciphertext_bytes: SYNC_LIMITS.batchMaxCiphertextBytes,
    record_max_ciphertext_bytes: SYNC_LIMITS.recordMaxCiphertextBytes,
  });
  async function issueSession(client, accountId, deviceId) {
    const accessToken = newToken('oat');
    const refreshToken = newToken('ort');
    const t = now();
    await client.query(
      `INSERT INTO sync_sessions (id, account_id, device_id, access_token_hash,
         access_expires_at, refresh_token_hash, refresh_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [crypto.randomUUID(), accountId, deviceId, sha256Hex(accessToken),
        nowIso(t + SYNC_LIMITS.accessTokenTtlMs), sha256Hex(refreshToken),
        nowIso(t + SYNC_LIMITS.refreshTokenTtlMs)]);
    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      access_expires_at: nowIso(t + SYNC_LIMITS.accessTokenTtlMs),
      refresh_expires_at: nowIso(t + SYNC_LIMITS.refreshTokenTtlMs),
    };
  }
  async function wrappedKeysJson(client, accountId) {
    const res = await client.query(
      `SELECT method, wrapped_key, kdf_params, version, stale, updated_at
       FROM sync_wrapped_keys WHERE account_id = $1 ORDER BY method`,
      [accountId]);
    return res.rows.map((r) => ({
      method: r.method,
      wrapped_key: r.wrapped_key,
      kdf_params: safeParseJson(r.kdf_params),
      version: Number(r.version),
      stale: Boolean(r.stale),
      updated_at: nowIso(toMs(r.updated_at)),
    }));
  }
  function safeParseJson(v) {
    try { const p = JSON.parse(v); return isPlainObject(p) ? p : {}; }
    catch (_) { return {}; }
  }
  async function withTx(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) { }
      throw e;
    } finally {
      client.release();
    }
  }

  // ---- middleware --------------------------------------------------
  function requireEnabled(req, res, next) {
    if (enabled()) return next();
    // Background retry if the DB was down at boot; the request
    // itself still gets a clean 503, never a hang or a fallback.
    if (flagOn() && now() - lastInitAttempt >= INIT_RETRY_MS) {
      init().catch(() => { });
    }
    return res.status(503).json({ error: 'sync_disabled', enabled: false });
  }
  async function requireAuth(req, res, next) {
    try {
      const header = String(req.get?.('authorization') || '');
      const match = /^Bearer\s+(\S+)$/i.exec(header);
      if (!match) throw new SyncError(401, 'unauthorized');
      const res2 = await pool.query(
        `SELECT s.id AS session_id, s.account_id, s.device_id,
                s.access_expires_at, s.last_used_at,
                a.email, a.email_verified_at, a.storage_bytes, a.created_at
         FROM sync_sessions s
         JOIN sync_accounts a ON a.id = s.account_id
         JOIN sync_devices d ON d.id = s.device_id
         WHERE s.access_token_hash = $1 AND d.revoked_at IS NULL`,
        [sha256Hex(match[1])]);
      const row = res2.rows[0];
      if (!row || toMs(row.access_expires_at) <= now()) {
        throw new SyncError(401, 'unauthorized');
      }
      req.syncAuth = {
        sessionId: row.session_id,
        accountId: row.account_id,
        deviceId: row.device_id,
        email: row.email,
        emailVerified: Boolean(row.email_verified_at),
        storageBytes: Number(row.storage_bytes),
        accountCreatedAt: row.created_at,
      };
      if (now() - toMs(row.last_used_at) > 5 * 60 * 1000) {
        pool.query('UPDATE sync_sessions SET last_used_at = $1 WHERE id = $2',
          [nowIso(now()), row.session_id]).catch(() => { });
        pool.query('UPDATE sync_devices SET last_seen_at = $1 WHERE id = $2',
          [nowIso(now()), row.device_id]).catch(() => { });
      }
      return next();
    } catch (e) { return next(e); }
  }
  function requireVerifiedIfConfigured(req, res, next) {
    if (requireVerified() && !req.syncAuth.emailVerified) {
      return res.status(403).json({ error: 'email_not_verified' });
    }
    return next();
  }

  const wrap = (fn) => async (req, res, next) => {
    try { await fn(req, res); } catch (e) { next(e); }
  };

  // ---- route handlers ----------------------------------------------
  async function handleRegister(req, res) {
    if (!registrationOpen()) throw new SyncError(403, 'registration_closed');
    const body = isPlainObject(req.body) ? req.body : {};
    const email = normalizeEmail(body.email);
    const password = validatePassword(body.password);
    if (!email) throw bad('invalid_email');
    if (!password) throw bad('invalid_password');
    const device = parseDevice(body.device);
    let keys = [];
    if (body.wrapped_keys !== undefined) {
      if (!Array.isArray(body.wrapped_keys) || body.wrapped_keys.length > 3) {
        throw bad('invalid_wrapped_key');
      }
      keys = body.wrapped_keys.map(parseWrappedKey);
      if (new Set(keys.map((k) => k.method)).size !== keys.length) {
        throw bad('invalid_wrapped_key');
      }
    }
    const cap = maxAccounts();
    if (cap > 0) {
      const count = await pool.query('SELECT COUNT(*) AS c FROM sync_accounts');
      if (Number(count.rows[0].c) >= cap) {
        throw new SyncError(403, 'registration_closed');
      }
    }
    const passwordHash = await hashPassword(password, scryptParams);
    const accountId = crypto.randomUUID();
    const deviceId = crypto.randomUUID();
    let tokens;
    try {
      tokens = await withTx(async (client) => {
        await client.query(
          'INSERT INTO sync_accounts (id, email, password_hash) VALUES ($1, $2, $3)',
          [accountId, email, passwordHash]);
        await client.query(
          `INSERT INTO sync_devices (id, account_id, name, platform)
           VALUES ($1, $2, $3, $4)`,
          [deviceId, accountId, device.name, device.platform]);
        for (const k of keys) {
          await client.query(
            `INSERT INTO sync_wrapped_keys (account_id, method, wrapped_key, kdf_params)
             VALUES ($1, $2, $3, $4)`,
            [accountId, k.method, k.wrappedKey, JSON.stringify(k.kdfParams)]);
        }
        const issued = await issueSession(client, accountId, deviceId);
        await audit(client, accountId, 'register');
        return issued;
      });
    } catch (e) {
      if (e && e.code === '23505') throw new SyncError(409, 'email_already_registered');
      throw e;
    }
    // Verification mail is best-effort; registration stands.
    issueEmailToken(accountId, email, 'verify_email', 24 * 3600 * 1000)
      .catch(() => console.error('[sync] verify token issue failed'));
    res.status(201).json({
      account_id: accountId,
      device_id: deviceId,
      email,
      email_verified: false,
      ...tokens,
      wrapped_keys: await wrappedKeysJson(pool, accountId),
      quotas: quotasJson(),
    });
  }

  async function handleLogin(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const email = normalizeEmail(body.email);
    const password = typeof body.password === 'string' && body.password.length <= 256
      ? body.password : null;
    if (!email || !password) throw new SyncError(401, 'invalid_credentials');
    const device = parseDevice(body.device);
    let wantedDeviceId = null;
    if (body.device_id !== undefined && body.device_id !== null) {
      if (typeof body.device_id !== 'string' || !UUID_RE.test(body.device_id)) {
        throw bad('invalid_device_id');
      }
      wantedDeviceId = body.device_id.toLowerCase();
    }
    const found = await pool.query(
      `SELECT id, password_hash, email_verified_at, failed_logins, locked_until
       FROM sync_accounts WHERE email = $1`, [email]);
    const account = found.rows[0];
    if (!account) {
      await verifyPassword(password, await dummyHash(scryptParams)); // timing equalizer
      throw new SyncError(401, 'invalid_credentials');
    }
    if (account.locked_until && toMs(account.locked_until) > now()) {
      const retry = Math.ceil((toMs(account.locked_until) - now()) / 1000);
      throw new SyncError(429, 'account_locked', { retry_after_seconds: retry });
    }
    const ok = await verifyPassword(password, account.password_hash);
    if (!ok) {
      const fails = Number(account.failed_logins) + 1;
      // Progressive lockout after 5 failures: 1, 2, 4, ... min,
      // capped at 30. IP rate limiting is the primary bound;
      // this only slows distributed guessing against one account.
      const lockMs = fails >= 5
        ? Math.min(2 ** (fails - 5), 30) * 60 * 1000 : 0;
      await pool.query(
        'UPDATE sync_accounts SET failed_logins = $1, locked_until = $2 WHERE id = $3',
        [fails, lockMs ? nowIso(now() + lockMs) : null, account.id]);
      await audit(pool, account.id, 'login_failed');
      throw new SyncError(401, 'invalid_credentials');
    }
    const result = await withTx(async (client) => {
      // Lock the account row so device-count checks serialize.
      await client.query('SELECT id FROM sync_accounts WHERE id = $1 FOR UPDATE',
        [account.id]);
      let deviceId = wantedDeviceId;
      if (deviceId) {
        const dev = await client.query(
          'SELECT id, revoked_at FROM sync_devices WHERE id = $1 AND account_id = $2',
          [deviceId, account.id]);
        if (!dev.rows[0]) deviceId = null; // unknown here: mint a new device below
        else if (dev.rows[0].revoked_at) throw new SyncError(403, 'device_revoked');
      }
      if (!deviceId) {
        const count = await client.query(
          `SELECT COUNT(*) AS c FROM sync_devices
           WHERE account_id = $1 AND revoked_at IS NULL`, [account.id]);
        if (Number(count.rows[0].c) >= SYNC_LIMITS.maxDevices) {
          throw new SyncError(403, 'device_limit',
            { max_devices: SYNC_LIMITS.maxDevices });
        }
        deviceId = crypto.randomUUID();
        await client.query(
          `INSERT INTO sync_devices (id, account_id, name, platform)
           VALUES ($1, $2, $3, $4)`,
          [deviceId, account.id, device.name, device.platform]);
      } else if (device.name || device.platform) {
        await client.query(
          `UPDATE sync_devices SET name = $1, platform = $2, last_seen_at = $3
           WHERE id = $4`,
          [device.name, device.platform, nowIso(now()), deviceId]);
      }
      const updates = ['failed_logins = 0', 'locked_until = NULL'];
      const params = [];
      if (passwordNeedsRehash(account.password_hash, scryptParams)) {
        params.push(await hashPassword(password, scryptParams));
        updates.push(`password_hash = $${params.length}`);
      }
      params.push(account.id);
      await client.query(
        `UPDATE sync_accounts SET ${updates.join(', ')} WHERE id = $${params.length}`,
        params);
      const tokens = await issueSession(client, account.id, deviceId);
      await audit(client, account.id, 'login');
      return { deviceId, tokens };
    });
    res.json({
      account_id: account.id,
      device_id: result.deviceId,
      email,
      email_verified: Boolean(account.email_verified_at),
      ...result.tokens,
      wrapped_keys: await wrappedKeysJson(pool, account.id),
      quotas: quotasJson(),
    });
  }


  async function handlePairingStart(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const publicKey = parsePairingPublicKey(body.public_key);
    if (!publicKey) throw bad('invalid_pairing_key');
    const device = parseDevice(body.device);
    await pool.query('DELETE FROM sync_pairing_sessions WHERE expires_at <= $1', [nowIso(now())]);
    const pairingId = crypto.randomUUID();
    const secret = crypto.randomBytes(32).toString('base64url');
    const expiresAt = now() + SYNC_LIMITS.pairingTtlMs;
    await pool.query(
      `INSERT INTO sync_pairing_sessions
       (id, secret_hash, public_key, device_name, device_platform, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [pairingId, sha256Hex(secret), publicKey, device.name, device.platform, nowIso(expiresAt)]);
    res.status(201).json({
      pairing_id: pairingId,
      pairing_secret: secret,
      expires_at: nowIso(expiresAt),
      qr_payload: `oxyzen-pair:v1:${pairingId}:${secret}`,
    });
  }

  async function pairingRow(body, forUpdateClient = null) {
    const id = typeof body.pairing_id === 'string' ? body.pairing_id.toLowerCase() : '';
    const secret = typeof body.pairing_secret === 'string' ? body.pairing_secret : '';
    if (!UUID_RE.test(id) || secret.length < 32 || secret.length > 128) {
      throw new SyncError(404, 'pairing_not_found');
    }
    const q = forUpdateClient || pool;
    const found = await q.query(
      `SELECT * FROM sync_pairing_sessions WHERE id = $1${forUpdateClient ? ' FOR UPDATE' : ''}`, [id]);
    const row = found.rows[0];
    if (!row || !crypto.timingSafeEqual(
      Buffer.from(row.secret_hash), Buffer.from(sha256Hex(secret)))) {
      throw new SyncError(404, 'pairing_not_found');
    }
    if (toMs(row.expires_at) <= now()) throw new SyncError(410, 'pairing_expired');
    return row;
  }

  async function handlePairingChallenge(req, res) {
    const row = await pairingRow(isPlainObject(req.body) ? req.body : {});
    if (row.status !== 'pending') throw new SyncError(409, 'pairing_already_used');
    res.json({ public_key: row.public_key, device_name: row.device_name,
      expires_at: nowIso(toMs(row.expires_at)) });
  }

  async function handlePairingApprove(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const encryptedMasterKey = parsePairingBlob(body.encrypted_master_key);
    if (!encryptedMasterKey) throw bad('invalid_pairing_blob');
    const out = await withTx(async (client) => {
      const row = await pairingRow(body, client);
      if (row.status !== 'pending') throw new SyncError(409, 'pairing_already_used');
      await client.query('SELECT id FROM sync_accounts WHERE id = $1 FOR UPDATE',
        [req.syncAuth.accountId]);
      const count = await client.query(
        `SELECT COUNT(*) AS c FROM sync_devices
         WHERE account_id = $1 AND revoked_at IS NULL`, [req.syncAuth.accountId]);
      if (Number(count.rows[0].c) >= SYNC_LIMITS.maxDevices) {
        throw new SyncError(403, 'device_limit', { max_devices: SYNC_LIMITS.maxDevices });
      }
      const deviceId = crypto.randomUUID();
      await client.query(
        `INSERT INTO sync_devices (id, account_id, name, platform) VALUES ($1,$2,$3,$4)`,
        [deviceId, req.syncAuth.accountId, row.device_name, row.device_platform]);
      const tokens = await issueSession(client, req.syncAuth.accountId, deviceId);
      const sessionBundle = JSON.stringify({
        account_id: req.syncAuth.accountId,
        device_id: deviceId,
        email: req.syncAuth.email,
        ...tokens,
      });
      const encryptedSession = pairingEncrypt(row.public_key, row.id,
        Buffer.from(sessionBundle, 'utf8'));
      await client.query(
        `UPDATE sync_pairing_sessions
         SET status='approved', account_id=$1, approver_device_id=$2,
             encrypted_master_key=$3, encrypted_session=$4
         WHERE id=$5`,
        [req.syncAuth.accountId, req.syncAuth.deviceId,
         encryptedMasterKey, encryptedSession, row.id]);
      await audit(client, req.syncAuth.accountId, 'pairing_approved');
      return { device_id: deviceId, device_name: row.device_name };
    });
    res.json({ ok: true, ...out });
  }

  async function handlePairingPoll(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const out = await withTx(async (client) => {
      const row = await pairingRow(body, client);
      if (row.status === 'pending') return { status: 'pending', expires_at: nowIso(toMs(row.expires_at)) };
      if (row.status !== 'approved') throw new SyncError(409, 'pairing_already_used');
      await client.query(
        `UPDATE sync_pairing_sessions
         SET status='claimed', encrypted_master_key=NULL, encrypted_session=NULL
         WHERE id=$1`, [row.id]);
      return {
        status: 'approved',
        encrypted_master_key: row.encrypted_master_key,
        encrypted_session: row.encrypted_session,
      };
    });
    res.status(out.status === 'pending' ? 202 : 200).json(out);
  }

  async function handleRefresh(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    if (typeof body.refresh_token !== 'string' || body.refresh_token.length > 200) {
      throw new SyncError(401, 'unauthorized');
    }
    const presented = sha256Hex(body.refresh_token);
    const result = await withTx(async (client) => {
      // Lock the session row first (serializes concurrent
      // rotations of the same token), then check the device.
      const locked = await client.query(
        `SELECT id FROM sync_sessions
         WHERE refresh_token_hash = $1 OR prev_refresh_token_hash = $1
         FOR UPDATE`, [presented]);
      if (!locked.rows[0]) {
        // Not current/previous: check the rotation history. An
        // old token resurfacing after the grace window means
        // it was copied; revoke the whole session.
        const old = await client.query(
          `SELECT session_id, rotated_at FROM sync_refresh_history
           WHERE token_hash = $1`, [presented]);
        if (old.rows[0]
            && now() - toMs(old.rows[0].rotated_at) > REFRESH_GRACE_MS) {
          const owner = await client.query(
            'SELECT account_id FROM sync_sessions WHERE id = $1',
            [old.rows[0].session_id]);
          await client.query('DELETE FROM sync_sessions WHERE id = $1',
            [old.rows[0].session_id]);
          if (owner.rows[0]) {
            await audit(client, owner.rows[0].account_id, 'refresh_reuse_revoked');
          }
          throw new SyncError(401, 'refresh_token_reuse');
        }
        throw new SyncError(401, 'unauthorized');
      }
      const found = await client.query(
        `SELECT s.id, s.account_id, s.device_id, s.refresh_token_hash,
                s.refresh_expires_at, s.prev_refresh_token_hash,
                s.prev_refresh_rotated_at
         FROM sync_sessions s
         JOIN sync_devices d ON d.id = s.device_id
         WHERE s.id = $1 AND d.revoked_at IS NULL`,
        [locked.rows[0].id]);
      const session = found.rows[0];
      if (!session) throw new SyncError(401, 'unauthorized');
      if (toMs(session.refresh_expires_at) <= now()) {
        await client.query('DELETE FROM sync_sessions WHERE id = $1', [session.id]);
        throw new SyncError(401, 'unauthorized');
      }
      const isCurrent = session.refresh_token_hash === presented;
      if (!isCurrent) {
        const rotatedAt = toMs(session.prev_refresh_rotated_at);
        if (!rotatedAt || now() - rotatedAt > REFRESH_GRACE_MS) {
          // A rotated-out token resurfaced: treat as theft and
          // kill the session; the device must log in again.
          await client.query('DELETE FROM sync_sessions WHERE id = $1', [session.id]);
          await audit(client, session.account_id, 'refresh_reuse_revoked');
          throw new SyncError(401, 'refresh_token_reuse');
        }
        // Within grace: the client never saw the rotation reply
        // (network retry). Rotate again and hand out fresh pair.
      }
      const accessToken = newToken('oat');
      const refreshToken = newToken('ort');
      const t = now();
      await client.query(
        `INSERT INTO sync_refresh_history (session_id, token_hash, rotated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (token_hash) DO NOTHING`,
        [session.id, session.refresh_token_hash, nowIso(t)]);
      await client.query(
        `UPDATE sync_sessions SET access_token_hash = $1, access_expires_at = $2,
           prev_refresh_token_hash = refresh_token_hash,
           prev_refresh_rotated_at = $3,
           refresh_token_hash = $4, refresh_expires_at = $5, last_used_at = $3
         WHERE id = $6`,
        [sha256Hex(accessToken), nowIso(t + SYNC_LIMITS.accessTokenTtlMs),
          nowIso(t), sha256Hex(refreshToken),
          nowIso(t + SYNC_LIMITS.refreshTokenTtlMs), session.id]);
      return {
        account_id: session.account_id,
        device_id: session.device_id,
        access_token: accessToken,
        refresh_token: refreshToken,
        access_expires_at: nowIso(t + SYNC_LIMITS.accessTokenTtlMs),
        refresh_expires_at: nowIso(t + SYNC_LIMITS.refreshTokenTtlMs),
      };
    });
    res.json(result);
  }

  async function handleLogout(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    if (typeof body.refresh_token === 'string' && body.refresh_token.length <= 200) {
      await pool.query(
        'DELETE FROM sync_sessions WHERE refresh_token_hash = $1 OR prev_refresh_token_hash = $1',
        [sha256Hex(body.refresh_token)]);
    } else if (req.syncAuth) {
      await pool.query('DELETE FROM sync_sessions WHERE id = $1', [req.syncAuth.sessionId]);
    } else {
      throw new SyncError(401, 'unauthorized');
    }
    res.status(204).end();
  }

  async function handleAccount(req, res) {
    const { accountId } = req.syncAuth;
    const devices = await pool.query(
      `SELECT COUNT(*) AS c FROM sync_devices
       WHERE account_id = $1 AND revoked_at IS NULL`, [accountId]);
    const counts = await pool.query(
      `SELECT collection, COUNT(*) AS c FROM sync_records
       WHERE account_id = $1 AND deleted = false GROUP BY collection`,
      [accountId]);
    const collections = Object.fromEntries(SYNC_COLLECTIONS.map((c) => [c, 0]));
    for (const row of counts.rows) collections[row.collection] = Number(row.c);
    res.json({
      account_id: accountId,
      email: req.syncAuth.email,
      email_verified: req.syncAuth.emailVerified,
      created_at: nowIso(toMs(req.syncAuth.accountCreatedAt)),
      device_id: req.syncAuth.deviceId,
      device_count: Number(devices.rows[0].c),
      storage_bytes: req.syncAuth.storageBytes,
      collections,
      quotas: quotasJson(),
    });
  }

  async function handleListDevices(req, res) {
    const found = await pool.query(
      `SELECT id, name, platform, created_at, last_seen_at, revoked_at
       FROM sync_devices WHERE account_id = $1 ORDER BY created_at`,
      [req.syncAuth.accountId]);
    res.json({
      devices: found.rows.map((r) => ({
        device_id: r.id,
        name: r.name,
        platform: r.platform,
        created_at: nowIso(toMs(r.created_at)),
        last_seen_at: nowIso(toMs(r.last_seen_at)),
        revoked: Boolean(r.revoked_at),
        current: r.id === req.syncAuth.deviceId,
      })),
    });
  }

  async function handleRevokeDevice(req, res) {
    const id = String(req.params.id || '').toLowerCase();
    if (!UUID_RE.test(id)) throw bad('invalid_device_id');
    const done = await withTx(async (client) => {
      const upd = await client.query(
        `UPDATE sync_devices SET revoked_at = $1
         WHERE id = $2 AND account_id = $3 AND revoked_at IS NULL`,
        [nowIso(now()), id, req.syncAuth.accountId]);
      if (!upd.rowCount) return false;
      await client.query('DELETE FROM sync_sessions WHERE device_id = $1', [id]);
      await audit(client, req.syncAuth.accountId, 'device_revoked');
      return true;
    });
    if (!done) throw new SyncError(404, 'device_not_found');
    res.json({ ok: true, device_id: id, revoked: true });
  }

  async function handleGetKeys(req, res) {
    res.json({ wrapped_keys: await wrappedKeysJson(pool, req.syncAuth.accountId) });
  }

  // Shared by PUT /keys and password change. Caller holds a tx
  // and has locked the account row.
  async function upsertWrappedKeys(client, accountId, keys) {
    const conflicts = [];
    for (const k of keys) {
      const found = await client.query(
        `SELECT version FROM sync_wrapped_keys
         WHERE account_id = $1 AND method = $2 FOR UPDATE`,
        [accountId, k.method]);
      const current = found.rows[0] ? Number(found.rows[0].version) : 0;
      if (current !== k.baseVersion) {
        conflicts.push({ method: k.method, current_version: current });
      }
    }
    if (conflicts.length) {
      throw new SyncError(409, 'version_conflict', { conflicts });
    }
    const out = [];
    for (const k of keys) {
      const version = k.baseVersion + 1;
      await client.query(
        `INSERT INTO sync_wrapped_keys
           (account_id, method, wrapped_key, kdf_params, version, stale, updated_at)
         VALUES ($1, $2, $3, $4, $5, false, $6)
         ON CONFLICT (account_id, method) DO UPDATE SET
           wrapped_key = EXCLUDED.wrapped_key,
           kdf_params = EXCLUDED.kdf_params,
           version = EXCLUDED.version,
           stale = false,
           updated_at = EXCLUDED.updated_at`,
        [accountId, k.method, k.wrappedKey, JSON.stringify(k.kdfParams),
          version, nowIso(now())]);
      out.push({ method: k.method, version });
    }
    return out;
  }

  async function handlePutKeys(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    if (!Array.isArray(body.keys) || body.keys.length < 1 || body.keys.length > 3) {
      throw bad('invalid_wrapped_key');
    }
    const keys = body.keys.map(parseWrappedKey);
    if (new Set(keys.map((k) => k.method)).size !== keys.length) {
      throw bad('invalid_wrapped_key');
    }
    const updated = await withTx(async (client) => {
      await client.query('SELECT id FROM sync_accounts WHERE id = $1 FOR UPDATE',
        [req.syncAuth.accountId]);
      return upsertWrappedKeys(client, req.syncAuth.accountId, keys);
    });
    res.json({ ok: true, keys: updated });
  }

  async function handleDeleteRecoveryKey(req, res) {
    const deleted = await withTx(async (client) => {
      await client.query('SELECT id FROM sync_accounts WHERE id = $1 FOR UPDATE',
        [req.syncAuth.accountId]);
      const result = await client.query(
        `DELETE FROM sync_wrapped_keys
         WHERE account_id = $1 AND method = 'recovery'`,
        [req.syncAuth.accountId]);
      await audit(client, req.syncAuth.accountId, 'recovery_key_revoked');
      return result.rowCount > 0;
    });
    res.json({ ok: true, method: 'recovery', revoked: deleted });
  }

  function parseCollection(req) {
    const collection = String(req.params.collection || '');
    if (!SYNC_COLLECTIONS.includes(collection)) {
      throw new SyncError(404, 'unknown_collection',
        { collections: SYNC_COLLECTIONS });
    }
    return collection;
  }
  const recordJson = (r) => ({
    record_id: r.record_id,
    version: Number(r.version),
    ciphertext: r.deleted ? null : r.ciphertext,
    nonce: r.deleted ? null : r.nonce,
    deleted: Boolean(r.deleted),
    device_id: r.device_id || null,
    seq: Number(r.seq),
    updated_at: nowIso(toMs(r.updated_at)),
  });

  async function handleGetCollection(req, res) {
    const collection = parseCollection(req);
    const sinceRaw = req.query?.since;
    let since = 0;
    if (sinceRaw !== undefined) {
      if (!/^\d{1,19}$/.test(String(sinceRaw))) throw bad('invalid_cursor');
      since = Number(sinceRaw);
      if (!Number.isSafeInteger(since)) throw bad('invalid_cursor');
    }
    let limit = SYNC_LIMITS.pageMaxRecords;
    if (req.query?.limit !== undefined) {
      const n = Number(req.query.limit);
      if (!Number.isSafeInteger(n) || n < 1) throw bad('invalid_limit');
      limit = Math.min(n, SYNC_LIMITS.pageMaxRecords);
    }
    const found = await pool.query(
      `SELECT record_id, version, ciphertext, nonce, deleted, device_id, seq, updated_at
       FROM sync_records
       WHERE account_id = $1 AND collection = $2 AND seq > $3
       ORDER BY seq ASC LIMIT $4`,
      [req.syncAuth.accountId, collection, since, limit + 1]);
    const rows = found.rows.slice(0, limit);
    res.json({
      collection,
      records: rows.map(recordJson),
      next_cursor: rows.length ? Number(rows[rows.length - 1].seq) : since,
      has_more: found.rows.length > limit,
    });
  }

  async function handleBatch(req, res) {
    const collection = parseCollection(req);
    const body = isPlainObject(req.body) ? req.body : {};
    if (!Array.isArray(body.records) || body.records.length < 1) {
      throw bad('invalid_batch');
    }
    if (body.records.length > SYNC_LIMITS.batchMaxRecords) {
      throw new SyncError(413, 'batch_too_large',
        { batch_max_records: SYNC_LIMITS.batchMaxRecords });
    }
    const records = body.records.map(parseRecord);
    if (new Set(records.map((r) => r.recordId)).size !== records.length) {
      throw bad('duplicate_record_id');
    }
    const batchBytes = records.reduce((sum, r) => sum + r.sizeBytes, 0);
    if (batchBytes > SYNC_LIMITS.batchMaxCiphertextBytes) {
      throw new SyncError(413, 'batch_too_large',
        { batch_max_ciphertext_bytes: SYNC_LIMITS.batchMaxCiphertextBytes });
    }
    const result = await withTx(async (client) => {
      const accountId = req.syncAuth.accountId;
      // Serialize all writes for this account: quota accounting
      // and base_version checks are then race-free.
      const acct = await client.query(
        'SELECT storage_bytes FROM sync_accounts WHERE id = $1 FOR UPDATE',
        [accountId]);
      if (!acct.rows[0]) throw new SyncError(401, 'unauthorized');
      const ids = records.map((r) => r.recordId);
      const placeholders = ids.map((_, i) => `$${i + 3}`).join(', ');
      const existing = await client.query(
        `SELECT record_id, version, size_bytes, deleted, updated_at
         FROM sync_records
         WHERE account_id = $1 AND collection = $2
           AND record_id IN (${placeholders})`,
        [accountId, collection, ...ids]);
      const byId = new Map(existing.rows.map((r) => [r.record_id, r]));
      const conflicts = [];
      let deltaBytes = 0;
      let newRecords = 0;
      for (const r of records) {
        const cur = byId.get(r.recordId);
        const currentVersion = cur ? Number(cur.version) : 0;
        if (currentVersion !== r.baseVersion) {
          conflicts.push({
            record_id: r.recordId,
            current_version: currentVersion,
            deleted: cur ? Boolean(cur.deleted) : false,
            updated_at: cur ? nowIso(toMs(cur.updated_at)) : null,
          });
          continue;
        }
        if (!cur) newRecords += 1;
        deltaBytes += r.sizeBytes - (cur ? Number(cur.size_bytes) : 0);
      }
      if (conflicts.length) {
        throw new SyncError(409, 'version_conflict', { conflicts });
      }
      const storageBytes = Number(acct.rows[0].storage_bytes) + deltaBytes;
      if (storageBytes > SYNC_LIMITS.quotaBytes) {
        throw new SyncError(413, 'quota_exceeded', {
          quota_bytes: SYNC_LIMITS.quotaBytes,
          storage_bytes: Number(acct.rows[0].storage_bytes),
        });
      }
      if (newRecords > 0) {
        const count = await client.query(
          'SELECT COUNT(*) AS c FROM sync_records WHERE account_id = $1',
          [accountId]);
        if (Number(count.rows[0].c) + newRecords > SYNC_LIMITS.maxRecordsPerAccount) {
          throw new SyncError(413, 'quota_exceeded',
            { max_records: SYNC_LIMITS.maxRecordsPerAccount });
        }
      }
      const results = [];
      let cursor = 0;
      for (const r of records) {
        const version = r.baseVersion + 1;
        const seqRes = await client.query(
          "SELECT nextval('sync_records_seq') AS seq");
        const seq = Number(seqRes.rows[0].seq);
        cursor = seq;
        await client.query(
          `INSERT INTO sync_records (account_id, collection, record_id, version,
             ciphertext, nonce, deleted, size_bytes, device_id, seq, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (account_id, collection, record_id) DO UPDATE SET
             version = EXCLUDED.version,
             ciphertext = EXCLUDED.ciphertext,
             nonce = EXCLUDED.nonce,
             deleted = EXCLUDED.deleted,
             size_bytes = EXCLUDED.size_bytes,
             device_id = EXCLUDED.device_id,
             seq = EXCLUDED.seq,
             updated_at = EXCLUDED.updated_at`,
          [accountId, collection, r.recordId, version, r.ciphertext, r.nonce,
            r.deleted, r.sizeBytes, req.syncAuth.deviceId, seq, nowIso(now())]);
        results.push({ record_id: r.recordId, version, seq });
      }
      await client.query(
        'UPDATE sync_accounts SET storage_bytes = $1 WHERE id = $2',
        [Math.max(0, storageBytes), accountId]);
      return { results, cursor, storageBytes: Math.max(0, storageBytes) };
    });
    res.json({
      ok: true,
      collection,
      results: result.results,
      cursor: result.cursor,
      storage_bytes: result.storageBytes,
      quota_bytes: SYNC_LIMITS.quotaBytes,
    });
  }

  async function handleExport(req, res) {
    const accountId = req.syncAuth.accountId;
    const collections = {};
    for (const collection of SYNC_COLLECTIONS) {
      const found = await pool.query(
        `SELECT record_id, version, ciphertext, nonce, deleted, device_id, seq, updated_at
         FROM sync_records WHERE account_id = $1 AND collection = $2 ORDER BY seq ASC`,
        [accountId, collection]);
      collections[collection] = found.rows.map(recordJson);
    }
    const devices = await pool.query(
      `SELECT id, name, platform, created_at, last_seen_at, revoked_at
       FROM sync_devices WHERE account_id = $1 ORDER BY created_at`, [accountId]);
    res.set('Content-Disposition', 'attachment; filename="oxyzen-sync-export.json"');
    res.json({
      format: 'oxyzen-sync-export',
      version: 1,
      exported_at: nowIso(now()),
      account: {
        account_id: accountId,
        email: req.syncAuth.email,
        email_verified: req.syncAuth.emailVerified,
        created_at: nowIso(toMs(req.syncAuth.accountCreatedAt)),
        storage_bytes: req.syncAuth.storageBytes,
      },
      wrapped_keys: await wrappedKeysJson(pool, accountId),
      devices: devices.rows.map((r) => ({
        device_id: r.id, name: r.name, platform: r.platform,
        created_at: nowIso(toMs(r.created_at)),
        last_seen_at: nowIso(toMs(r.last_seen_at)),
        revoked: Boolean(r.revoked_at),
      })),
      collections,
    });
  }

  async function handleDeleteAccount(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    if (body.confirm !== 'DELETE' || typeof body.password !== 'string') {
      throw bad('confirmation_required');
    }
    const found = await pool.query(
      'SELECT password_hash FROM sync_accounts WHERE id = $1',
      [req.syncAuth.accountId]);
    if (!found.rows[0]
        || !(await verifyPassword(body.password, found.rows[0].password_hash))) {
      throw new SyncError(401, 'invalid_credentials');
    }
    await withTx(async (client) => {
      // Audit rows go too: deletion means deletion. Everything
      // else cascades from the account row.
      await client.query('DELETE FROM sync_audit WHERE account_id = $1',
        [req.syncAuth.accountId]);
      await client.query('DELETE FROM sync_accounts WHERE id = $1',
        [req.syncAuth.accountId]);
    });
    res.status(204).end();
  }

  async function handleChangePassword(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const newPassword = validatePassword(body.new_password);
    if (typeof body.current_password !== 'string' || !newPassword) {
      throw bad('invalid_password');
    }
    let keys = [];
    if (body.wrapped_keys !== undefined) {
      if (!Array.isArray(body.wrapped_keys) || body.wrapped_keys.length > 3) {
        throw bad('invalid_wrapped_key');
      }
      keys = body.wrapped_keys.map(parseWrappedKey);
    }
    const found = await pool.query(
      'SELECT password_hash FROM sync_accounts WHERE id = $1',
      [req.syncAuth.accountId]);
    if (!found.rows[0]
        || !(await verifyPassword(body.current_password, found.rows[0].password_hash))) {
      throw new SyncError(401, 'invalid_credentials');
    }
    const newHash = await hashPassword(newPassword, scryptParams);
    await withTx(async (client) => {
      await client.query('SELECT id FROM sync_accounts WHERE id = $1 FOR UPDATE',
        [req.syncAuth.accountId]);
      await client.query(
        `UPDATE sync_accounts SET password_hash = $1, failed_logins = 0,
           locked_until = NULL WHERE id = $2`,
        [newHash, req.syncAuth.accountId]);
      if (keys.length) await upsertWrappedKeys(client, req.syncAuth.accountId, keys);
      // Other sessions die; the current one survives.
      await client.query(
        'DELETE FROM sync_sessions WHERE account_id = $1 AND id <> $2',
        [req.syncAuth.accountId, req.syncAuth.sessionId]);
      await audit(client, req.syncAuth.accountId, 'password_changed');
    });
    res.json({ ok: true });
  }

  async function handleResetRequest(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const email = normalizeEmail(body.email);
    // Always 202: no account-existence oracle.
    if (email) {
      const found = await pool.query(
        'SELECT id FROM sync_accounts WHERE email = $1', [email]);
      if (found.rows[0]) {
        issueEmailToken(found.rows[0].id, email, 'password_reset', 3600 * 1000)
          .catch(() => console.error('[sync] reset token issue failed'));
      }
    }
    res.status(202).json({ ok: true });
  }

  async function consumeEmailToken(email, token, kind) {
    if (!email || typeof token !== 'string' || token.length > 200) return null;
    const found = await pool.query(
      `SELECT t.id, t.account_id, t.expires_at, t.used_at
       FROM sync_email_tokens t
       JOIN sync_accounts a ON a.id = t.account_id
       WHERE t.token_hash = $1 AND t.kind = $2 AND a.email = $3`,
      [sha256Hex(token), kind, email]);
    const row = found.rows[0];
    if (!row || row.used_at || toMs(row.expires_at) <= now()) return null;
    const upd = await pool.query(
      'UPDATE sync_email_tokens SET used_at = $1 WHERE id = $2 AND used_at IS NULL',
      [nowIso(now()), row.id]);
    if (!upd.rowCount) return null;
    return row.account_id;
  }

  async function handleReset(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const email = normalizeEmail(body.email);
    const newPassword = validatePassword(body.new_password);
    if (!email || !newPassword) throw bad('invalid_request');
    const accountId = await consumeEmailToken(email, body.token, 'password_reset');
    if (!accountId) throw new SyncError(400, 'invalid_token');
    const newHash = await hashPassword(newPassword, scryptParams);
    await withTx(async (client) => {
      await client.query(
        `UPDATE sync_accounts SET password_hash = $1, failed_logins = 0,
           locked_until = NULL WHERE id = $2`, [newHash, accountId]);
      // The password-wrapped master key no longer matches the
      // login password. Mark it stale: the app must re-wrap the
      // master key (unlocked via recovery key) after next login.
      // Reset alone never recovers encrypted data.
      await client.query(
        `UPDATE sync_wrapped_keys SET stale = true
         WHERE account_id = $1 AND method = 'password'`, [accountId]);
      await client.query('DELETE FROM sync_sessions WHERE account_id = $1',
        [accountId]);
      await audit(client, accountId, 'password_reset');
    });
    res.json({ ok: true });
  }

  async function handleVerifyEmail(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const email = normalizeEmail(body.email);
    const accountId = email
      ? await consumeEmailToken(email, body.token, 'verify_email') : null;
    if (!accountId) throw new SyncError(400, 'invalid_token');
    await pool.query(
      `UPDATE sync_accounts SET email_verified_at = COALESCE(email_verified_at, $1)
       WHERE id = $2`, [nowIso(now()), accountId]);
    await audit(pool, accountId, 'email_verified');
    res.json({ ok: true, email_verified: true });
  }

  async function handleResendVerification(req, res) {
    // Authenticated resend for the caller's own account.
    if (!req.syncAuth.emailVerified) {
      issueEmailToken(req.syncAuth.accountId, req.syncAuth.email,
        'verify_email', 24 * 3600 * 1000)
        .catch(() => console.error('[sync] verify token issue failed'));
    }
    res.status(202).json({ ok: true });
  }

  // ---- wiring --------------------------------------------------------
  function registerRoutes(app) {
    const ipLimiter = (max, windowMs) => rateLimit({ windowMs, max, keyFn: ipKey });
    const acctLimiter = (max, windowMs) => rateLimit({ windowMs, max, keyFn: accountKey });
    const authIp = ipLimiter(20, 15 * 60 * 1000);
    const registerIp = ipLimiter(10, 3600 * 1000);
    const refreshIp = ipLimiter(120, 3600 * 1000);
    const mailIp = ipLimiter(5, 3600 * 1000);
    const readAcct = acctLimiter(120, 60 * 1000);
    const writeAcct = acctLimiter(60, 60 * 1000);
    const sensitiveAcct = acctLimiter(5, 3600 * 1000);

    app.use('/api/sync', (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      next();
    });
    app.get('/api/sync/status', requireEnabled, (req, res) => {
      res.json({
        enabled: true,
        version: 1,
        collections: SYNC_COLLECTIONS,
        key_methods: SYNC_KEY_METHODS,
        pairing: 'qr-v1',
        device_passkey: true,
        registration_open: registrationOpen(),
        email_verification_required: requireVerified(),
        quotas: quotasJson(),
      });
    });
    app.post('/api/sync/register', requireEnabled, registerIp, wrap(handleRegister));
    app.post('/api/sync/login', requireEnabled, authIp, wrap(handleLogin));
    app.post('/api/sync/pairing/start', requireEnabled, authIp, wrap(handlePairingStart));
    app.post('/api/sync/pairing/poll', requireEnabled, ipLimiter(120, 60 * 1000), wrap(handlePairingPoll));
    app.post('/api/sync/pairing/challenge', requireEnabled, requireAuth, sensitiveAcct, wrap(handlePairingChallenge));
    app.post('/api/sync/pairing/approve', requireEnabled, requireAuth, sensitiveAcct, wrap(handlePairingApprove));
    app.post('/api/sync/refresh', requireEnabled, refreshIp, wrap(handleRefresh));
    // Logout accepts a refresh token in the body (no access
    // token needed) or a Bearer access token.
    app.post('/api/sync/logout', requireEnabled, refreshIp, wrap(async (req, res) => {
      const body = isPlainObject(req.body) ? req.body : {};
      if (typeof body.refresh_token !== 'string') {
        await new Promise((resolve, reject) => {
          requireAuth(req, res, (e) => (e ? reject(e) : resolve()));
        });
      }
      await handleLogout(req, res);
    }));
    app.post('/api/sync/password/reset-request', requireEnabled, mailIp,
      wrap(handleResetRequest));
    app.post('/api/sync/password/reset', requireEnabled, authIp, wrap(handleReset));
    app.post('/api/sync/verify-email', requireEnabled, authIp, wrap(handleVerifyEmail));
    app.post('/api/sync/verify-email/resend', requireEnabled, requireAuth,
      sensitiveAcct, wrap(handleResendVerification));
    app.get('/api/sync/account', requireEnabled, requireAuth, readAcct,
      wrap(handleAccount));
    app.get('/api/sync/devices', requireEnabled, requireAuth, readAcct,
      wrap(handleListDevices));
    app.post('/api/sync/devices/:id/revoke', requireEnabled, requireAuth,
      writeAcct, wrap(handleRevokeDevice));
    app.get('/api/sync/keys', requireEnabled, requireAuth, readAcct,
      wrap(handleGetKeys));
    app.put('/api/sync/keys', requireEnabled, requireAuth,
      requireVerifiedIfConfigured, writeAcct, wrap(handlePutKeys));
    app.delete('/api/sync/keys/recovery', requireEnabled, requireAuth,
      requireVerifiedIfConfigured, sensitiveAcct,
      wrap(handleDeleteRecoveryKey));
    app.post('/api/sync/password/change', requireEnabled, requireAuth,
      sensitiveAcct, wrap(handleChangePassword));
    app.get('/api/sync/export', requireEnabled, requireAuth,
      requireVerifiedIfConfigured, sensitiveAcct, wrap(handleExport));
    app.delete('/api/sync/account', requireEnabled, requireAuth,
      sensitiveAcct, wrap(handleDeleteAccount));
    app.get('/api/sync/:collection', requireEnabled, requireAuth,
      requireVerifiedIfConfigured, readAcct, wrap(handleGetCollection));
    app.post('/api/sync/:collection/batch', requireEnabled, requireAuth,
      requireVerifiedIfConfigured, writeAcct, wrap(handleBatch));
    // Sync-local error shape; anything unexpected is a generic
    // 500 with no payload in the log line.
    app.use('/api/sync', (err, req, res, next) => {
      if (res.headersSent) return next(err);
      if (err instanceof SyncError) {
        if (err.extra.retry_after_seconds) {
          res.set('Retry-After', String(err.extra.retry_after_seconds));
        }
        return res.status(err.status).json({ error: err.code, ...err.extra });
      }
      console.error('[sync] request failed:', safeError(err));
      return res.status(500).json({ error: 'internal_error' });
    });
  }

  return {
    init, close, registerRoutes,
    get enabled() { return enabled(); },
    _internals: { handleRegister, handleLogin, handleRefresh, handleBatch },
  };
}

// Production singleton, wired from server.js. Routes are always
// registered; until init() succeeds (flag + DATABASE_URL +
// schema) every one of them answers 503 sync_disabled.
const defaultService = createSyncService();
export const initSync = () => defaultService.init();
export const closeSync = () => defaultService.close();
export const registerSyncRoutes = (app) => defaultService.registerRoutes(app);
export const syncEnabled = () => defaultService.enabled;
