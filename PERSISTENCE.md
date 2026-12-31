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

1. **Postgres** — when `DATABASE_URL` is set **and** the `pg`
   package is installed. One auto-created table, `zen_kv`
   (one JSONB row per document). Existing file data migrates up
   on first boot; afterwards the newer copy (file vs database,
   by `saved_at`) wins each boot, and every save writes through
   with coalescing + retry. A local file mirror is still kept.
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

1. Add the driver in the repo and commit both files:
   `npm install pg` (updates `package.json` **and**
   `package-lock.json` — committing only `package.json` can
   break an `npm ci` build). `pg` is loaded dynamically, so
   this step alone changes nothing at runtime.
2. Create a free Postgres (options below), ideally in an EU
   region near Render Frankfurt. Copy its connection string
   (the pooled one if offered).
3. On Render, set exactly one new env var on the web service:
   **`DATABASE_URL`** = that connection string. Redeploy.
4. Verify: `GET /api/entitlement/status` now reports
   `"store": {"backend": "postgres", "durable": true}`, and the
   boot log says `[store] postgres backend active`.

Optional env vars: `ZEN_DB_SSL=disable|require|verify`
(default: TLS required for remote hosts, certificate not
verified — the standard setup for managed free Postgres; use
`verify` only if the provider's endpoint is CA-verifiable),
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
  `X-Zen-Owner-Code` header returns a JSON snapshot of every
  document plus backend status. It contains chat history and
  hashed entitlement data — treat the file as sensitive.
- `POST /api/entitlement/store-import` with the same header and
  a snapshot as the body restores it (registered documents
  only, sanitized; anything else is rejected with 400).
- Both are rate-limited and feed the owner-code oracle guard;
  non-owners get 403.

## Known limits / next step

- Single instance assumed (Render free). Whole-document
  last-writer-wins: during the brief deploy overlap, a quota
  increment or chat message from the old instance can be lost;
  the `saved_at` guard prevents an older copy overwriting a
  newer row. If Zen Pro traffic grows, migrate `zen_pro` to
  row-level tables (`zen_usage` with atomic increments,
  `zen_entitlements`, `zen_revoked`) behind the same
  `defineDoc` call sites.
- Boot waits for Postgres init up to 15 s before listening
  (then falls back to files and retries every 5 minutes).
- `SIGTERM`/`SIGINT` flush queued Postgres writes (≤5 s) before
  exit, so a deploy does not drop the last writes.
