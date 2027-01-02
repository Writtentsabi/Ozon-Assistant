# Zen server persistence

State that must survive a redeploy lives in one store
(`zen-store.js`), used by `zen-pro.js` and `server.js`:

| Document | Contents | Before |
|---|---|---|
| `zen_pro` | entitlements, revocations, monthly quota usage | `zen_pro_store.json` |
| `chat_history` | Zen chat sessions (install-bound) | `chat_history.json` |
| `telegram_chats` | Telegram conversation history | memory only (lost on restart) |
| `update_state` | update-notifier dedupe/topic state | `update_state.json` |

TTS cache stays ephemeral on purpose (regenerable).

## Backends

1. **Postgres** — when `DATABASE_URL` is set (`pg` is a normal
   pinned dependency since the 2027-01-02 audit). One
   auto-created table, `zen_kv` (one JSONB row per document).
   Existing file data migrates up on first boot; afterwards the
   file and database copies are MERGED per document (revocations
   union, usage max, sessions by newest `updatedAt`), so a stale
   instance cannot resurrect a revoked entitlement by saving
   last. Every save writes through with coalescing + retry; a
   local file mirror is still kept. With
   `ZEN_STORE_ENCRYPTION_KEY` set, the Postgres row value, the
   file mirror and the owner export are all AES-256-GCM
   encrypted; without it they are plaintext JSON.
2. **Atomic JSON files** — the fallback, and the behaviour when
   `DATABASE_URL` is absent: tmp+rename+fsync writes, `.bak` of
   the last good state, checksum envelope, corrupt files
   quarantined (newest 3 kept) and recovered from `.bak`.
   Legacy bare-JSON files from before this change still load.

**Nothing breaks if the database is missing, unreachable, or
`pg` is not installed**: the server logs why and runs on files.
On Render's free tier that disk is ephemeral — state survives
restarts of the same instance, not redeploys. Without Postgres,
a redeploy resets quota/revocations/chat history (entitlements
re-verify from Play, so paying users are not locked out; the
residual risk is a revoked token riding out its ≤7-day life).

## Enabling Postgres (owner steps, in this order)

1. Create a free Postgres (options below), ideally in an EU
   region near Render Frankfurt. Copy its connection string
   (the pooled one if offered).
2. On Render, set exactly one new env var on the web service:
   **`DATABASE_URL`** = that connection string. Redeploy.
3. Verify: `GET /api/entitlement/status` **with the owner code header** now reports
   `"store": {"backend": "postgres", "durable": true}`, and the
   boot log says `[store] postgres backend active`.

Optional env vars: `ZEN_DB_SSL=verify|insecure|disable`
(default: TLS with certificate verification for remote hosts,
off for localhost; `insecure` = encrypted but unverified, only
if the provider cannot present a verifiable cert; `disable` to
a remote host is refused unless `ZEN_DB_ALLOW_PLAINTEXT=true`),
`ZEN_STORE_MAX_BYTES` (per-document persistence cap, default
16 MiB), `ZEN_PRO_STORE_FILE` (existing override, file mirror
path for the `zen_pro` document).

## Free Postgres options (checked 2026-12-31; re-check before committing)

- **Neon (recommended)** — free plan with no expiry: 1 GB
  storage/project, 100 CU-hours/month, scale-to-zero after
  5 idle minutes (wakes in a few hundred ms), 6-hour restore
  history, 5 GB egress. Our documents are kilobytes-to-megabytes
  and writes are small, so this is comfortably enough; the
  write-through design keeps compute awake only while traffic
  flows. Pick an EU region (e.g. Frankfurt) to match Render.
- **Supabase** — 500 MB, but free projects **pause after ~1 week
  of inactivity** and need a manual dashboard restore; a paused
  database means the server silently falls back to files until
  someone notices. No automatic backups on free.
- **Render Postgres free** — simplest to create, but **expires
  30 days after creation** and is deleted after a 14-day grace
  period unless upgraded; no backups. Only useful as a trial.

Whichever provider: the connection string is a secret. It goes
only into Render's env vars — never into the repo, the app, or
chat.

## Backup / restore (owner only)

- `GET /api/entitlement/store-export` with the
  `X-Zen-Owner-Code` header (code only — the install-hash
  allowlist is not accepted here) returns a snapshot of every
  document plus backend status, `Cache-Control: no-store`.
  Encrypted when `ZEN_STORE_ENCRYPTION_KEY` is set; otherwise
  plain JSON containing chat history — treat it as sensitive.
- `POST /api/entitlement/store-import` with the same header and
  a snapshot as the body restores it (registered documents
  only, deep-sanitized, all-or-nothing; a save failure is
  reported, not hidden).
- Both are rate-limited and feed the owner-code oracle guard;
  non-owners get 403.

## Known limits / next step

- Single instance assumed (Render free). Documents merge on
  the Postgres write path (see above), so deploy overlap no
  longer resurrects revocations; a quota increment can still be
  under-counted by the max-merge. If Zen Pro traffic grows,
  migrate `zen_pro` to row-level tables (`zen_usage` with
  atomic increments, `zen_entitlements`, `zen_revoked`) behind
  the same `defineDoc` call sites.
- Retention: server chat history 30 days
  (`ZEN_HISTORY_TTL_DAYS`), Telegram history 30 days
  (`ZEN_TELEGRAM_HISTORY_TTL_DAYS`); header-less chats are not
  persisted at all.
- Losing `ZEN_STORE_ENCRYPTION_KEY` / `ZEN_STORE_HMAC_SECRET`
  does not reset the store: unreadable files are preserved
  byte-for-byte, saves for that document are refused, and the
  error shows in the owner status `documentErrors`. Restore
  the correct env value and restart to recover.
- Boot waits for Postgres init up to 15 s before listening
  (then falls back to files and retries every 5 minutes).
- `SIGTERM`/`SIGINT` flush queued Postgres writes (≤5 s) before
  exit, so a deploy does not drop the last writes.
