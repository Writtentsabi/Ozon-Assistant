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
//  - Login password != encryption key. Auth protocol v2
//    (audit 2027-01-02 C1): the client derives a domain-
//    separated auth_secret locally (PBKDF2-HMAC-SHA256, salt
//    prefixed "oxyzen-auth-v2\0", >=600k iterations) and sends
//    only that; the KEK uses a different salt/domain
//    ("oxyzen-kek-v2"), so this server never sees the password
//    nor anything that can unwrap the master key. The stored
//    credential is scrypt(auth_secret). Legacy v1 accounts
//    (raw password over TLS, scrypt-hashed here) can still log
//    in during migration and upgrade atomically at login
//    (upgrade_auth) or via POST /auth/upgrade; set
//    ZEN_SYNC_REQUIRE_AUTH_V2=true once clients ship v2 to
//    refuse v1 registration and un-upgraded v1 logins.
//  - Sensitive operations (pairing approve, wrapped-key
//    replace/restore, recovery delete, device/session revoke,
//    export, email change, logout-all) need step-up: a fresh
//    password/auth_secret proof (POST /auth/step-up, 5-minute
//    single-use purpose-bound token, or inline credential), or
//    a session whose password authentication is <5 minutes old.
//    A stolen access token alone is not enough (audit High).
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
//                                   verify_email / password_reset /
//                                   email_change, plus token-less
//                                   security notifications
//                                   (password_changed,
//                                   pairing_approved, device_revoked)
//  ZEN_SYNC_MAIL_WEBHOOK_SECRET=... >=16 chars, required with the
//                                   URL; sent as X-Zen-Sync-Mail-Secret
//                                   and HMAC-SHA256 signature header
//                                   X-Zen-Sync-Mail-Signature.
//                                   Plain http:// is refused except
//                                   localhost (or explicit
//                                   ZEN_SYNC_ALLOW_INSECURE_MAIL_WEBHOOK=true)
//  ZEN_SYNC_REGISTRATION_WEBHOOK_URL=https://... (+ _SECRET >=16)
//                                   optional pre-registration check;
//                                   POST {kind:"registration_check",
//                                   email, device_platform}, must
//                                   answer 200 {allow:true}; any
//                                   failure fails registration closed
//  ZEN_SYNC_REQUIRE_AUTH_V2=true    refuse legacy v1 credentials
//  ZEN_SYNC_REQUIRE_PAIRING_V2=true refuse QR pairing without a
//                                   public-key fingerprint in the QR
//  ZEN_SYNC_SESSION_ABSOLUTE_DAYS=90 hard session lifetime cap
//  ZEN_SYNC_ENUMERATION_SECRET=...  keys the fake auth-params salt
//                                   returned for unknown emails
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
  // Hard cap from session creation; refresh rotation can never
  // push past it (audit Low: no absolute lifetime). Override
  // with ZEN_SYNC_SESSION_ABSOLUTE_DAYS (1-365).
  sessionAbsoluteTtlMs: 90 * 24 * 3600 * 1000,
  stepUpTtlMs: 5 * 60 * 1000,
  stepUpFreshMs: 5 * 60 * 1000,
  tombstoneRetentionMs: 90 * 24 * 3600 * 1000,
  auditRetentionMs: 180 * 24 * 3600 * 1000,
  pairingTtlMs: 5 * 60 * 1000,
});
export const SYNC_STEP_UP_PURPOSES = Object.freeze([
  'pairing_approve', 'keys_replace', 'keys_restore', 'recovery_delete',
  'device_revoke', 'sessions_revoke', 'export', 'email_change', 'logout_all',
]);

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
  // ASCII addr-spec subset: no spaces/controls, dotted domain
  // with sane labels. IDN addresses must arrive punycoded.
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(email)) return null;
  const [local, domain] = email.split('@');
  if (local.length > 64 || local.startsWith('.') || local.endsWith('.')
      || local.includes('..') || domain.includes('..')) return null;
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
  // Canonical form only: non-canonical encodings of the same
  // bytes must not become distinct stored blobs / cache keys.
  if (buf.toString('base64') !== raw) return null;
  return buf;
}
// Auth v2 credential material (audit C1). The client derives
// auth_secret = PBKDF2-HMAC-SHA256(password,
//   salt = "oxyzen-auth-v2\0" || auth_salt, iterations, 32)
// and sends base64url(auth_secret); the KEK derivation uses a
// different salt/domain, so auth_secret cannot unwrap keys.
// The server stores scrypt(auth_secret) + the public salt/params.
export const AUTH_V2_DOMAIN = 'oxyzen-auth-v2';
export const AUTH_V2_MIN_ITERATIONS = 600000;
export function validateAuthSecret(raw) {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]{43,86}$/.test(raw)) return null;
  const buf = Buffer.from(raw, 'base64url');
  if (buf.length < 32 || buf.length > 64) return null;
  if (buf.toString('base64url') !== raw) return null;
  return raw;
}
export function parseAuthKdfParams(raw) {
  if (!isPlainObject(raw)) return null;
  if (raw.kdf !== 'pbkdf2-hmac-sha256' || raw.domain !== AUTH_V2_DOMAIN) return null;
  if (!Number.isSafeInteger(raw.iterations)
      || raw.iterations < AUTH_V2_MIN_ITERATIONS || raw.iterations > 2000000) return null;
  return { v: 2, kdf: raw.kdf, domain: raw.domain, iterations: raw.iterations };
}
// Parse a NEW credential being set (register / password change /
// reset / upgrade): either legacy {password} or v2
// {auth_version:2, auth_secret, auth_salt, auth_kdf_params}.
// Returns null when malformed or ambiguous (both present).
export function parseNewCredential(body, { passwordField = 'password' } = {}) {
  const hasPassword = typeof body?.[passwordField] === 'string';
  const hasAuthSecret = typeof body?.auth_secret === 'string'
    || typeof body?.new_auth_secret === 'string';
  if (hasPassword && hasAuthSecret) return null;
  if (hasAuthSecret) {
    const secret = validateAuthSecret(body.auth_secret ?? body.new_auth_secret);
    const saltRaw = body.auth_salt ?? body.new_auth_salt;
    const salt = decodeBase64(saltRaw, { min: 16, max: 32 });
    const params = parseAuthKdfParams(body.auth_kdf_params ?? body.new_auth_kdf_params);
    if (!secret || !salt || !params) return null;
    return { version: 2, secret, authSalt: saltRaw, authKdfParams: params };
  }
  if (hasPassword) {
    const password = validatePassword(body[passwordField]);
    if (!password) return null;
    return { version: 1, secret: password, authSalt: null, authKdfParams: {} };
  }
  return null;
}
const RECORD_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanLabel(raw, max) {
  if (typeof raw !== 'string') return '';
  // Printable only, no control chars; device labels are the one
  // piece of client plaintext metadata we keep, so keep it tiny.
  return raw.replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim().slice(0, max);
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
    // Allowlist shape: flat scalars, known keys only, and never
    // anything secret-shaped. kdf_params is public metadata the
    // server stores and returns; a client bug must not be able
    // to park key material in it.
    const allowed = new Set(['v', 'kdf', 'domain', 'iterations', 'salt',
      'credential_id', 'rp_id']);
    for (const [key, value] of Object.entries(raw.kdf_params)) {
      if (!allowed.has(key)) throw bad('invalid_kdf_params');
      if (typeof value === 'string') {
        if (value.length > 256) throw bad('invalid_kdf_params');
      } else if (typeof value === 'number') {
        if (!Number.isSafeInteger(value) || value < 0) throw bad('invalid_kdf_params');
      } else throw bad('invalid_kdf_params');
    }
    const p = raw.kdf_params;
    if (p.iterations !== undefined
        && (p.iterations < 100000 || p.iterations > 2000000)) {
      throw bad('invalid_kdf_params');
    }
    if (p.salt !== undefined && !decodeBase64(p.salt, { min: 16, max: 64 })) {
      throw bad('invalid_kdf_params');
    }
    // v2 password wraps (audit C1): domain-separated KEK with
    // PBKDF2 >=600k. The server cannot verify the AAD inside the
    // opaque blob; the client contract binds AAD to
    // "oxyzen-wrapped-key-v2:<account_id>:password".
    if (raw.method === 'password' && p.v === 2) {
      if (p.kdf !== 'pbkdf2-hmac-sha256' || p.domain !== 'oxyzen-kek-v2'
          || !(p.iterations >= AUTH_V2_MIN_ITERATIONS) || !p.salt) {
        throw bad('invalid_kdf_params');
      }
    }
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
      if (hits.size > 20000) {
        // Evict expired windows first; clearing everything would
        // hand a flooding attacker a fresh budget for everyone.
        for (const [k, v] of hits) {
          if (now - v.start >= windowMs) hits.delete(k);
        }
        while (hits.size > 20000) hits.delete(hits.keys().next().value);
      }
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
     auth_version integer NOT NULL DEFAULT 1,
     auth_salt text,
     auth_kdf_params text NOT NULL DEFAULT '{}',
     pending_email text,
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
     auth_time timestamptz,
     absolute_expires_at timestamptz,
     step_up_failures integer NOT NULL DEFAULT 0,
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
     kind text NOT NULL CHECK (kind IN ('verify_email','password_reset','email_change')),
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
     protocol integer NOT NULL DEFAULT 1,
     public_key_fingerprint text,
     sas_code text,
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
  `CREATE INDEX IF NOT EXISTS sync_audit_created_idx
     ON sync_audit (created_at)`,
  // Step-up tokens (audit High): single-use, purpose-bound,
  // bound to the session that proved the credential.
  `CREATE TABLE IF NOT EXISTS sync_step_up_tokens (
     id uuid PRIMARY KEY,
     account_id uuid NOT NULL REFERENCES sync_accounts(id) ON DELETE CASCADE,
     session_id uuid NOT NULL REFERENCES sync_sessions(id) ON DELETE CASCADE,
     purpose text NOT NULL,
     token_hash text NOT NULL UNIQUE,
     expires_at timestamptz NOT NULL,
     used_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  // Previous wrapped keys, so a destructive replace/delete can
  // be rolled back (still ciphertext; last few per method).
  `CREATE TABLE IF NOT EXISTS sync_wrapped_key_history (
     id uuid PRIMARY KEY,
     account_id uuid NOT NULL REFERENCES sync_accounts(id) ON DELETE CASCADE,
     method text NOT NULL,
     wrapped_key text NOT NULL,
     kdf_params text NOT NULL DEFAULT '{}',
     version integer NOT NULL,
     stale boolean NOT NULL DEFAULT false,
     archived_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS sync_key_history_idx
     ON sync_wrapped_key_history (account_id, method, archived_at)`,
  // Migrations for databases created by earlier versions.
  // ADD COLUMN IF NOT EXISTS is idempotent; the email-token
  // kind check is dropped/re-added so 'email_change' is allowed
  // on pre-existing tables too.
  `ALTER TABLE sync_accounts ADD COLUMN IF NOT EXISTS auth_version integer NOT NULL DEFAULT 1`,
  `ALTER TABLE sync_accounts ADD COLUMN IF NOT EXISTS auth_salt text`,
  `ALTER TABLE sync_accounts ADD COLUMN IF NOT EXISTS auth_kdf_params text NOT NULL DEFAULT '{}'`,
  `ALTER TABLE sync_accounts ADD COLUMN IF NOT EXISTS pending_email text`,
  `ALTER TABLE sync_sessions ADD COLUMN IF NOT EXISTS auth_time timestamptz`,
  `ALTER TABLE sync_sessions ADD COLUMN IF NOT EXISTS absolute_expires_at timestamptz`,
  `ALTER TABLE sync_sessions ADD COLUMN IF NOT EXISTS step_up_failures integer NOT NULL DEFAULT 0`,
  `ALTER TABLE sync_pairing_sessions ADD COLUMN IF NOT EXISTS protocol integer NOT NULL DEFAULT 1`,
  `ALTER TABLE sync_pairing_sessions ADD COLUMN IF NOT EXISTS public_key_fingerprint text`,
  `ALTER TABLE sync_pairing_sessions ADD COLUMN IF NOT EXISTS sas_code text`,
  `ALTER TABLE sync_email_tokens DROP CONSTRAINT IF EXISTS sync_email_tokens_kind_check`,
  `ALTER TABLE sync_email_tokens ADD CONSTRAINT sync_email_tokens_kind_check
     CHECK (kind IN ('verify_email','password_reset','email_change'))`,
  `UPDATE sync_sessions SET absolute_expires_at = created_at + interval '90 days'
     WHERE absolute_expires_at IS NULL`,
  `UPDATE sync_sessions SET auth_time = created_at WHERE auth_time IS NULL`,
];


// ---- QR device pairing crypto -------------------------------------
// Ephemeral ECDH P-256 -> HKDF-SHA256 -> AES-256-GCM. The server
// encrypts only the session bundle it mints; the master key blob is
// encrypted device-to-device and is opaque here.
//
// Protocol v2 (audit C2): the QR payload carries the SHA-256
// fingerprint of the new device's public key
// (oxyzen-pair:v2:<id>:<secret>:<fingerprint>), so a server that
// substitutes its own public key in /challenge is detected by
// the approving device before it encrypts the master key. Both
// devices also show a 6-digit SAS derived from id+fingerprint
// for human confirmation, /approve must echo the confirmed
// fingerprint, and v2 blobs bind the fingerprint into the HKDF
// info + GCM AAD. v1 remains only for migration; set
// ZEN_SYNC_REQUIRE_PAIRING_V2=true to refuse it.
export function pairingFingerprint(publicKeyB64) {
  return crypto.createHash('sha256')
    .update(Buffer.from(String(publicKeyB64), 'base64')).digest('hex');
}
export function pairingSas(pairingId, fingerprint) {
  const digest = crypto.createHash('sha256')
    .update(`oxyzen-pair-sas-v2:${pairingId}:${fingerprint}`).digest();
  return String(digest.readUInt32BE(0) % 1000000).padStart(6, '0');
}
export function pairingEncrypt(publicKeyB64, pairingId, plaintext, fingerprint = null) {
  const publicKey = crypto.createPublicKey({
    key: Buffer.from(publicKeyB64, 'base64'), format: 'der', type: 'spki',
  });
  const ephemeralPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const shared = crypto.diffieHellman({ privateKey: ephemeralPair.privateKey, publicKey });
  const v2 = typeof fingerprint === 'string' && /^[0-9a-f]{64}$/.test(fingerprint);
  const info = v2 ? `oxyzen-pair-v2:${fingerprint}` : 'oxyzen-pair-v1';
  const key = Buffer.from(crypto.hkdfSync('sha256', shared,
    Buffer.from(pairingId), Buffer.from(info), 32));
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(v2
    ? `oxyzen-pair-v2:${pairingId}:${fingerprint}`
    : `oxyzen-pair-v1:${pairingId}`));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  const ephemeral = ephemeralPair.publicKey.export({ format: 'der', type: 'spki' });
  return Buffer.from(JSON.stringify({
    v: v2 ? 2 : 1,
    ...(v2 ? { fingerprint } : {}),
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
    if (!isPlainObject(obj) || ![1, 2].includes(obj.v)
        || !parsePairingPublicKey(obj.ephemeral_public_key)) return null;
    if (obj.v === 2 && !/^[0-9a-f]{64}$/.test(String(obj.fingerprint || ''))) return null;
    const nonce = Buffer.from(String(obj.nonce || ''), 'base64');
    const ciphertext = Buffer.from(String(obj.ciphertext || ''), 'base64');
    if (nonce.length !== 12 || ciphertext.length < 48 || ciphertext.length > 4096) return null;
    return value;
  } catch (_) { return null; }
}
function pairingBlobInfo(value) {
  try {
    const obj = JSON.parse(Buffer.from(String(value), 'base64').toString('utf8'));
    return { v: obj.v, fingerprint: obj.fingerprint || null };
  } catch (_) { return { v: 0, fingerprint: null }; }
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
  let cleanupRun = null;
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
  const requireAuthV2 = () => env.ZEN_SYNC_REQUIRE_AUTH_V2 === 'true';
  const requirePairingV2 = () => env.ZEN_SYNC_REQUIRE_PAIRING_V2 === 'true';
  const sessionAbsoluteMs = () => {
    const days = Number(env.ZEN_SYNC_SESSION_ABSOLUTE_DAYS);
    return (Number.isSafeInteger(days) && days >= 1 && days <= 365
      ? days : 90) * 24 * 3600 * 1000;
  };

  async function audit(client, accountId, event) {
    try {
      await client.query(
        'INSERT INTO sync_audit (id, account_id, event) VALUES ($1, $2, $3)',
        [crypto.randomUUID(), accountId, event]);
    } catch (_) { /* audit must never break the request */ }
  }

  // Webhook config (audit Medium: mail webhook HTTPS). A token
  // in a POST to a plaintext or unsigned endpoint is a password-
  // reset leak, so: https only (localhost excepted for dev),
  // secret >=16 chars required, payload HMAC-signed, redirects
  // refused (no SSRF bounce to an internal address).
  function webhookConfig(urlRaw, secretRaw, allowInsecure) {
    const url = String(urlRaw || '').trim();
    if (!url) return null;
    const secret = String(secretRaw || '');
    let parsed;
    try { parsed = new URL(url); } catch (_) { return { invalid: 'bad_url' }; }
    const local = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(local || allowInsecure)) {
      return { invalid: 'not_https' };
    }
    if (parsed.username || parsed.password) return { invalid: 'url_credentials' };
    if (secret.length < 16) return { invalid: 'weak_secret' };
    return { url, secret };
  }
  const mailWebhook = () => webhookConfig(
    env.ZEN_SYNC_MAIL_WEBHOOK_URL, env.ZEN_SYNC_MAIL_WEBHOOK_SECRET,
    env.ZEN_SYNC_ALLOW_INSECURE_MAIL_WEBHOOK === 'true');
  const registrationWebhook = () => webhookConfig(
    env.ZEN_SYNC_REGISTRATION_WEBHOOK_URL,
    env.ZEN_SYNC_REGISTRATION_WEBHOOK_SECRET,
    env.ZEN_SYNC_ALLOW_INSECURE_MAIL_WEBHOOK === 'true');

  async function postWebhook(config, payload, secretHeader) {
    if (!config || config.invalid || typeof fetchImpl !== 'function') return null;
    const body = JSON.stringify(payload);
    const timestamp = String(Math.floor(now() / 1000));
    const signature = crypto.createHmac('sha256', config.secret)
      .update(`${timestamp}.${body}`).digest('hex');
    try {
      return await fetchImpl(config.url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          [secretHeader]: config.secret,
          'X-Zen-Sync-Timestamp': timestamp,
          'X-Zen-Sync-Signature': `sha256=${signature}`,
        },
        body,
        signal: AbortSignal.timeout(5000),
      });
    } catch (_) {
      return null;
    }
  }
  async function sendMailToken(kind, email, token, expiresAtMs) {
    const config = mailWebhook();
    if (!config) return false;
    if (config.invalid) {
      warnConfigOnce('mail-webhook-invalid',
        `[sync] mail webhook misconfigured (${config.invalid}); tokens are NOT sent`);
      return false;
    }
    const res = await postWebhook(config,
      { kind, email, token, expires_at: expiresAtMs ? nowIso(expiresAtMs) : null },
      'X-Zen-Sync-Mail-Secret');
    if (!res || !res.ok) console.error('[sync] mail webhook delivery failed');
    return Boolean(res && res.ok);
  }
  // Token-less security notification through the same signed
  // mail hook (password changed, pairing approved, ...). The
  // owner's mailer decides whether to actually email it.
  function notifySecurityEvent(kind, email) {
    if (!email) return;
    sendMailToken(kind, email, null, null).catch(() => { });
  }
  async function issueEmailToken(accountId, email, kind, ttlMs) {
    // Anti mail-bomb cooldown: a fresh unused token of the same
    // kind younger than 60 s is kept, no second mail is sent.
    const recent = await pool.query(
      `SELECT created_at FROM sync_email_tokens
       WHERE account_id = $1 AND kind = $2 AND used_at IS NULL
       ORDER BY created_at DESC LIMIT 1`, [accountId, kind]);
    if (recent.rows[0] && now() - toMs(recent.rows[0].created_at) < 60 * 1000) {
      return false;
    }
    const prefix = kind === 'verify_email' ? 'oev'
      : kind === 'email_change' ? 'oec' : 'opr';
    const token = newToken(prefix);
    const expiresAt = now() + ttlMs;
    await pool.query(
      'DELETE FROM sync_email_tokens WHERE account_id = $1 AND kind = $2 AND used_at IS NULL',
      [accountId, kind]);
    await pool.query(
      `INSERT INTO sync_email_tokens (id, account_id, kind, token_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [crypto.randomUUID(), accountId, kind, sha256Hex(token), nowIso(expiresAt)]);
    await sendMailToken(kind, email, token, expiresAt);
    return true;
  }
  // Optional owner hook that can veto a registration (invite
  // lists, abuse signals). Configured-but-failing = fail closed.
  async function registrationHookAllows(email, device) {
    const config = registrationWebhook();
    if (!config) return true;
    if (config.invalid) {
      warnConfigOnce('registration-webhook-invalid',
        `[sync] registration webhook misconfigured (${config.invalid}); registrations refused`);
      throw new SyncError(503, 'registration_unavailable');
    }
    const res = await postWebhook(config, {
      kind: 'registration_check', email,
      device_platform: device?.platform || '',
    }, 'X-Zen-Sync-Registration-Secret');
    if (!res) throw new SyncError(503, 'registration_unavailable');
    if (res.status === 403) return false;
    if (!res.ok) throw new SyncError(503, 'registration_unavailable');
    try {
      const data = typeof res.json === 'function' ? await res.json() : null;
      return data?.allow === true;
    } catch (_) {
      throw new SyncError(503, 'registration_unavailable');
    }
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
        // Email verification without a working signed mail hook
        // locks every account out of data endpoints forever;
        // refuse to enable sync at all instead (fail closed,
        // visible in logs) until the owner fixes the config.
        if (requireVerified()) {
          const config = mailWebhook();
          if (!config || config.invalid) {
            warnConfigOnce('verify-without-mail',
              '[sync] ZEN_SYNC_REQUIRE_EMAIL_VERIFICATION=true but the mail '
              + 'webhook is missing/invalid (https URL + >=16-char secret); '
              + 'sync stays disabled (503)');
            return false;
          }
        }
        for (const stmt of SCHEMA) await pool.query(stmt);
        ready = true;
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
        // Sessions die at refresh expiry OR the absolute cap,
        // whichever first; refresh history cascades with them.
        await pool.query(
          `DELETE FROM sync_sessions
           WHERE refresh_expires_at < $1 OR absolute_expires_at < $1`,
          [nowIso(t)]);
        await pool.query('DELETE FROM sync_email_tokens WHERE expires_at < $1',
          [nowIso(t)]);
        await pool.query('DELETE FROM sync_step_up_tokens WHERE expires_at < $1',
          [nowIso(t)]);
        await pool.query('DELETE FROM sync_pairing_sessions WHERE expires_at < $1',
          [nowIso(t)]);
        await pool.query('DELETE FROM sync_audit WHERE created_at < $1',
          [nowIso(t - SYNC_LIMITS.auditRetentionMs)]);
        // Revoked devices are kept 90 days for the device list,
        // then pruned (their sessions are already gone).
        await pool.query(
          'DELETE FROM sync_devices WHERE revoked_at IS NOT NULL AND revoked_at < $1',
          [nowIso(t - SYNC_LIMITS.tombstoneRetentionMs)]);
        // Storage accounting self-heals from the records table.
        await pool.query(
          `UPDATE sync_accounts a SET storage_bytes = COALESCE((
             SELECT SUM(size_bytes) FROM sync_records r
             WHERE r.account_id = a.id), 0)`);
      } catch (e) {
        console.error('[sync] cleanup failed:', safeError(e));
      }
    };
    cleanupRun = run;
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
  async function issueSession(client, accountId, deviceId, { authTimeMs = null } = {}) {
    const accessToken = newToken('oat');
    const refreshToken = newToken('ort');
    const t = now();
    const absoluteExpires = t + sessionAbsoluteMs();
    await client.query(
      `INSERT INTO sync_sessions (id, account_id, device_id, access_token_hash,
         access_expires_at, refresh_token_hash, refresh_expires_at,
         auth_time, absolute_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [crypto.randomUUID(), accountId, deviceId, sha256Hex(accessToken),
        nowIso(t + SYNC_LIMITS.accessTokenTtlMs), sha256Hex(refreshToken),
        nowIso(Math.min(t + SYNC_LIMITS.refreshTokenTtlMs, absoluteExpires)),
        authTimeMs ? nowIso(authTimeMs) : null, nowIso(absoluteExpires)]);
    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      access_expires_at: nowIso(t + SYNC_LIMITS.accessTokenTtlMs),
      refresh_expires_at: nowIso(Math.min(
        t + SYNC_LIMITS.refreshTokenTtlMs, absoluteExpires)),
      session_absolute_expires_at: nowIso(absoluteExpires),
    };
  }
  // Rotate the CURRENT session's tokens in place (password
  // change / auth upgrade): a stolen access/refresh pair dies,
  // the absolute cap does not move.
  async function rotateSessionTokens(client, sessionId, { authTimeMs = null } = {}) {
    const found = await client.query(
      `SELECT refresh_token_hash, absolute_expires_at, created_at
       FROM sync_sessions WHERE id = $1 FOR UPDATE`, [sessionId]);
    const row = found.rows[0];
    if (!row) throw new SyncError(401, 'unauthorized');
    const t = now();
    const absoluteExpires = row.absolute_expires_at
      ? toMs(row.absolute_expires_at)
      : toMs(row.created_at) + sessionAbsoluteMs();
    const accessToken = newToken('oat');
    const refreshToken = newToken('ort');
    await client.query(
      `INSERT INTO sync_refresh_history (session_id, token_hash, rotated_at)
       VALUES ($1, $2, $3) ON CONFLICT (token_hash) DO NOTHING`,
      [sessionId, row.refresh_token_hash, nowIso(t)]);
    await client.query(
      `UPDATE sync_sessions SET access_token_hash = $1, access_expires_at = $2,
         prev_refresh_token_hash = refresh_token_hash,
         prev_refresh_rotated_at = $3, refresh_token_hash = $4,
         refresh_expires_at = $5, last_used_at = $3,
         auth_time = COALESCE($6, auth_time), step_up_failures = 0
       WHERE id = $7`,
      [sha256Hex(accessToken), nowIso(t + SYNC_LIMITS.accessTokenTtlMs),
        nowIso(t), sha256Hex(refreshToken),
        nowIso(Math.min(t + SYNC_LIMITS.refreshTokenTtlMs, absoluteExpires)),
        authTimeMs ? nowIso(authTimeMs) : null, sessionId]);
    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      access_expires_at: nowIso(t + SYNC_LIMITS.accessTokenTtlMs),
      refresh_expires_at: nowIso(Math.min(
        t + SYNC_LIMITS.refreshTokenTtlMs, absoluteExpires)),
      session_absolute_expires_at: nowIso(absoluteExpires),
    };
  }
  const AUTH_COLUMNS = `id, email, password_hash, auth_version, auth_salt,
    auth_kdf_params, email_verified_at, pending_email, failed_logins,
    locked_until, storage_bytes, created_at`;
  async function accountById(client, accountId) {
    const found = await client.query(
      `SELECT ${AUTH_COLUMNS} FROM sync_accounts WHERE id = $1`, [accountId]);
    return found.rows[0] || null;
  }
  async function accountByEmail(email) {
    const found = await pool.query(
      `SELECT ${AUTH_COLUMNS} FROM sync_accounts WHERE email = $1`, [email]);
    return found.rows[0] || null;
  }
  // Verify a presented credential against the account's auth
  // version. A v2 account NEVER accepts the raw password (that
  // would reintroduce audit C1); a v1 account never accepts an
  // auth_secret. Returns true/false; timing equalization for
  // unknown accounts is the caller's job.
  async function verifyCredential(account, body) {
    if (!account || !isPlainObject(body)) return false;
    const version = Number(account.auth_version) || 1;
    if (version === 2) {
      const secret = validateAuthSecret(
        body.auth_secret ?? body.current_auth_secret);
      if (!secret) return false;
      return verifyPassword(secret, account.password_hash);
    }
    const password = body.password ?? body.current_password;
    if (typeof password !== 'string' || password.length > 256) return false;
    return verifyPassword(password, account.password_hash);
  }
  const stepUpFreshUntil = (authTimeMs) => (authTimeMs
    ? authTimeMs + SYNC_LIMITS.stepUpFreshMs : 0);
  // Step-up gate for sensitive operations (audit High). Accepts,
  // in order: a session password-authenticated <5 min ago, a
  // single-use purpose-bound step-up token (body.step_up_token
  // or X-Zen-Step-Up header), or an inline credential proof
  // ({password} v1 / {auth_secret} v2, also nested under
  // body.step_up). Failed proofs count against the session;
  // 5 failures revoke it.
  async function assertStepUp(req, body, purpose) {
    const auth = req.syncAuth;
    if (auth.authTimeMs && now() < stepUpFreshUntil(auth.authTimeMs)) {
      return { via: 'fresh_auth' };
    }
    const nested = isPlainObject(body?.step_up) ? body.step_up : {};
    const token = body?.step_up_token || nested.step_up_token
      || req.get?.('x-zen-step-up') || '';
    if (typeof token === 'string' && token) {
      const upd = await pool.query(
        `UPDATE sync_step_up_tokens SET used_at = $1
         WHERE token_hash = $2 AND account_id = $3 AND session_id = $4
           AND purpose = $5 AND used_at IS NULL AND expires_at > $1`,
        [nowIso(now()), sha256Hex(token), auth.accountId, auth.sessionId, purpose]);
      if (upd.rowCount) return { via: 'step_up_token' };
      throw new SyncError(401, 'invalid_step_up', { purpose });
    }
    const proof = { ...nested, ...body };
    const hasProof = typeof proof.password === 'string'
      || typeof proof.current_password === 'string'
      || typeof proof.auth_secret === 'string'
      || typeof proof.current_auth_secret === 'string';
    if (!hasProof) {
      throw new SyncError(403, 'step_up_required', {
        purpose,
        step_up_endpoint: '/api/sync/auth/step-up',
      });
    }
    const account = await accountById(pool, auth.accountId);
    if (account && await verifyCredential(account, proof)) {
      await pool.query(
        'UPDATE sync_sessions SET step_up_failures = 0 WHERE id = $1',
        [auth.sessionId]).catch(() => { });
      return { via: 'credential' };
    }
    const upd = await pool.query(
      `UPDATE sync_sessions SET step_up_failures = step_up_failures + 1
       WHERE id = $1 RETURNING step_up_failures`, [auth.sessionId]);
    const failures = Number(upd.rows[0]?.step_up_failures) || 0;
    if (failures >= 5) {
      await pool.query('DELETE FROM sync_sessions WHERE id = $1', [auth.sessionId]);
      await audit(pool, auth.accountId, 'step_up_session_revoked');
      throw new SyncError(401, 'session_revoked', { purpose });
    }
    throw new SyncError(401, 'invalid_step_up', { purpose });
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
                s.access_expires_at, s.last_used_at, s.auth_time,
                s.absolute_expires_at, s.created_at AS session_created_at,
                a.email, a.email_verified_at, a.storage_bytes, a.created_at,
                a.auth_version, a.pending_email
         FROM sync_sessions s
         JOIN sync_accounts a ON a.id = s.account_id
         JOIN sync_devices d ON d.id = s.device_id
         WHERE s.access_token_hash = $1 AND d.revoked_at IS NULL`,
        [sha256Hex(match[1])]);
      const row = res2.rows[0];
      const absoluteExpires = row?.absolute_expires_at
        ? toMs(row.absolute_expires_at)
        : (row ? toMs(row.session_created_at) + sessionAbsoluteMs() : 0);
      if (!row || toMs(row.access_expires_at) <= now()
          || absoluteExpires <= now()) {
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
        authVersion: Number(row.auth_version) || 1,
        pendingEmail: row.pending_email || null,
        authTimeMs: row.auth_time ? toMs(row.auth_time) : 0,
        sessionCreatedAt: row.session_created_at,
        absoluteExpiresMs: absoluteExpires,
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
  function parseWrappedKeysField(body) {
    if (body.wrapped_keys === undefined) return [];
    if (!Array.isArray(body.wrapped_keys) || body.wrapped_keys.length > 3) {
      throw bad('invalid_wrapped_key');
    }
    const keys = body.wrapped_keys.map(parseWrappedKey);
    if (new Set(keys.map((k) => k.method)).size !== keys.length) {
      throw bad('invalid_wrapped_key');
    }
    return keys;
  }
  const authJson = (account) => ({
    auth_version: Number(account.auth_version) || 1,
    ...((Number(account.auth_version) || 1) === 2 ? {
      auth_salt: account.auth_salt,
      auth_kdf_params: safeParseJson(account.auth_kdf_params),
    } : {}),
  });

  async function handleRegister(req, res) {
    if (!registrationOpen()) throw new SyncError(403, 'registration_closed');
    const body = isPlainObject(req.body) ? req.body : {};
    const email = normalizeEmail(body.email);
    if (!email) throw bad('invalid_email');
    const credential = parseNewCredential(body);
    if (!credential) {
      throw bad(typeof body.auth_secret === 'string'
        ? 'invalid_auth_credential' : 'invalid_password');
    }
    if (credential.version === 1 && requireAuthV2()) {
      throw new SyncError(400, 'auth_v2_required');
    }
    const device = parseDevice(body.device);
    const keys = parseWrappedKeysField(body);
    if (!(await registrationHookAllows(email, device))) {
      throw new SyncError(403, 'registration_closed');
    }
    const passwordHash = await hashPassword(credential.secret, scryptParams);
    // The client may supply its own account UUID so wrapped-key
    // AAD can bind to the account id before registration (the
    // wrap is created before the server would assign one).
    let accountId = crypto.randomUUID();
    if (body.account_id !== undefined && body.account_id !== null) {
      if (typeof body.account_id !== 'string' || !UUID_RE.test(body.account_id)) {
        throw bad('invalid_account_id');
      }
      accountId = body.account_id.toLowerCase();
    }
    const deviceId = crypto.randomUUID();
    let tokens;
    try {
      tokens = await withTx(async (client) => {
        // Serialize registrations so the account cap cannot be
        // raced past. Advisory lock is a no-op fallback on
        // engines without it (cap is an abuse bound).
        await client.query('SELECT pg_advisory_xact_lock(727272)')
          .catch(() => { });
        const cap = maxAccounts();
        if (cap > 0) {
          const count = await client.query('SELECT COUNT(*) AS c FROM sync_accounts');
          if (Number(count.rows[0].c) >= cap) {
            throw new SyncError(403, 'registration_closed');
          }
        }
        await client.query(
          `INSERT INTO sync_accounts
             (id, email, password_hash, auth_version, auth_salt, auth_kdf_params)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [accountId, email, passwordHash, credential.version,
            credential.authSalt, JSON.stringify(credential.authKdfParams)]);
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
        const issued = await issueSession(client, accountId, deviceId,
          { authTimeMs: now() });
        await audit(client, accountId, 'register');
        return issued;
      });
    } catch (e) {
      if (e && e.code === '23505') {
        throw new SyncError(409, body.account_id
          ? 'account_or_email_exists' : 'email_already_registered');
      }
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
      auth_version: credential.version,
      ...(credential.version === 2 ? {
        auth_salt: credential.authSalt,
        auth_kdf_params: credential.authKdfParams,
      } : {}),
      step_up_fresh_until: nowIso(stepUpFreshUntil(now())),
      ...tokens,
      wrapped_keys: await wrappedKeysJson(pool, accountId),
      quotas: quotasJson(),
    });
  }

  // Pre-login KDF discovery for auth v2. Unknown emails get a
  // deterministic fake v2 salt (HMAC-keyed when
  // ZEN_SYNC_ENUMERATION_SECRET is set) so the response shape
  // does not enumerate accounts; a v1 account honestly reports
  // version 1 so the client can run the migration login.
  async function handleAuthParams(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const email = normalizeEmail(body.email);
    if (!email) throw bad('invalid_email');
    const account = await accountByEmail(email);
    if (account && (Number(account.auth_version) || 1) === 2) {
      return res.json({
        auth_version: 2,
        auth_salt: account.auth_salt,
        auth_kdf_params: safeParseJson(account.auth_kdf_params),
      });
    }
    if (account) return res.json({ auth_version: 1 });
    const secret = String(env.ZEN_SYNC_ENUMERATION_SECRET || '');
    const digest = secret
      ? crypto.createHmac('sha256', secret).update(`oxyzen-auth-params:${email}`).digest()
      : crypto.createHash('sha256').update(`oxyzen-auth-params:${email}`).digest();
    return res.json({
      auth_version: 2,
      auth_salt: digest.toString('base64'),
      auth_kdf_params: {
        v: 2, kdf: 'pbkdf2-hmac-sha256', domain: AUTH_V2_DOMAIN,
        iterations: AUTH_V2_MIN_ITERATIONS,
      },
    });
  }

  async function handleLogin(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const email = normalizeEmail(body.email);
    const hasCredential = typeof body.password === 'string'
      || typeof body.auth_secret === 'string';
    if (!email || !hasCredential) throw new SyncError(401, 'invalid_credentials');
    const device = parseDevice(body.device);
    let wantedDeviceId = null;
    if (body.device_id !== undefined && body.device_id !== null) {
      if (typeof body.device_id !== 'string' || !UUID_RE.test(body.device_id)) {
        throw bad('invalid_device_id');
      }
      wantedDeviceId = body.device_id.toLowerCase();
    }
    // Optional atomic v1 -> v2 migration credential, derived by
    // the client from the same password it is logging in with.
    let upgrade = null;
    if (body.upgrade_auth !== undefined && body.upgrade_auth !== null) {
      if (!isPlainObject(body.upgrade_auth)) throw bad('invalid_auth_credential');
      upgrade = parseNewCredential(body.upgrade_auth);
      if (!upgrade || upgrade.version !== 2) throw bad('invalid_auth_credential');
    }
    const account = await accountByEmail(email);
    if (!account) {
      const presented = typeof body.auth_secret === 'string'
        ? body.auth_secret : body.password;
      await verifyPassword(String(presented).slice(0, 256),
        await dummyHash(scryptParams)); // timing equalizer
      throw new SyncError(401, 'invalid_credentials');
    }
    // Verify first, lock check second: a locked account must
    // not be a timing/oracle shortcut around the scrypt cost.
    const ok = await verifyCredential(account, body);
    if (account.locked_until && toMs(account.locked_until) > now()) {
      const retry = Math.ceil((toMs(account.locked_until) - now()) / 1000);
      throw new SyncError(429, 'account_locked', { retry_after_seconds: retry });
    }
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
    const wasV1 = (Number(account.auth_version) || 1) === 1;
    if (wasV1 && requireAuthV2() && !upgrade) {
      throw new SyncError(403, 'auth_upgrade_required');
    }
    const upgradeHash = wasV1 && upgrade
      ? await hashPassword(upgrade.secret, scryptParams) : null;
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
      if (upgradeHash) {
        params.push(upgradeHash, upgrade.authSalt,
          JSON.stringify(upgrade.authKdfParams));
        updates.push(`password_hash = $1, auth_version = 2,
          auth_salt = $2, auth_kdf_params = $3`);
      } else if (passwordNeedsRehash(account.password_hash, scryptParams)) {
        const presented = (Number(account.auth_version) || 1) === 2
          ? body.auth_secret : body.password;
        params.push(await hashPassword(presented, scryptParams));
        updates.push(`password_hash = $${params.length}`);
      }
      params.push(account.id);
      await client.query(
        `UPDATE sync_accounts SET ${updates.join(', ')} WHERE id = $${params.length}`,
        params);
      const tokens = await issueSession(client, account.id, deviceId,
        { authTimeMs: now() });
      await audit(client, account.id, upgradeHash ? 'auth_upgraded' : 'login');
      return { deviceId, tokens };
    });
    const freshAccount = upgradeHash
      ? { auth_version: 2, auth_salt: upgrade.authSalt,
          auth_kdf_params: JSON.stringify(upgrade.authKdfParams) }
      : account;
    res.json({
      account_id: account.id,
      device_id: result.deviceId,
      email,
      email_verified: Boolean(account.email_verified_at),
      ...authJson(freshAccount),
      ...(upgradeHash ? { auth_upgraded: true } : {}),
      step_up_fresh_until: nowIso(stepUpFreshUntil(now())),
      ...result.tokens,
      wrapped_keys: await wrappedKeysJson(pool, account.id),
      quotas: quotasJson(),
    });
  }

  // POST /auth/step-up {purpose, password|auth_secret} ->
  // single-use 5-minute token bound to this session + purpose.
  async function handleStepUp(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const purpose = String(body.purpose || '');
    if (!SYNC_STEP_UP_PURPOSES.includes(purpose)) throw bad('invalid_purpose');
    const account = await accountById(pool, req.syncAuth.accountId);
    if (!account || !(await verifyCredential(account, body))) {
      const upd = await pool.query(
        `UPDATE sync_sessions SET step_up_failures = step_up_failures + 1
         WHERE id = $1 RETURNING step_up_failures`, [req.syncAuth.sessionId]);
      if ((Number(upd.rows[0]?.step_up_failures) || 0) >= 5) {
        await pool.query('DELETE FROM sync_sessions WHERE id = $1',
          [req.syncAuth.sessionId]);
        await audit(pool, req.syncAuth.accountId, 'step_up_session_revoked');
        throw new SyncError(401, 'session_revoked');
      }
      throw new SyncError(401, 'invalid_credentials');
    }
    await pool.query(
      'UPDATE sync_sessions SET step_up_failures = 0 WHERE id = $1',
      [req.syncAuth.sessionId]).catch(() => { });
    const token = newToken('osu');
    const expiresAt = now() + SYNC_LIMITS.stepUpTtlMs;
    await pool.query(
      `INSERT INTO sync_step_up_tokens
         (id, account_id, session_id, purpose, token_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [crypto.randomUUID(), req.syncAuth.accountId, req.syncAuth.sessionId,
        purpose, sha256Hex(token), nowIso(expiresAt)]);
    res.json({
      ok: true, purpose, step_up_token: token,
      expires_at: nowIso(expiresAt),
    });
  }

  // POST /auth/upgrade {current_password, auth_secret, auth_salt,
  // auth_kdf_params, wrapped_keys?} — authenticated v1 -> v2
  // migration outside login. Other sessions are revoked and the
  // current session's tokens rotate.
  async function handleAuthUpgrade(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const credential = parseNewCredential(body);
    if (!credential || credential.version !== 2) {
      throw bad('invalid_auth_credential');
    }
    const keys = parseWrappedKeysField(body);
    const account = await accountById(pool, req.syncAuth.accountId);
    if (!account) throw new SyncError(401, 'unauthorized');
    if ((Number(account.auth_version) || 1) === 2) {
      throw new SyncError(409, 'already_auth_v2');
    }
    if (!(await verifyCredential(account, body))) {
      throw new SyncError(401, 'invalid_credentials');
    }
    const newHash = await hashPassword(credential.secret, scryptParams);
    const tokens = await withTx(async (client) => {
      await client.query('SELECT id FROM sync_accounts WHERE id = $1 FOR UPDATE',
        [account.id]);
      await client.query(
        `UPDATE sync_accounts SET password_hash = $1, auth_version = 2,
           auth_salt = $2, auth_kdf_params = $3, failed_logins = 0,
           locked_until = NULL WHERE id = $4`,
        [newHash, credential.authSalt,
          JSON.stringify(credential.authKdfParams), account.id]);
      if (keys.length) await upsertWrappedKeys(client, account.id, keys);
      await client.query(
        'DELETE FROM sync_sessions WHERE account_id = $1 AND id <> $2',
        [account.id, req.syncAuth.sessionId]);
      const rotated = await rotateSessionTokens(client, req.syncAuth.sessionId,
        { authTimeMs: now() });
      await audit(client, account.id, 'auth_upgraded');
      return rotated;
    });
    notifySecurityEvent('auth_upgraded', account.email);
    res.json({
      ok: true, auth_version: 2, auth_salt: credential.authSalt,
      auth_kdf_params: credential.authKdfParams, ...tokens,
    });
  }

  async function handlePairingStart(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const publicKey = parsePairingPublicKey(body.public_key);
    if (!publicKey) throw bad('invalid_pairing_key');
    const device = parseDevice(body.device);
    const fingerprint = pairingFingerprint(publicKey);
    // v2 (audit C2): the new device declares its public-key
    // fingerprint and puts it in the QR; the server must store
    // exactly that key. A mismatched declaration is refused.
    let protocol = 1;
    if (body.public_key_fingerprint !== undefined
        && body.public_key_fingerprint !== null) {
      if (String(body.public_key_fingerprint).toLowerCase() !== fingerprint) {
        throw bad('pairing_fingerprint_mismatch');
      }
      protocol = 2;
    } else if (requirePairingV2()) {
      throw new SyncError(400, 'pairing_v2_required');
    }
    await pool.query('DELETE FROM sync_pairing_sessions WHERE expires_at <= $1', [nowIso(now())]);
    const pairingId = crypto.randomUUID();
    const secret = crypto.randomBytes(32).toString('base64url');
    const expiresAt = now() + SYNC_LIMITS.pairingTtlMs;
    const sas = pairingSas(pairingId, fingerprint);
    await pool.query(
      `INSERT INTO sync_pairing_sessions
       (id, secret_hash, public_key, device_name, device_platform, expires_at,
        protocol, public_key_fingerprint, sas_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [pairingId, sha256Hex(secret), publicKey, device.name, device.platform,
        nowIso(expiresAt), protocol, fingerprint, sas]);
    res.status(201).json({
      pairing_id: pairingId,
      pairing_secret: secret,
      protocol,
      public_key_fingerprint: fingerprint,
      sas_code: sas,
      expires_at: nowIso(expiresAt),
      qr_payload: protocol === 2
        ? `oxyzen-pair:v2:${pairingId}:${secret}:${fingerprint}`
        : `oxyzen-pair:v1:${pairingId}:${secret}`,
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
    const fingerprint = row.public_key_fingerprint
      || pairingFingerprint(row.public_key);
    res.json({
      protocol: Number(row.protocol) || 1,
      public_key: row.public_key,
      public_key_fingerprint: fingerprint,
      sas_code: row.sas_code || pairingSas(row.id, fingerprint),
      device_name: row.device_name,
      device_platform: row.device_platform,
      expires_at: nowIso(toMs(row.expires_at)),
    });
  }

  async function handlePairingApprove(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const encryptedMasterKey = parsePairingBlob(body.encrypted_master_key);
    if (!encryptedMasterKey) throw bad('invalid_pairing_blob');
    // Step-up (audit High): approving a new device hands it the
    // master key; an access token alone must never suffice.
    await assertStepUp(req, body, 'pairing_approve');
    const out = await withTx(async (client) => {
      const row = await pairingRow(body, client);
      if (row.status !== 'pending') throw new SyncError(409, 'pairing_already_used');
      const protocol = Number(row.protocol) || 1;
      const fingerprint = row.public_key_fingerprint
        || pairingFingerprint(row.public_key);
      // The fingerprint the approver saw in the QR (and the SAS
      // the user confirmed on both screens) must match the key
      // the server stored; otherwise a substituted key would
      // receive the master key (audit C2).
      if (protocol === 2) {
        if (String(body.confirmed_fingerprint || '').toLowerCase() !== fingerprint) {
          throw new SyncError(400, 'pairing_fingerprint_mismatch');
        }
        const blob = pairingBlobInfo(encryptedMasterKey);
        if (blob.v !== 2 || blob.fingerprint !== fingerprint) {
          throw bad('invalid_pairing_blob');
        }
      }
      if (body.confirmed_sas !== undefined && body.confirmed_sas !== null
          && String(body.confirmed_sas) !== (row.sas_code
            || pairingSas(row.id, fingerprint))) {
        throw new SyncError(400, 'pairing_sas_mismatch');
      }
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
      // A paired session is NOT password-authenticated: auth_time
      // stays null, so it cannot step-up-free approve further
      // pairings or replace keys.
      const tokens = await issueSession(client, req.syncAuth.accountId, deviceId);
      const sessionBundle = JSON.stringify({
        account_id: req.syncAuth.accountId,
        device_id: deviceId,
        email: req.syncAuth.email,
        auth_version: req.syncAuth.authVersion,
        ...tokens,
      });
      const encryptedSession = pairingEncrypt(row.public_key, row.id,
        Buffer.from(sessionBundle, 'utf8'),
        protocol === 2 ? fingerprint : null);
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
    notifySecurityEvent('pairing_approved', req.syncAuth.email);
    res.json({ ok: true, ...out });
  }

  async function handlePairingPoll(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const out = await withTx(async (client) => {
      const row = await pairingRow(body, client);
      const fingerprint = row.public_key_fingerprint
        || pairingFingerprint(row.public_key);
      if (row.status === 'pending') {
        return {
          status: 'pending', protocol: Number(row.protocol) || 1,
          public_key_fingerprint: fingerprint,
          sas_code: row.sas_code || pairingSas(row.id, fingerprint),
          expires_at: nowIso(toMs(row.expires_at)),
        };
      }
      if (row.status !== 'approved') throw new SyncError(409, 'pairing_already_used');
      await client.query(
        `UPDATE sync_pairing_sessions
         SET status='claimed', encrypted_master_key=NULL, encrypted_session=NULL
         WHERE id=$1`, [row.id]);
      return {
        status: 'approved',
        protocol: Number(row.protocol) || 1,
        public_key_fingerprint: fingerprint,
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
                s.prev_refresh_rotated_at, s.absolute_expires_at,
                s.created_at
         FROM sync_sessions s
         JOIN sync_devices d ON d.id = s.device_id
         WHERE s.id = $1 AND d.revoked_at IS NULL`,
        [locked.rows[0].id]);
      const session = found.rows[0];
      if (!session) throw new SyncError(401, 'unauthorized');
      const absoluteExpires = session.absolute_expires_at
        ? toMs(session.absolute_expires_at)
        : toMs(session.created_at) + sessionAbsoluteMs();
      if (toMs(session.refresh_expires_at) <= now()
          || absoluteExpires <= now()) {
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
          nowIso(Math.min(t + SYNC_LIMITS.refreshTokenTtlMs, absoluteExpires)),
          session.id]);
      return {
        account_id: session.account_id,
        device_id: session.device_id,
        access_token: accessToken,
        refresh_token: refreshToken,
        access_expires_at: nowIso(t + SYNC_LIMITS.accessTokenTtlMs),
        refresh_expires_at: nowIso(Math.min(
          t + SYNC_LIMITS.refreshTokenTtlMs, absoluteExpires)),
        session_absolute_expires_at: nowIso(absoluteExpires),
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
      auth_version: req.syncAuth.authVersion,
      pending_email: req.syncAuth.pendingEmail,
      step_up_fresh_until: req.syncAuth.authTimeMs
        ? nowIso(stepUpFreshUntil(req.syncAuth.authTimeMs)) : null,
      session_absolute_expires_at: nowIso(req.syncAuth.absoluteExpiresMs),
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
    await assertStepUp(req, isPlainObject(req.body) ? req.body : {},
      'device_revoke');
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
    notifySecurityEvent('device_revoked', req.syncAuth.email);
    res.json({ ok: true, device_id: id, revoked: true });
  }

  async function handleGetKeys(req, res) {
    res.json({ wrapped_keys: await wrappedKeysJson(pool, req.syncAuth.accountId) });
  }

  // Archive the current wrap before it is replaced/deleted so
  // a destructive change can be rolled back via /keys/restore.
  // Keeps the last 5 versions per method. Caller holds a tx.
  async function archiveWrappedKey(client, accountId, method) {
    const found = await client.query(
      `SELECT wrapped_key, kdf_params, version, stale FROM sync_wrapped_keys
       WHERE account_id = $1 AND method = $2 FOR UPDATE`,
      [accountId, method]);
    const row = found.rows[0];
    if (!row) return null;
    await client.query(
      `INSERT INTO sync_wrapped_key_history
         (id, account_id, method, wrapped_key, kdf_params, version, stale, archived_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [crypto.randomUUID(), accountId, method, row.wrapped_key,
        row.kdf_params, Number(row.version), Boolean(row.stale),
        nowIso(now())]);
    const history = await client.query(
      `SELECT id FROM sync_wrapped_key_history
       WHERE account_id = $1 AND method = $2
       ORDER BY archived_at DESC, version DESC`, [accountId, method]);
    for (const extra of history.rows.slice(5)) {
      await client.query(
        'DELETE FROM sync_wrapped_key_history WHERE id = $1', [extra.id]);
    }
    return row;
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
      await archiveWrappedKey(client, accountId, k.method);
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
    // Step-up (audit High): replacing a wrapped key with only a
    // stolen access token would lock the owner out of their data.
    await assertStepUp(req, body, 'keys_replace');
    const updated = await withTx(async (client) => {
      await client.query('SELECT id FROM sync_accounts WHERE id = $1 FOR UPDATE',
        [req.syncAuth.accountId]);
      return upsertWrappedKeys(client, req.syncAuth.accountId, keys);
    });
    res.json({ ok: true, keys: updated });
  }

  async function handleDeleteRecoveryKey(req, res) {
    await assertStepUp(req, isPlainObject(req.body) ? req.body : {},
      'recovery_delete');
    const deleted = await withTx(async (client) => {
      await client.query('SELECT id FROM sync_accounts WHERE id = $1 FOR UPDATE',
        [req.syncAuth.accountId]);
      await archiveWrappedKey(client, req.syncAuth.accountId, 'recovery');
      const result = await client.query(
        `DELETE FROM sync_wrapped_keys
         WHERE account_id = $1 AND method = 'recovery'`,
        [req.syncAuth.accountId]);
      await audit(client, req.syncAuth.accountId, 'recovery_key_revoked');
      return result.rowCount > 0;
    });
    res.json({ ok: true, method: 'recovery', revoked: deleted });
  }

  async function handleListKeyHistory(req, res) {
    await assertStepUp(req, {}, 'keys_restore');
    const found = await pool.query(
      `SELECT method, version, stale, archived_at
       FROM sync_wrapped_key_history WHERE account_id = $1
       ORDER BY archived_at DESC`, [req.syncAuth.accountId]);
    res.json({
      history: found.rows.map((r) => ({
        method: r.method, version: Number(r.version),
        stale: Boolean(r.stale), archived_at: nowIso(toMs(r.archived_at)),
      })),
    });
  }

  async function handleRestoreKey(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    if (!SYNC_KEY_METHODS.includes(body.method)
        || !Number.isSafeInteger(body.history_version)
        || !Number.isSafeInteger(body.base_version)) {
      throw bad('invalid_wrapped_key');
    }
    await assertStepUp(req, body, 'keys_restore');
    const out = await withTx(async (client) => {
      await client.query('SELECT id FROM sync_accounts WHERE id = $1 FOR UPDATE',
        [req.syncAuth.accountId]);
      const current = await client.query(
        `SELECT version FROM sync_wrapped_keys
         WHERE account_id = $1 AND method = $2 FOR UPDATE`,
        [req.syncAuth.accountId, body.method]);
      const currentVersion = current.rows[0] ? Number(current.rows[0].version) : 0;
      if (currentVersion !== body.base_version) {
        throw new SyncError(409, 'version_conflict', {
          conflicts: [{ method: body.method, current_version: currentVersion }],
        });
      }
      const history = await client.query(
        `SELECT wrapped_key, kdf_params, stale FROM sync_wrapped_key_history
         WHERE account_id = $1 AND method = $2 AND version = $3
         ORDER BY archived_at DESC LIMIT 1`,
        [req.syncAuth.accountId, body.method, body.history_version]);
      if (!history.rows[0]) throw new SyncError(404, 'key_history_not_found');
      await archiveWrappedKey(client, req.syncAuth.accountId, body.method);
      const version = currentVersion + 1;
      await client.query(
        `INSERT INTO sync_wrapped_keys
           (account_id, method, wrapped_key, kdf_params, version, stale, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (account_id, method) DO UPDATE SET
           wrapped_key = EXCLUDED.wrapped_key,
           kdf_params = EXCLUDED.kdf_params,
           version = EXCLUDED.version, stale = EXCLUDED.stale,
           updated_at = EXCLUDED.updated_at`,
        [req.syncAuth.accountId, body.method, history.rows[0].wrapped_key,
          history.rows[0].kdf_params, version,
          Boolean(history.rows[0].stale), nowIso(now())]);
      await audit(client, req.syncAuth.accountId, 'wrapped_key_restored');
      return { method: body.method, version };
    });
    res.json({ ok: true, keys: [out] });
  }

  async function handleListSessions(req, res) {
    const found = await pool.query(
      `SELECT s.id, s.device_id, s.created_at, s.last_used_at, s.auth_time,
              s.absolute_expires_at, s.refresh_expires_at,
              d.name AS device_name, d.platform AS device_platform
       FROM sync_sessions s JOIN sync_devices d ON d.id = s.device_id
       WHERE s.account_id = $1 ORDER BY s.created_at`,
      [req.syncAuth.accountId]);
    res.json({
      sessions: found.rows.map((r) => ({
        session_id: r.id,
        device_id: r.device_id,
        device_name: r.device_name,
        device_platform: r.device_platform,
        created_at: nowIso(toMs(r.created_at)),
        last_used_at: nowIso(toMs(r.last_used_at)),
        auth_time: r.auth_time ? nowIso(toMs(r.auth_time)) : null,
        refresh_expires_at: nowIso(toMs(r.refresh_expires_at)),
        absolute_expires_at: r.absolute_expires_at
          ? nowIso(toMs(r.absolute_expires_at)) : null,
        current: r.id === req.syncAuth.sessionId,
      })),
    });
  }

  async function handleRevokeSession(req, res) {
    const id = String(req.params.id || '').toLowerCase();
    if (!UUID_RE.test(id)) throw bad('invalid_session_id');
    if (id !== req.syncAuth.sessionId) {
      await assertStepUp(req, isPlainObject(req.body) ? req.body : {},
        'sessions_revoke');
    }
    const upd = await pool.query(
      'DELETE FROM sync_sessions WHERE id = $1 AND account_id = $2',
      [id, req.syncAuth.accountId]);
    if (!upd.rowCount) throw new SyncError(404, 'session_not_found');
    await audit(pool, req.syncAuth.accountId, 'session_revoked');
    res.json({ ok: true, session_id: id, revoked: true });
  }

  async function handleRevokeOtherSessions(req, res) {
    await assertStepUp(req, isPlainObject(req.body) ? req.body : {},
      'sessions_revoke');
    const upd = await pool.query(
      'DELETE FROM sync_sessions WHERE account_id = $1 AND id <> $2',
      [req.syncAuth.accountId, req.syncAuth.sessionId]);
    await audit(pool, req.syncAuth.accountId, 'other_sessions_revoked');
    res.json({ ok: true, revoked: upd.rowCount || 0 });
  }

  async function handleLogoutAll(req, res) {
    await assertStepUp(req, isPlainObject(req.body) ? req.body : {},
      'logout_all');
    await pool.query('DELETE FROM sync_sessions WHERE account_id = $1',
      [req.syncAuth.accountId]);
    await audit(pool, req.syncAuth.accountId, 'logout_all');
    res.status(204).end();
  }

  // Email change: step-up + confirmation token to the NEW
  // address. The old address keeps working until confirmation;
  // confirming revokes every session (the identity changed).
  async function handleEmailChange(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const newEmail = normalizeEmail(body.new_email);
    if (!newEmail) throw bad('invalid_email');
    if (newEmail === req.syncAuth.email) throw bad('email_unchanged');
    await assertStepUp(req, body, 'email_change');
    const taken = await accountByEmail(newEmail);
    if (taken) throw new SyncError(409, 'email_unavailable');
    await pool.query(
      'UPDATE sync_accounts SET pending_email = $1 WHERE id = $2',
      [newEmail, req.syncAuth.accountId]);
    await issueEmailToken(req.syncAuth.accountId, newEmail,
      'email_change', 3600 * 1000);
    await audit(pool, req.syncAuth.accountId, 'email_change_requested');
    res.status(202).json({ ok: true, pending_email: newEmail });
  }

  async function handleEmailChangeConfirm(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    if (typeof body.token !== 'string' || body.token.length > 200) {
      throw new SyncError(400, 'invalid_token');
    }
    const found = await pool.query(
      `SELECT t.id, t.account_id, t.expires_at, t.used_at, a.pending_email, a.email
       FROM sync_email_tokens t
       JOIN sync_accounts a ON a.id = t.account_id
       WHERE t.token_hash = $1 AND t.kind = 'email_change'`,
      [sha256Hex(body.token)]);
    const row = found.rows[0];
    if (!row || row.used_at || toMs(row.expires_at) <= now()
        || !row.pending_email) {
      throw new SyncError(400, 'invalid_token');
    }
    try {
      await withTx(async (client) => {
        const upd = await client.query(
          `UPDATE sync_email_tokens SET used_at = $1
           WHERE id = $2 AND used_at IS NULL`, [nowIso(now()), row.id]);
        if (!upd.rowCount) throw new SyncError(400, 'invalid_token');
        await client.query(
          `UPDATE sync_accounts SET email = $1, pending_email = NULL,
             email_verified_at = $2 WHERE id = $3`,
          [row.pending_email, nowIso(now()), row.account_id]);
        await client.query('DELETE FROM sync_sessions WHERE account_id = $1',
          [row.account_id]);
        await audit(client, row.account_id, 'email_changed');
      });
    } catch (e) {
      if (e && e.code === '23505') {
        await pool.query(
          'UPDATE sync_accounts SET pending_email = NULL WHERE id = $1',
          [row.account_id]).catch(() => { });
        throw new SyncError(409, 'email_unavailable');
      }
      throw e;
    }
    notifySecurityEvent('email_changed', row.email);
    res.json({ ok: true, email: row.pending_email, email_verified: true });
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
    // Export contains every wrapped key + ciphertext: step-up.
    await assertStepUp(req, {}, 'export');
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
        auth_version: req.syncAuth.authVersion,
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
    if (body.confirm !== 'DELETE') throw bad('confirmation_required');
    const account = await accountById(pool, req.syncAuth.accountId);
    if (!account || !(await verifyCredential(account, body))) {
      throw new SyncError(401, 'invalid_credentials');
    }
    notifySecurityEvent('account_deleted', account.email);
    await withTx(async (client) => {
      // Audit rows go too: deletion means deletion. Everything
      // else (devices, sessions, keys, key history, records,
      // tokens, pairing) cascades from the account row.
      await client.query('DELETE FROM sync_audit WHERE account_id = $1',
        [req.syncAuth.accountId]);
      await client.query('DELETE FROM sync_accounts WHERE id = $1',
        [req.syncAuth.accountId]);
    });
    res.status(204).end();
  }

  async function handleChangePassword(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const credential = parseNewCredential(body, { passwordField: 'new_password' });
    if (!credential) throw bad('invalid_password');
    const keys = parseWrappedKeysField(body);
    const account = await accountById(pool, req.syncAuth.accountId);
    if (!account) throw new SyncError(401, 'unauthorized');
    if ((Number(account.auth_version) || 1) === 2 && credential.version !== 2) {
      throw new SyncError(400, 'auth_v2_required');
    }
    if (credential.version === 1 && requireAuthV2()) {
      throw new SyncError(400, 'auth_v2_required');
    }
    if (!(await verifyCredential(account, body))) {
      throw new SyncError(401, 'invalid_credentials');
    }
    const newHash = await hashPassword(credential.secret, scryptParams);
    const tokens = await withTx(async (client) => {
      await client.query('SELECT id FROM sync_accounts WHERE id = $1 FOR UPDATE',
        [req.syncAuth.accountId]);
      await client.query(
        `UPDATE sync_accounts SET password_hash = $1, auth_version = $2,
           auth_salt = $3, auth_kdf_params = $4, failed_logins = 0,
           locked_until = NULL WHERE id = $5`,
        [newHash, credential.version, credential.authSalt,
          JSON.stringify(credential.authKdfParams), req.syncAuth.accountId]);
      if (keys.length) await upsertWrappedKeys(client, req.syncAuth.accountId, keys);
      else {
        await client.query(
          `UPDATE sync_wrapped_keys SET stale = true
           WHERE account_id = $1 AND method = 'password'`,
          [req.syncAuth.accountId]);
      }
      // Other sessions die; the current one rotates its tokens
      // so a stolen pair cannot ride the password change.
      await client.query(
        'DELETE FROM sync_sessions WHERE account_id = $1 AND id <> $2',
        [req.syncAuth.accountId, req.syncAuth.sessionId]);
      const rotated = await rotateSessionTokens(client, req.syncAuth.sessionId,
        { authTimeMs: now() });
      await audit(client, req.syncAuth.accountId, 'password_changed');
      return rotated;
    });
    notifySecurityEvent('password_changed', account.email);
    res.json({
      ok: true, auth_version: credential.version,
      ...(credential.version === 2 ? {
        auth_salt: credential.authSalt,
        auth_kdf_params: credential.authKdfParams,
      } : {}),
      ...tokens,
    });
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
    const credential = parseNewCredential(body, { passwordField: 'new_password' });
    if (!email || !credential) throw bad('invalid_request');
    const keys = parseWrappedKeysField(body);
    // Version compatibility is checked BEFORE consuming the
    // token, so a legacy-shaped request cannot burn it.
    const existing = await accountByEmail(email);
    if (existing && (Number(existing.auth_version) || 1) === 2
        && credential.version !== 2) {
      throw new SyncError(400, 'auth_v2_required');
    }
    if (credential.version === 1 && requireAuthV2()) {
      throw new SyncError(400, 'auth_v2_required');
    }
    const accountId = await consumeEmailToken(email, body.token, 'password_reset');
    if (!accountId) throw new SyncError(400, 'invalid_token');
    const newHash = await hashPassword(credential.secret, scryptParams);
    await withTx(async (client) => {
      await client.query('SELECT id FROM sync_accounts WHERE id = $1 FOR UPDATE',
        [accountId]);
      await client.query(
        `UPDATE sync_accounts SET password_hash = $1, auth_version = $2,
           auth_salt = $3, auth_kdf_params = $4, failed_logins = 0,
           locked_until = NULL WHERE id = $5`,
        [newHash, credential.version, credential.authSalt,
          JSON.stringify(credential.authKdfParams), accountId]);
      if (keys.length) {
        // Client unlocked via recovery and re-wrapped in the
        // same call: the password wrap is fresh, not stale.
        await upsertWrappedKeys(client, accountId, keys);
      } else {
        // The password-wrapped master key no longer matches the
        // login password. Mark it stale: the app must re-wrap
        // (unlocked via recovery key) after next login. Reset
        // alone never recovers encrypted data.
        await client.query(
          `UPDATE sync_wrapped_keys SET stale = true
           WHERE account_id = $1 AND method = 'password'`, [accountId]);
      }
      await client.query('DELETE FROM sync_sessions WHERE account_id = $1',
        [accountId]);
      await audit(client, accountId, 'password_reset');
    });
    notifySecurityEvent('password_reset', email);
    res.json({ ok: true, auth_version: credential.version });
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
    const stepUpAcct = acctLimiter(20, 3600 * 1000);
    const pairingStartIp = ipLimiter(10, 3600 * 1000);

    app.use('/api/sync', (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      next();
    });
    app.get('/api/sync/status', requireEnabled, (req, res) => {
      res.json({
        enabled: true,
        version: 2,
        collections: SYNC_COLLECTIONS,
        key_methods: SYNC_KEY_METHODS,
        auth: {
          versions: requireAuthV2() ? [2] : [1, 2],
          preferred: 2,
          kdf: 'pbkdf2-hmac-sha256',
          domain: AUTH_V2_DOMAIN,
          min_iterations: AUTH_V2_MIN_ITERATIONS,
          params_endpoint: '/api/sync/auth/params',
          step_up_endpoint: '/api/sync/auth/step-up',
          step_up_purposes: SYNC_STEP_UP_PURPOSES,
        },
        pairing: requirePairingV2() ? 'qr-v2' : 'qr-v2-or-v1',
        device_passkey: true,
        registration_open: registrationOpen(),
        email_verification_required: requireVerified(),
        session_absolute_days: Math.round(sessionAbsoluteMs() / 86400000),
        quotas: quotasJson(),
      });
    });
    app.post('/api/sync/register', requireEnabled, registerIp, wrap(handleRegister));
    app.post('/api/sync/login', requireEnabled, authIp, wrap(handleLogin));
    app.post('/api/sync/auth/params', requireEnabled, authIp, wrap(handleAuthParams));
    app.post('/api/sync/auth/step-up', requireEnabled, requireAuth, stepUpAcct,
      wrap(handleStepUp));
    app.post('/api/sync/auth/upgrade', requireEnabled, requireAuth, sensitiveAcct,
      wrap(handleAuthUpgrade));
    app.post('/api/sync/pairing/start', requireEnabled, pairingStartIp, wrap(handlePairingStart));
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
    app.post('/api/sync/logout-all', requireEnabled, requireAuth, sensitiveAcct,
      wrap(handleLogoutAll));
    app.post('/api/sync/email/change', requireEnabled, requireAuth, sensitiveAcct,
      wrap(handleEmailChange));
    app.post('/api/sync/email/change/confirm', requireEnabled, authIp,
      wrap(handleEmailChangeConfirm));
    app.get('/api/sync/sessions', requireEnabled, requireAuth, readAcct,
      wrap(handleListSessions));
    app.post('/api/sync/sessions/revoke-others', requireEnabled, requireAuth,
      sensitiveAcct, wrap(handleRevokeOtherSessions));
    app.delete('/api/sync/sessions/:id', requireEnabled, requireAuth,
      sensitiveAcct, wrap(handleRevokeSession));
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
    app.get('/api/sync/keys/history', requireEnabled, requireAuth,
      requireVerifiedIfConfigured, sensitiveAcct,
      wrap(handleListKeyHistory));
    app.post('/api/sync/keys/restore', requireEnabled, requireAuth,
      requireVerifiedIfConfigured, sensitiveAcct,
      wrap(handleRestoreKey));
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
    _internals: { handleRegister, handleLogin, handleRefresh, handleBatch,
      runCleanup: () => (cleanupRun ? cleanupRun() : Promise.resolve()) },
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
