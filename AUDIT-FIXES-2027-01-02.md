# Server audit fixes 2027-01-02 — checklist + owner env steps

Every Server finding from `oxyzen-audit-2027-01-02.md`
(H1–H4, M1–M9, Low groups) is addressed in code below.
Items marked **owner step** need an env var / dashboard action
only the owner can do (values never in chat/repo); until then
the affected surface fails closed as noted.

## High
- H1 GitHub connector token: user-driven connector calls are
  unauthenticated now (public data only, `is:public` search,
  private-repo refusal, github.com-only URLs). `GITHUB_TOKEN`
  is used solely by the fixed `Writtentsabi/OxyZen-Releases`
  poller. Side effect: lower GitHub rate limit for connector.
- H2 Cost endpoints: weighted quotas (prompt/history/images,
  summary/TTS length, agent snapshot), input total caps,
  `maxOutputTokens` on every model call, and a global daily
  cost circuit breaker (`ZEN_GLOBAL_DAILY_COST_UNITS`, default
  20000 weighted units/day, owner exempt) that applies even
  while Zen Pro metering is off. Flag on + missing/weak
  `ZEN_PRO_SECRET` (<32 chars) now fails closed (503).
  **Owner step (unchanged):** merchant/products, then
  `ZEN_PRO_ENABLED=true` + strong `ZEN_PRO_SECRET`.
- H3 RTDN: OIDC requires BOTH `RTDN_OIDC_AUDIENCE` and
  `RTDN_OIDC_SERVICE_ACCOUNT_EMAIL`; JWKS capped; shared
  secret is header-only (`x-rtdn-secret`, ≥32 chars) — the
  `?token=` form is rejected. **Owner step:** if a push
  subscription used `?token=`, move it to the header, or set
  the two OIDC vars.
- H4 Telegram: group AI only in the configured target/allowed
  chats (no target = nowhere); DM AI only for
  `TELEGRAM_ALLOWED_USER_IDS`/env admins unless
  `TELEGRAM_ALLOW_PUBLIC_DM=true`; per-chat aggregate quota;
  channel forwards rate-limited + deduped
  (`TELEGRAM_CHANNEL_HOURLY_LIMIT`, default 20/h).
  **Owner step (do now):** set `TELEGRAM_OWNER_USER_ID` (and/or
  `TELEGRAM_ALLOWED_USER_IDS`) or DM AI stays off for everyone,
  including the owner.

## Medium
- M1 URL validation rewritten: IPv4-mapped (dotted+hex),
  NAT64, 6to4, Teredo, integer/hex/octal IPv4, discard/ORCHID/
  benchmarking ranges; search-template `%s` must be in
  path/query (never authority), no IP-literal host/port.
  No server code fetches arbitrary user URLs (connectors use
  fixed hosts), so DNS-rebinding has no server fetch surface;
  navigation URLs are validated before the app opens them.
- M2 Persistence: `pg` is a pinned dependency + lockfile;
  per-document merge on the Postgres path (revocations union,
  usage max, sessions newest) stops last-writer resurrection;
  deep sanitizers for every document; import/save failures
  surface; Postgres row + export encrypted when
  `ZEN_STORE_ENCRYPTION_KEY` is set; key/HMAC loss preserves
  files and refuses saves instead of quarantine-reset.
  **Owner step:** `DATABASE_URL` for durability (unchanged);
  optionally `ZEN_STORE_ENCRYPTION_KEY` + `ZEN_STORE_HMAC_SECRET`
  (back the key up — losing it locks the store read-only).
- M3 Quota: live counters never evicted (overflow bucket at
  admission cap); cache/no-op hits refunded (TTS, weather,
  news, connector, title, release notes); validation before
  gates (quiz/TTS/title/weather); quota file writes coalesced
  (2 s) instead of fsync-per-request; install ids stay
  bearer-ish by design, blunted by the IP ceiling.
- M4 Owner: per-IP scrypt budget (no global lockout), success
  cache TTL + env fingerprint, legacy SHA disabled once
  scrypt is set, export/import require the code itself
  (header only), `no-store` on entitlement/history/TTS.
  **Owner step (when convenient):** migrate to
  `ZEN_OWNER_CODE_SCRYPT`, remove `ZEN_OWNER_CODE_SHA256`.
- M5 Timeouts actually abort upstream model calls
  (`AbortSignal`); AI concurrency semaphore
  (`ZEN_AI_CONCURRENCY`, default 4, queue→503); strict
  limiters run before JSON parsers on expensive/webhook paths;
  per-route body caps incl. GitHub webhook 256 KB / RTDN 128 KB.
- M6 Retention: chat + Telegram history 30 days
  (`ZEN_HISTORY_TTL_DAYS` / `ZEN_TELEGRAM_HISTORY_TTL_DAYS`);
  IP-bound sessions removed (header-less chats not persisted);
  reverse-geocode/weather/location coordinates rounded to
  ~100 m; store backend in status is owner-only; wakeup
  version disclosure removed.
- M7 Webhooks: GitHub delivery-id dedupe (persisted), malformed
  payload guards, MarkdownV2 escaping, secret ≥16 chars;
  Telegram update-id dedupe and **webhook secret required**
  (`TELEGRAM_WEBHOOK_SECRET` ≥16 + re-register to
  `/api/telegram/webhook`; token-in-path only with explicit
  `TELEGRAM_ALLOW_TOKEN_PATH=true` migration escape);
  RTDN message-id dedupe persisted, voided handling kept.
  **Owner step (do now):** set `TELEGRAM_WEBHOOK_SECRET` and
  re-register, or the bot webhook stays off (poller still
  posts releases; bot commands/AI do not answer).
- M8 `/sort` probes go to the owner's DM only (refuses without
  `TELEGRAM_OWNER_USER_ID`/admin id, preflight-checked), scan
  capped (`TELEGRAM_SORT_MAX_PROBES`, default 2000 most recent).
- M9 Purchase-token rebind: cooldown 90 days, max 2 rebinds/
  rolling year, Play obfuscated-id check kept; entitlement
  payload unchanged (exp/install/token-hash, all required);
  secret-strength enforced (H2).

## Low
TTS per-install cache key (no cross-user oracle), hit refund,
in-flight dedupe, async fs, 0o700/0o600, 7-day TTL; numeric
env vars via `envNum` (NaN can no longer disable caps);
summarize output capped; weather/news keys never logged/cached
in keys, CORS only for `Origin: null` (app start page);
`TRUST_PROXY` validated (no `true`); exact dependency pins +
`package-lock.json`, version aligned 3.9.0, PERSISTENCE.md
refreshed; quiz/title/no-op/stream-truncated charges refunded.

## Remaining owner env steps, in order
1. `TELEGRAM_OWNER_USER_ID` — DM AI + `/sort` probes (now).
2. `TELEGRAM_WEBHOOK_SECRET` + re-register webhook to
   `/api/telegram/webhook` with that `secret_token` (now).
3. `GITHUB_WEBHOOK_SECRET` (≥16) same value in GitHub webhook
   settings, if not already set (poller covers releases).
4. `DATABASE_URL` — durable store (when ready).
5. Zen Pro launch: merchant/products, strong `ZEN_PRO_SECRET`
   (≥32), `ZEN_PRO_ENABLED=true`, RTDN OIDC audience+email or
   header shared secret (≥32), valid `PLAY_STORE_KEY_JSON`.
6. Optional hardening: `ZEN_OWNER_CODE_SCRYPT` migration,
   `ZEN_STORE_ENCRYPTION_KEY` + `ZEN_STORE_HMAC_SECRET`
   (with key backup), `TELEGRAM_ALLOWED_USER_IDS`.
