// Persistent store tests (audit package C). Run:
//   node --test zen-store.test.js
// Postgres is faked at the pg Pool boundary: no database, no
// network, no secrets. The fake implements exactly the three
// queries zen-store.js issues, including the saved_at guard.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as store from './zen-store.js';

let tmpDir;
const docFile = (name) => path.join(tmpDir, `${name}.json`);

class FakePool {
  static rows = new Map(); // key -> {value, savedAtMs}
  static failQueries = 0;
  static lastOpts = null;
  constructor(opts) { FakePool.lastOpts = opts; }
  on() { }
  async end() { }
  async query(sql, params = []) {
    if (FakePool.failQueries > 0) {
      FakePool.failQueries -= 1;
      throw new Error('fake postgres unavailable');
    }
    if (/CREATE TABLE/.test(sql)) return { rows: [] };
    if (/^SELECT/.test(sql.trim())) {
      const row = FakePool.rows.get(params[0]);
      return {
        rows: row
          ? [{ value: row.value, saved_at: new Date(row.savedAtMs).toISOString() }]
          : [],
      };
    }
    if (/INSERT INTO zen_kv/.test(sql)) {
      const [key, json, savedAtMs] = params;
      const existing = FakePool.rows.get(key);
      if (!existing || existing.savedAtMs <= savedAtMs) {
        FakePool.rows.set(key, { value: JSON.parse(json), savedAtMs });
      }
      return { rows: [] };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
}
const fakePgLoader = async () => ({ Pool: FakePool });

beforeEach(async () => {
  await store._resetStoreForTests();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-store-test-'));
  FakePool.rows = new Map();
  FakePool.failQueries = 0;
  FakePool.lastOpts = null;
  delete process.env.ZEN_DB_SSL;
});

test('no DATABASE_URL: file backend, envelope + .bak, reload reads back', async () => {
  const doc = store.defineDoc('zen_pro', { file: docFile('zen_pro') });
  const status = await store.initPersistentStore('');
  assert.equal(status.backend, 'file');
  assert.equal(status.durable, false);
  doc.get().usage = { '2026-12:x': { message: 3 } };
  doc.save();
  const onDisk = JSON.parse(fs.readFileSync(docFile('zen_pro'), 'utf8'));
  assert.equal(onDisk.__zenStore.v, 1);
  assert.ok(onDisk.__zenStore.checksum);
  assert.equal(onDisk.data.usage['2026-12:x'].message, 3);
  assert.ok(fs.existsSync(`${docFile('zen_pro')}.bak`));
  assert.equal(doc.reload().usage['2026-12:x'].message, 3);
});

test('legacy bare-JSON file (pre-envelope) still loads', async () => {
  fs.writeFileSync(docFile('chat_history'),
    JSON.stringify({ sess1: { title: 'hi', messages: [] } }));
  const doc = store.defineDoc('chat_history', { file: docFile('chat_history') });
  assert.equal(doc.get().sess1.title, 'hi');
  doc.save(); // rewritten as envelope
  assert.equal(JSON.parse(fs.readFileSync(docFile('chat_history'), 'utf8')).__zenStore.v, 1);
});

test('corruption: checksum tamper and garbage recover from .bak, quarantined', async () => {
  const doc = store.defineDoc('zen_pro', { file: docFile('zen_pro') });
  doc.get().revoked = { abc: 123 };
  doc.save();
  // Tamper with data but not the checksum.
  const tampered = JSON.parse(fs.readFileSync(docFile('zen_pro'), 'utf8'));
  tampered.data.revoked = {};
  fs.writeFileSync(docFile('zen_pro'), JSON.stringify(tampered));
  assert.deepEqual(doc.reload().revoked, { abc: 123 });
  assert.ok(fs.readdirSync(tmpDir).some((n) => n.includes('.corrupt-')));
  // Garbage in both main and backup: default, never a throw.
  fs.writeFileSync(docFile('zen_pro'), 'not json{{{');
  fs.writeFileSync(`${docFile('zen_pro')}.bak`, 'also not json');
  assert.deepEqual(doc.reload(), {});
});

test('quarantine keeps only the newest 3 corrupt files', async () => {
  const doc = store.defineDoc('zen_pro', { file: docFile('zen_pro') });
  doc.get().x = 1; doc.save();
  for (let i = 1; i <= 5; i += 1) {
    fs.writeFileSync(`${docFile('zen_pro')}.corrupt-${i}`, 'old');
  }
  fs.writeFileSync(docFile('zen_pro'), 'garbage');
  doc.reload();
  const corrupt = fs.readdirSync(tmpDir).filter((n) => n.includes('.corrupt-'));
  assert.equal(corrupt.length, 3);
});

test('postgres: first enablement migrates file data up; redeploy reads it back', async () => {
  store._setPgLoaderForTests(fakePgLoader);
  const doc = store.defineDoc('zen_pro', { file: docFile('zen_pro') });
  doc.get().revoked = { deadbeef: 999 };
  doc.save(); // file only, before DATABASE_URL exists
  const status = await store.initPersistentStore(
    'postgres://user:pass@db.example.com:5432/zen?sslmode=require&channel_binding=require');
  assert.equal(status.backend, 'postgres');
  assert.equal(status.durable, true);
  assert.deepEqual(FakePool.rows.get('zen_pro').value.revoked, { deadbeef: 999 });
  // sslmode/channel_binding stripped, TLS required for remote host.
  assert.ok(!FakePool.lastOpts.connectionString.includes('sslmode'));
  assert.ok(!FakePool.lastOpts.connectionString.includes('channel_binding'));
  assert.deepEqual(FakePool.lastOpts.ssl, { rejectUnauthorized: true }); // M7 verified TLS by default

  // Simulate redeploy: fresh registry, empty ephemeral disk,
  // same database rows.
  await store._resetStoreForTests();
  store._setPgLoaderForTests(fakePgLoader);
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-store-test2-'));
  const doc2 = store.defineDoc('zen_pro', { file: path.join(tmp2, 'zen_pro.json') });
  await store.initPersistentStore('postgres://user:pass@db.example.com/zen');
  assert.deepEqual(doc2.get().revoked, { deadbeef: 999 });
});

test('postgres: newer side wins the merge in both directions', async () => {
  store._setPgLoaderForTests(fakePgLoader);
  // Row newer than file -> row wins.
  FakePool.rows.set('zen_pro', {
    value: { revoked: { fromDb: 1 } }, savedAtMs: Date.now() + 60000,
  });
  const doc = store.defineDoc('zen_pro', { file: docFile('zen_pro') });
  doc.get().revoked = { fromFile: 2 };
  doc.save();
  await store.initPersistentStore('postgres://u:p@db.example.com/zen');
  assert.deepEqual(doc.get().revoked, { fromDb: 1 });

  // File newer than row (writes that never reached the DB) ->
  // file wins and re-seeds the row.
  await store._resetStoreForTests();
  store._setPgLoaderForTests(fakePgLoader);
  FakePool.rows.set('zen_pro', {
    value: { revoked: { stale: 1 } }, savedAtMs: Date.now() - 60000,
  });
  const doc2 = store.defineDoc('zen_pro', { file: docFile('zen_pro2') });
  doc2.get().revoked = { fresh: 2 };
  doc2.save();
  await store.initPersistentStore('postgres://u:p@db.example.com/zen');
  assert.deepEqual(doc2.get().revoked, { fresh: 2 });
  assert.deepEqual(FakePool.rows.get('zen_pro').value.revoked, { fresh: 2 });
});

test('postgres: write-through retries transient failures, flush drains', async () => {
  store._setPgLoaderForTests(fakePgLoader);
  const doc = store.defineDoc('zen_pro',
    { file: docFile('zen_pro'), pgDebounceMs: 0 });
  await store.initPersistentStore('postgres://u:p@db.example.com/zen');
  FakePool.failQueries = 2;
  doc.get().usage = { '2026-12:x': { message: 1 } };
  doc.save();
  await store.flushStore();
  assert.equal(FakePool.rows.get('zen_pro').value.usage['2026-12:x'].message, 1);
  assert.equal(store.storeStatus().pendingWrites, 0);
});

test('DATABASE_URL set but pg missing / invalid / DB down: file fallback, no throw', async () => {
  const doc = store.defineDoc('zen_pro', { file: docFile('zen_pro') });
  store._setPgLoaderForTests(async () => {
    const e = new Error("Cannot find package 'pg'");
    e.code = 'ERR_MODULE_NOT_FOUND';
    throw e;
  });
  let status = await store.initPersistentStore('postgres://u:p@db.example.com/zen');
  assert.equal(status.backend, 'file');
  assert.match(status.lastError, /npm install pg/);
  doc.get().x = 1; doc.save(); // still fully functional
  assert.equal(doc.reload().x, 1);

  await store._resetStoreForTests();
  store.defineDoc('zen_pro', { file: docFile('zen_pro') });
  status = await store.initPersistentStore('not-a-url');
  assert.equal(status.backend, 'file');

  await store._resetStoreForTests();
  store._setPgLoaderForTests(fakePgLoader);
  store.defineDoc('zen_pro', { file: docFile('zen_pro') });
  FakePool.failQueries = 100; // database unreachable at boot
  status = await store.initPersistentStore('postgres://u:p@db.example.com/zen');
  assert.equal(status.backend, 'file');
  assert.equal(status.durable, false);
});

test('localhost DATABASE_URL does not force TLS', async () => {
  store._setPgLoaderForTests(fakePgLoader);
  store.defineDoc('zen_pro', { file: docFile('zen_pro') });
  await store.initPersistentStore('postgres://u:p@localhost:5432/zen');
  assert.equal(FakePool.lastOpts.ssl, false);
});

test('export/import roundtrip; unknown docs and bad envelopes rejected', async () => {
  const a = store.defineDoc('zen_pro', { file: docFile('zen_pro') });
  const b = store.defineDoc('chat_history', { file: docFile('chat_history') });
  a.get().revoked = { abc: 1 }; a.save();
  b.get().sess = { title: 't', messages: [] }; b.save();
  const snapshot = store.exportSnapshot();
  assert.equal(snapshot.format, 'zen-store-export');
  assert.deepEqual(snapshot.docs.zen_pro.data.revoked, { abc: 1 });

  a.replace({}); b.replace({});
  assert.deepEqual(store.importSnapshot(snapshot).sort(),
    ['chat_history', 'zen_pro']);
  assert.deepEqual(a.get().revoked, { abc: 1 });
  assert.equal(b.get().sess.title, 't');

  assert.throws(() => store.importSnapshot({ format: 'nope', docs: {} }));
  assert.throws(() => store.importSnapshot({
    format: 'zen-store-export', docs: { evil: { data: {} } },
  }), /unknown document/);
  // Prototype-pollution keys are stripped on import.
  store.importSnapshot({
    format: 'zen-store-export',
    docs: { zen_pro: { data: JSON.parse('{"__proto__":{"polluted":1},"revoked":{}}') } },
  });
  assert.equal({}.polluted, undefined);
  assert.deepEqual(a.get().revoked, {});
});

test('M6: .bak holds the PREVIOUS good envelope, not the new one', async () => {
  const doc = store.defineDoc('zen_pro', { file: docFile('zen_pro') });
  doc.get().revoked = { first: 1 }; doc.save();
  doc.get().revoked = { second: 2 }; doc.save();
  const bak = JSON.parse(fs.readFileSync(`${docFile('zen_pro')}.bak`, 'utf8'));
  assert.deepEqual(bak.data.revoked, { first: 1 });
  const main = JSON.parse(fs.readFileSync(docFile('zen_pro'), 'utf8'));
  assert.deepEqual(main.data.revoked, { second: 2 });
});

test('M6: import is atomic - a bad doc leaves everything untouched', async () => {
  const a = store.defineDoc('zen_pro', { file: docFile('zen_pro') });
  a.get().revoked = { keep: 1 }; a.save();
  assert.throws(() => store.importSnapshot({
    format: 'zen-store-export',
    docs: { zen_pro: { data: { revoked: { changed: 1 } } },
            evil: { data: {} } },
  }), /unknown document/);
  assert.deepEqual(a.get().revoked, { keep: 1 });
});

test('M7: sslmode=disable to a remote host is refused', async () => {
  store._setPgLoaderForTests(fakePgLoader);
  store.defineDoc('zen_pro', { file: docFile('zen_pro') });
  const status = await store.initPersistentStore(
    'postgres://u:p@db.example.com/zen?sslmode=disable');
  assert.equal(status.backend, 'file');
  assert.match(status.lastError, /plaintext/);
});

test('M6/M3: HMAC-signed + encrypted envelope round-trips', async () => {
  process.env.ZEN_STORE_HMAC_SECRET = 'test-hmac-secret';
  process.env.ZEN_STORE_ENCRYPTION_KEY = 'a'.repeat(64);
  try {
    const doc = store.defineDoc('zen_pro', { file: docFile('zen_pro') });
    doc.get().revoked = { secretish: 1 }; doc.save();
    const raw = fs.readFileSync(docFile('zen_pro'), 'utf8');
    assert.ok(!raw.includes('secretish'), 'plaintext must not be on disk');
    assert.ok(JSON.parse(raw).__zenStore.hmac);
    assert.deepEqual(doc.reload().revoked, { secretish: 1 });
    // Tampered ciphertext is rejected and .bak recovers.
    const tampered = JSON.parse(raw);
    tampered.enc.ct = Buffer.from('garbagegarbage').toString('base64');
    fs.writeFileSync(docFile('zen_pro'), JSON.stringify(tampered));
    assert.deepEqual(doc.reload().revoked, { secretish: 1 });
  } finally {
    delete process.env.ZEN_STORE_HMAC_SECRET;
    delete process.env.ZEN_STORE_ENCRYPTION_KEY;
  }
});

test('audit 203: encrypted envelope is AAD-bound to its document, file is 0o600', async () => {
  process.env.ZEN_STORE_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  try {
    const a = store.defineDoc('doc_a', { file: docFile('doc_a.json') });
    const b = store.defineDoc('doc_b', { file: docFile('doc_b.json') });
    a.replace({ secret: 'alpha' });
    b.replace({ secret: 'beta' });
    assert.equal(fs.statSync(docFile('doc_a.json')).mode & 0o777, 0o600);
    // Swap the encrypted envelopes: AAD must reject both.
    const envA = fs.readFileSync(docFile('doc_a.json'), 'utf8');
    const envB = fs.readFileSync(docFile('doc_b.json'), 'utf8');
    fs.writeFileSync(docFile('doc_a.json'), envB);
    fs.writeFileSync(docFile('doc_b.json'), envA);
    fs.rmSync(`${docFile('doc_a.json')}.bak`, { force: true });
    fs.rmSync(`${docFile('doc_b.json')}.bak`, { force: true });
    assert.deepEqual(a.reload(), {});
    assert.deepEqual(b.reload(), {});
    assert.ok(a.loadError, 'swapped envelope preserved, not reset silently');
  } finally {
    delete process.env.ZEN_STORE_ENCRYPTION_KEY;
  }
});
