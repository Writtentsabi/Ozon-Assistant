// Persistent document store for the Zen server (audit package C,
// 2026-12-31). One abstraction for every piece of server state
// that must survive a redeploy: Zen Pro entitlements/revocations/
// quota usage (zen-pro.js), Zen chat history, Telegram chat
// history and the update-notifier state (server.js).
//
// Backends, in order:
//  1. Postgres, when DATABASE_URL is set AND the `pg` package is
//     installed. `pg` is loaded with a dynamic import on purpose:
//     it is NOT a hard dependency of this codebase, so a deploy
//     without it (or without DATABASE_URL) behaves exactly like
//     before instead of crashing at boot. To enable Postgres:
//     add "pg" to package.json dependencies (npm install pg, so
//     the lockfile updates too), then set DATABASE_URL on Render
//     to the connection string the database provider gives you.
//     The table (zen_kv) is created automatically; existing file
//     data is migrated up on first boot. No other env var needed.
//     Optional: ZEN_DB_SSL=verify|insecure|disable (default:
//     TLS with certificate verification for remote hosts, off
//     for localhost. `insecure` = encrypted but unverified, only
//     if your provider cannot present a verifiable cert.
//     `disable`/sslmode=disable on a remote host is refused
//     unless ZEN_DB_ALLOW_PLAINTEXT=true is also set.)
//  2. Atomic JSON files (the previous behaviour, hardened):
//     tmp+rename writes with fsync, a .bak of the last good
//     state, a checksum envelope, corrupt files quarantined
//     (last 3 kept) and recovered from .bak. On Render's free
//     tier this disk is EPHEMERAL: it survives restarts of the
//     same instance, not redeploys. That is the whole reason the
//     Postgres backend exists; without it, revocations/quota/
//     chat history reset on every deploy (entitlements re-verify
//     from Play, so nobody is locked out - quota just resets).
//
// Model: single process (Render free = one instance), in-memory
// copy authoritative for reads so the sync quota/entitlement
// gates keep working unchanged; every save writes the file
// mirror synchronously and queues a coalesced, retried upsert
// to Postgres. Whole-document last-writer-wins: during the brief
// deploy overlap two instances can each hold a copy and the
// later save wins (saved_at guard stops an older copy from
// overwriting a newer row, but a quota increment can still be
// lost). Acceptable at this scale; the row-level migration path
// (zen_usage / zen_entitlements / zen_revoked tables with atomic
// increments) is the documented next step if Zen Pro traffic
// ever makes that matter. Nothing here ever throws into a
// request path: persistence failures log and fall back, they do
// not lock the browser.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const MAX_DOC_BYTES = Number(process.env.ZEN_STORE_MAX_BYTES || 16 * 1024 * 1024);
const CORRUPT_KEEP = 3;
const INIT_TIMEOUT_MS = 15000;
const RETRY_INIT_MS = 5 * 60 * 1000;

const docs = new Map(); // name -> doc record
let backend = 'file'; // 'file' | 'postgres'
let pool = null;
let initPromise = null;
let initGeneration = 0;
let initPermanentFailure = false;
let retryTimer = null;
let lastWriteAt = 0;
let lastError = '';
let pgLoader = () => import('pg');

// Never log a connection string: strip anything URL-shaped with
// credentials out of error messages before they reach the logs.
function safeError(e) {
  return String(e?.message || e || 'unknown error')
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgres://<redacted>')
    .slice(0, 300);
}
const checksum = (data) => crypto.createHash('sha256')
  .update(JSON.stringify(data)).digest('hex');
// M6: if ZEN_STORE_HMAC_SECRET is set, envelopes are HMAC-SHA256
// signed (tamper-evident against someone who can rewrite the
// file but does not know the secret). Legacy plain-checksum
// envelopes are still read once and rewritten signed, unless
// ZEN_STORE_REQUIRE_HMAC=true.
const hmacChecksum = (data) => {
  const secret = process.env.ZEN_STORE_HMAC_SECRET || '';
  return secret ? crypto.createHmac('sha256', secret)
    .update(JSON.stringify(data)).digest('hex') : null;
};
// Optional encryption at rest for the file mirror (chat history
// is plaintext otherwise, M3): ZEN_STORE_ENCRYPTION_KEY = 32-byte
// hex or base64 key the owner sets himself. AES-256-GCM envelope.
// Postgres rows and owner export remain plaintext JSON - treat
// both as sensitive; this protects the on-disk file only.
function storeEncryptionKey() {
  const raw = (process.env.ZEN_STORE_ENCRYPTION_KEY || '').trim();
  if (!raw) return null;
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex')
    : Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    throw new Error('ZEN_STORE_ENCRYPTION_KEY must be 32 bytes (hex or base64)');
  }
  return key;
}
function encryptData(data) {
  const key = storeEncryptionKey();
  if (!key) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return { alg: 'aes-256-gcm', iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}
function decryptData(enc) {
  const key = storeEncryptionKey();
  if (!key) throw new Error('store file is encrypted but ZEN_STORE_ENCRYPTION_KEY is not set');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key,
    Buffer.from(enc.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(enc.tag, 'base64'));
  return JSON.parse(Buffer.concat([
    decipher.update(Buffer.from(enc.ct, 'base64')), decipher.final(),
  ]).toString('utf8'));
}
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
function stripDangerousKeys(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 12) return obj;
  if (Array.isArray(obj)) { for (const v of obj) stripDangerousKeys(v, depth + 1); return obj; }
  for (const k of Object.keys(obj)) {
    if (['__proto__', 'constructor', 'prototype'].includes(k)) delete obj[k];
    else stripDangerousKeys(obj[k], depth + 1);
  }
  return obj;
}

// ----------------------------------------------------------------
// File backend: checksum envelope {__zenStore:{v,savedAt,checksum},
// data}. Legacy bare-JSON files (everything written before this
// module) are still read, with the file mtime as savedAt.
function readDocFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const parsed = JSON.parse(raw);
  if (!isPlainObject(parsed)) throw new Error('store file is not an object');
  if (isPlainObject(parsed.__zenStore) && ('data' in parsed || 'enc' in parsed)) {
    const data = 'enc' in parsed ? decryptData(parsed.enc) : parsed.data;
    if (!isPlainObject(data)) throw new Error('store envelope data is not an object');
    const meta = parsed.__zenStore;
    if (meta.hmac) {
      const expected = hmacChecksum(data);
      if (!expected || meta.hmac.length !== expected.length
          || !crypto.timingSafeEqual(Buffer.from(meta.hmac), Buffer.from(expected))) {
        throw new Error('store HMAC mismatch');
      }
    } else if (process.env.ZEN_STORE_REQUIRE_HMAC === 'true'
        && process.env.ZEN_STORE_HMAC_SECRET) {
      throw new Error('store envelope is not HMAC-signed');
    } else if (meta.checksum && meta.checksum !== checksum(data)) {
      throw new Error('store checksum mismatch');
    }
    return { data, savedAt: Number(meta.savedAt) || 0 };
  }
  let savedAt = 0;
  try { savedAt = fs.statSync(file).mtimeMs; } catch (_) { }
  return { data: parsed, savedAt };
}
function quarantine(file) {
  try {
    fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
    const dir = path.dirname(file);
    const base = `${path.basename(file)}.corrupt-`;
    const stale = fs.readdirSync(dir)
      .filter((n) => n.startsWith(base)).sort().slice(0, -CORRUPT_KEEP);
    for (const n of stale) { try { fs.unlinkSync(path.join(dir, n)); } catch (_) { } }
  } catch (_) { }
}
let tmpCounter = 0;
function atomicWriteFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${tmpCounter += 1}`;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, text, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  try { // fsync the directory so the rename itself is durable
    const dirFd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch (_) { }
}
function writeDocFile(doc, serialized) {
  const hmac = hmacChecksum(doc.data);
  const enc = encryptData(doc.data);
  const envelope = JSON.stringify({
    __zenStore: { v: 1, savedAt: doc.savedAt, checksum: checksum(doc.data),
      ...(hmac ? { hmac } : {}), ...(enc ? { encrypted: true } : {}) },
    ...(enc ? { enc } : { data: doc.data }),
  });
  if (Buffer.byteLength(envelope) > MAX_DOC_BYTES) {
    throw new Error(`document ${doc.name} exceeds ${MAX_DOC_BYTES} bytes; not persisted`);
  }
  // M6: .bak must be the PREVIOUS good envelope, not a copy of
  // the new one, so a logically-bad (but well-formed) write can
  // be rolled back. Renaming main -> .bak is atomic and avoids
  // the old second full write+fsync on every quota hit. If the
  // new write fails, the previous main is restored.
  let rotated = false;
  try {
    if (fs.existsSync(doc.file)) {
      fs.renameSync(doc.file, `${doc.file}.bak`);
      rotated = true;
    }
    atomicWriteFile(doc.file, envelope);
  } catch (e) {
    if (rotated && !fs.existsSync(doc.file)) {
      try { fs.renameSync(`${doc.file}.bak`, doc.file); } catch (_) { }
    }
    throw e;
  }
  if (!rotated) {
    // First ever write: seed .bak with a real copy (never a
    // hardlink - in-place corruption of main would hit both).
    try { atomicWriteFile(`${doc.file}.bak`, envelope); } catch (_) { }
  }
  return serialized;
}

// ----------------------------------------------------------------
// Document registry. get() is sync (in-memory, file-loaded on
// first touch); save() persists the mutated object. Callers keep
// their existing shape: const s = doc.get(); s.x = 1; doc.save();
export function defineDoc(name, { file, defaultValue, sanitize, pgDebounceMs = 250 }) {
  if (docs.has(name)) return docs.get(name).handle;
  const doc = {
    name, file, pgDebounceMs,
    defaultValue: defaultValue || (() => ({})),
    sanitize: sanitize || ((v) => (isPlainObject(v) ? v : {})),
    data: null, savedAt: 0, loaded: false, lastPgHash: '',
    handle: null,
  };
  const loadFromFile = () => {
    for (const candidate of [doc.file, `${doc.file}.bak`]) {
      try {
        if (!fs.existsSync(candidate)) continue;
        const { data, savedAt } = readDocFile(candidate);
        doc.data = stripDangerousKeys(doc.sanitize(data));
        doc.savedAt = savedAt;
        doc.loaded = true;
        if (candidate !== doc.file) {
          console.error(`[store] ${name}: main file unusable, recovered from backup`);
          try { writeDocFile(doc); } catch (_) { } // heal the main file
        }
        return;
      } catch (e) {
        console.error(`[store] ${name}: unreadable ${path.basename(candidate)}:`, safeError(e));
        quarantine(candidate);
      }
    }
    doc.data = stripDangerousKeys(doc.sanitize(doc.defaultValue()));
    doc.savedAt = 0;
    doc.loaded = true;
  };
  doc.handle = {
    name,
    get() {
      if (!doc.loaded) loadFromFile();
      return doc.data;
    },
    save() {
      if (!doc.loaded) loadFromFile();
      doc.savedAt = Date.now();
      try {
        writeDocFile(doc);
        lastWriteAt = doc.savedAt;
      } catch (e) {
        lastError = safeError(e);
        console.error(`[store] ${name} file save:`, lastError);
      }
      queuePgWrite(doc);
    },
    replace(data) {
      doc.data = stripDangerousKeys(doc.sanitize(data));
      doc.loaded = true;
      doc.handle.save();
      return doc.data;
    },
    // Test hook / external-edit pickup: drop memory, re-read disk.
    reload() { doc.loaded = false; doc.data = null; return doc.handle.get(); },
    get savedAt() { return doc.savedAt; },
  };
  docs.set(name, doc);
  return doc.handle;
}

// ----------------------------------------------------------------
// Postgres backend: one zen_kv row per document. Writes are
// coalesced per document (latest wins), debounced per doc, and
// retried with backoff; a dead database never blocks a request.
const pgQueue = new Map(); // name -> {doc, readyAt}
let pgWriting = false;
let pgRetryTimer = null;
let pgBackoffMs = 5000;

function queuePgWrite(doc) {
  if (backend !== 'postgres' || !pool) return;
  pgQueue.set(doc.name, { doc, readyAt: Date.now() + doc.pgDebounceMs });
  schedulePgDrain(doc.pgDebounceMs);
}
function schedulePgDrain(delayMs) {
  if (pgRetryTimer) return;
  pgRetryTimer = setTimeout(() => { pgRetryTimer = null; drainPgQueue(); },
    Math.max(0, delayMs));
  pgRetryTimer.unref?.();
}
async function upsertDoc(doc) {
  const serialized = JSON.stringify(doc.data);
  const hash = checksum(doc.data);
  if (hash === doc.lastPgHash) return; // unchanged since last upsert
  if (Buffer.byteLength(serialized) > MAX_DOC_BYTES) {
    throw new Error(`document ${doc.name} exceeds ${MAX_DOC_BYTES} bytes; not persisted`);
  }
  await pool.query(
    `INSERT INTO zen_kv (key, value, saved_at)
     VALUES ($1, $2::jsonb, to_timestamp($3 / 1000.0))
     ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, saved_at = EXCLUDED.saved_at
       WHERE zen_kv.saved_at < EXCLUDED.saved_at`,
    [doc.name, serialized, doc.savedAt],
  );
  doc.lastPgHash = hash;
  lastWriteAt = Date.now();
}
async function drainPgQueue(force = false) {
  if (pgWriting || backend !== 'postgres' || !pool) return;
  pgWriting = true;
  try {
    for (const [name, entry] of [...pgQueue.entries()]) {
      if (!force && entry.readyAt > Date.now()) {
        schedulePgDrain(entry.readyAt - Date.now());
        continue;
      }
      pgQueue.delete(name);
      try {
        await upsertDoc(entry.doc);
        pgBackoffMs = 5000;
        lastError = '';
      } catch (e) {
        lastError = safeError(e);
        console.error(`[store] postgres write ${name}:`, lastError);
        pgQueue.set(name, { doc: entry.doc, readyAt: Date.now() + pgBackoffMs });
        schedulePgDrain(pgBackoffMs);
        pgBackoffMs = Math.min(pgBackoffMs * 2, 60000);
      }
    }
  } finally { pgWriting = false; }
}
// Await every queued Postgres write (shutdown + tests).
export async function flushStore() {
  for (let i = 0; i < 50 && (pgQueue.size || pgWriting); i += 1) {
    await drainPgQueue(true);
    if (pgQueue.size) await new Promise((r) => { setTimeout(r, 20); });
  }
}

function sslOption(url) {
  const mode = (process.env.ZEN_DB_SSL || '').trim().toLowerCase();
  const host = url.hostname.toLowerCase();
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (mode === 'verify' || mode === 'require') return { rejectUnauthorized: true };
  if (mode === 'insecure') return { rejectUnauthorized: false };
  if (mode === 'disable' || url.searchParams.get('sslmode') === 'disable') {
    // M7: never silently drop TLS to a remote database because a
    // copied connection string said sslmode=disable.
    if (local || process.env.ZEN_DB_ALLOW_PLAINTEXT === 'true') return false;
    throw new Error('refusing plaintext Postgres connection to a remote host '
      + '(remove sslmode=disable, or set ZEN_DB_ALLOW_PLAINTEXT=true if you really mean it)');
  }
  if (local) return false;
  return { rejectUnauthorized: true };
}

async function initPostgres(databaseUrl, generation = initGeneration) {
  let url;
  try {
    url = new URL(databaseUrl);
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('bad protocol');
  } catch (_) {
    initPermanentFailure = true;
    throw new Error('DATABASE_URL is not a valid postgres:// connection string');
  }
  let pg;
  try {
    pg = await pgLoader();
  } catch (e) {
    initPermanentFailure = true;
    throw new Error('DATABASE_URL is set but the "pg" package is not installed '
      + '(add it with: npm install pg). Falling back to file store.');
  }
  const Pool = pg.Pool || pg.default?.Pool;
  if (!Pool) {
    initPermanentFailure = true;
    throw new Error('"pg" package loaded but exposes no Pool; falling back to file store');
  }
  // We set ssl explicitly; drop sslmode/channel_binding so pg
  // version differences in parsing them cannot break the boot.
  let ssl;
  try { ssl = sslOption(url); } catch (e) { initPermanentFailure = true; throw e; }
  url.searchParams.delete('sslmode');
  url.searchParams.delete('channel_binding');
  const candidate = new Pool({
    connectionString: url.toString(),
    ssl,
    max: 2, // Render free memory; one instance, tiny write volume
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 8000,
    query_timeout: 10000,
  });
  candidate.on?.('error', (e) => {
    lastError = safeError(e);
    console.error('[store] postgres pool error:', lastError);
  });
  const stale = () => generation !== initGeneration;
  try {
    await candidate.query(
      `CREATE TABLE IF NOT EXISTS zen_kv (
         key text PRIMARY KEY,
         value jsonb NOT NULL,
         saved_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    if (stale()) throw new Error('postgres init superseded');
    pool = candidate;
    backend = 'postgres';
    // Merge each document: newer savedAt wins. A fresh deploy has
    // no file (savedAt 0) so Postgres wins; a first enablement
    // has file data and no row, so the file migrates up; a file
    // newer than the row (writes that never reached Postgres
    // before a restart on the same disk) re-seeds the row.
    for (const doc of docs.values()) {
      if (stale()) throw new Error('postgres init superseded');
      doc.handle.get(); // ensure file copy is loaded
      const res = await pool.query(
        'SELECT value, saved_at FROM zen_kv WHERE key = $1', [doc.name]);
      const row = res.rows?.[0];
      const rowSavedAt = row ? Date.parse(row.saved_at) || 0 : 0;
      if (row && rowSavedAt >= doc.savedAt) { // M7 tie: Postgres is canonical
        doc.data = stripDangerousKeys(doc.sanitize(
          typeof row.value === 'string' ? JSON.parse(row.value) : row.value));
        doc.savedAt = rowSavedAt;
        doc.lastPgHash = checksum(doc.data);
        try { writeDocFile(doc); } catch (_) { } // refresh the mirror
      } else {
        await upsertDoc(doc);
      }
    }
  } catch (e) {
    if (pool === candidate) { backend = 'file'; pool = null; }
    try { await candidate.end(); } catch (_) { }
    throw e;
  }
}

// Call once at boot, before listen. Never throws: any failure
// leaves the file backend in charge and (unless the failure is
// permanent, e.g. missing pg) retries every few minutes, so a
// database that was briefly unreachable at boot is picked up
// without a redeploy. The savedAt merge makes late pickup safe.
export function initPersistentStore(databaseUrl = process.env.DATABASE_URL) {
  if (initPromise) return initPromise;
  const generation = ++initGeneration;
  const underlying = (async () => {
    if (!databaseUrl) {
      console.log('[store] DATABASE_URL not set; using file store '
        + '(ephemeral on Render free - state resets on redeploy)');
      return storeStatus();
    }
    try {
      await initPostgres(databaseUrl, generation);
      lastError = '';
      console.log('[store] postgres backend active (zen_kv); file mirror kept');
    } catch (e) {
      if (generation === initGeneration) {
        lastError = safeError(e);
        console.error('[store] postgres unavailable, using file store:', lastError);
      }
      {
        // Also retry after a boot-timeout-staled attempt.
        if (!initPermanentFailure && !retryTimer) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            initPromise = null;
            initPersistentStore(databaseUrl);
          }, RETRY_INIT_MS);
          retryTimer.unref?.();
        }
      }
    }
    return storeStatus();
  })();
  // M7: boot waits at most INIT_TIMEOUT_MS, but the underlying
  // attempt is never abandoned-and-duplicated: on timeout its
  // generation goes stale (it aborts before merging / becoming
  // the pool, and closes its candidate), and initPromise stays
  // set until it settles, so no second pool/merge can start.
  initPromise = Promise.race([
    underlying,
    new Promise((resolve) => {
      setTimeout(() => {
        if (generation === initGeneration) initGeneration += 1; // stale it
        resolve(storeStatus());
      }, INIT_TIMEOUT_MS).unref?.();
    }),
  ]);
  underlying.finally(() => {
    // Allow a later retry once this attempt has fully settled.
    if (initPromise) initPromise = null;
  });
  return initPromise;
}

export function storeStatus() {
  return {
    backend,
    durable: backend === 'postgres',
    documents: [...docs.keys()],
    pendingWrites: pgQueue.size,
    lastWriteAt: lastWriteAt || null,
    lastError: lastError || null,
  };
}

// ----------------------------------------------------------------
// Backup / restore. Export is a plain JSON snapshot of every
// registered document (owner-only route in zen-pro.js; it
// contains chat history and hashed entitlement data, treat the
// file as sensitive). Import validates the envelope and only
// accepts registered document names, sanitized per document.
export function exportSnapshot() {
  const out = {};
  for (const doc of docs.values()) {
    out[doc.name] = {
      savedAt: doc.handle.savedAt,
      data: structuredClone(doc.handle.get()),
    };
  }
  return {
    format: 'zen-store-export', version: 1,
    exportedAt: new Date().toISOString(), backend, docs: out,
  };
}
export function importSnapshot(snapshot) {
  if (!isPlainObject(snapshot) || snapshot.format !== 'zen-store-export'
      || !isPlainObject(snapshot.docs)) {
    throw new Error('not a zen-store-export snapshot');
  }
  if (JSON.stringify(snapshot).length > MAX_DOC_BYTES * 4) {
    throw new Error('snapshot too large');
  }
  // M6: validate EVERYTHING before mutating anything, so a bad
  // document late in the snapshot cannot leave a partial import.
  const plan = [];
  for (const [name, entry] of Object.entries(snapshot.docs)) {
    const doc = docs.get(name);
    if (!doc) throw new Error(`unknown document in snapshot: ${name}`);
    const data = isPlainObject(entry) && 'data' in entry ? entry.data : entry;
    if (!isPlainObject(data)) throw new Error(`document ${name} is not an object`);
    if (JSON.stringify(data).length > MAX_DOC_BYTES) {
      throw new Error(`document ${name} is too large`);
    }
    // Sanitize a clone up-front; a throwing sanitizer aborts all.
    plan.push([doc, name, stripDangerousKeys(structuredClone(doc.sanitize(
      structuredClone(data))))]);
  }
  const imported = [];
  for (const [doc, name, data] of plan) {
    doc.handle.replace(data);
    imported.push(name);
  }
  return imported;
}

// Test hooks (node --test runs each file in its own process).
export function _setPgLoaderForTests(loader) { pgLoader = loader; }
export async function _resetStoreForTests() {
  if (retryTimer) clearTimeout(retryTimer);
  if (pgRetryTimer) clearTimeout(pgRetryTimer);
  retryTimer = null; pgRetryTimer = null;
  pgQueue.clear();
  if (pool) { try { await pool.end(); } catch (_) { } }
  pool = null; backend = 'file'; initPromise = null; initGeneration += 1;
  initPermanentFailure = false; lastError = ''; lastWriteAt = 0;
  pgLoader = () => import('pg');
  docs.clear();
}
