# Server audit fixes 2027-01-01 (Part B) — owner env checklist

Code fixes are in `server.js`, `zen-pro.js`, `zen-store.js`.
These env vars must be set by the owner on Render (never in chat)
for the fail-closed pieces to keep working after deploy:

| Env var | Needed for | If unset |
|---|---|---|
| `GITHUB_WEBHOOK_SECRET` | GitHub webhook HMAC (set the same secret in the GitHub webhook settings) | Webhook route returns 503; the 30-min poller still posts releases |
| `RTDN_SHARED_SECRET` (push URL `?token=...`) **or** `RTDN_OIDC_AUDIENCE` (+ `RTDN_OIDC_SERVICE_ACCOUNT_EMAIL`) | RTDN authentication | With Zen Pro enabled, RTDN returns 401 |
| `TELEGRAM_OWNER_USER_ID` or `TELEGRAM_ADMIN_USER_IDS` | Dangerous Telegram commands in DM, quota exemption | Group admins still work in the target group |
| `TELEGRAM_ALLOWED_CHANNEL_IDS` | Channel-post forwarding to the group | No channel posts are forwarded (default deny) |
| `TELEGRAM_WEBHOOK_SECRET` | Token-free Telegram webhook at `/api/telegram/webhook` (re-register webhook with this `secret_token`) | Legacy token-in-path route stays, with a log warning |
| `TELEGRAM_ALLOWED_USER_IDS` / `TELEGRAM_ALLOWED_CHAT_IDS` | Optional stricter DM/group allowlists | DMs rate/quota limited; AI only in target group |
| `ZEN_STORE_HMAC_SECRET` | HMAC-signed store envelopes | Plain SHA-256 checksum (corruption detection only) |
| `ZEN_STORE_ENCRYPTION_KEY` | AES-256-GCM file-store encryption (32-byte hex/base64) | File store plaintext |
| `ZEN_DB_SSL=insecure` | Only if the Postgres provider cannot present a verifiable cert | TLS certificate verification on (default) |

Optional tuning: `GITHUB_WEBHOOK_REPOSITORIES`,
`TELEGRAM_DM_HOURLY_LIMIT`, `TELEGRAM_DM_DAILY_LIMIT`,
`TELEGRAM_GROUP_HOURLY_LIMIT`, `TELEGRAM_GROUP_DAILY_LIMIT`,
`TELEGRAM_YOUTUBE_DAILY_LIMIT`, `ZEN_REBIND_COOLDOWN_DAYS`,
`ZEN_MAX_USAGE_KEYS`, `TRUST_PROXY`.

Migration escapes (temporary only):
`ZEN_ALLOW_LEGACY_UNBOUND_SESSIONS=true` (old unbound chat
sessions), `ZEN_ALLOW_UNBOUND_ENTITLEMENT=true` (old unbound
entitlement tokens), `TELEGRAM_ALLOW_TOKEN_PATH=true`.

`package.json` lists only the packages the code imports
(`pg` optional). Before deploying, run `npm install` once to
generate/commit `package-lock.json`, then deploy with `npm ci`;
verify the pinned versions against the live repo first, since
this project snapshot had no manifest to copy versions from.
