# OxyZen Account Sync — Server Phase 1

E2E-encrypted sync for `bookmarks`, `tabs`, `settings`. The server
stores **ciphertext only**: record payloads and wrapped master keys
are opaque base64 blobs it cannot decrypt. Login password ≠
encryption key. Incognito / Tor / Reader / Zen chat data must never
be sent here; `history` and `passwords` collections do not exist yet
(404 `unknown_collection`).

## Enabling (owner steps on Render)

Sync is **off by default**. Every `/api/sync/*` route answers
`503 {"error":"sync_disabled","enabled":false}` until **all** of:

1. `DATABASE_URL` set to a Postgres connection string (same database
   as the document store is fine; sync creates its own `sync_*`
   tables). There is deliberately **no file fallback** for accounts.
2. `ZEN_SYNC_ENABLED=true`.
3. Schema init succeeded (watch logs for
   `[sync] account sync enabled (Postgres)`).

Optional env:

| Var | Effect |
|---|---|
| `ZEN_SYNC_REGISTRATION_OPEN=false` | Close sign-ups; logins keep working |
| `ZEN_SYNC_MAX_ACCOUNTS=<n>` | Hard account cap (0/unset = none) |
| `ZEN_SYNC_REQUIRE_EMAIL_VERIFICATION=true` | Data endpoints 403 until email verified |
| `ZEN_SYNC_MAIL_WEBHOOK_URL=https://…` | Receives `POST {kind, email, token, expires_at}` (`verify_email` / `password_reset`) |
| `ZEN_SYNC_MAIL_WEBHOOK_SECRET=…` | Sent as `X-Zen-Sync-Mail-Secret` header |
| `ZEN_DB_SSL`, `ZEN_DB_ALLOW_PLAINTEXT` | Same Postgres TLS rules as zen-store |

Before public rollout: configure the mail webhook + require email
verification, and update the privacy policy / Play Data Safety.

## API contract (v1)

Base: `/api/sync`. JSON in/out, `Cache-Control: no-store`.
Errors: `{"error":"<code>", ...}` with HTTP status below.
Authenticated routes need `Authorization: Bearer <access_token>`.
Access tokens live 15 min; refresh tokens 60 days, **rotating**:
every refresh returns a new pair and invalidates the old refresh
token (60 s grace for a lost reply; reuse after that revokes the
session with `401 refresh_token_reuse`). Store refresh tokens in
KeyStore-backed storage on device; never log tokens.

### Status / auth

- `GET /status` → `200 {enabled:true, version:1, collections,
  key_methods, registration_open, email_verification_required,
  quotas}` or `503 sync_disabled`.
- `POST /register {email, password, device?:{name,platform},
  wrapped_keys?:[{method, wrapped_key, kdf_params}]}` →
  `201 {account_id, device_id, email, email_verified:false,
  access_token, refresh_token, access_expires_at,
  refresh_expires_at, wrapped_keys, quotas}`.
  Password 10–256 chars. `409 email_already_registered`,
  `403 registration_closed`, `400 invalid_email|invalid_password`.
- `POST /login {email, password, device_id?, device?}` → same shape
  as register (200). Omit `device_id` to register a new device
  (max 5 active, else `403 device_limit`); pass the stored
  `device_id` to reuse it (`403 device_revoked` if revoked — mint a
  fresh login without it). `401 invalid_credentials` (generic),
  `429 account_locked` + `retry_after_seconds` after repeated
  failures.
- `POST /refresh {refresh_token}` → `200 {account_id, device_id,
  access_token, refresh_token, access_expires_at,
  refresh_expires_at}`; `401 unauthorized|refresh_token_reuse`.
- `POST /logout {refresh_token}` or Bearer → `204`.

`wrapped_keys[]` in register/login responses:
`{method:"password"|"recovery"|"passkey", wrapped_key (base64,
opaque), kdf_params (object, KDF metadata only — never key
material), version, stale, updated_at}`. `stale:true` on the
password method means the login password was reset since wrapping:
unlock via recovery key and re-wrap.

### Account / devices / keys

- `GET /account` → `{account_id, email, email_verified, created_at,
  device_id, device_count, storage_bytes, collections:{bookmarks,
  tabs, settings} (live record counts), quotas}`.
- `GET /devices` → `{devices:[{device_id, name, platform,
  created_at, last_seen_at, revoked, current}]}`.
- `POST /devices/:id/revoke` → `{ok:true, device_id, revoked:true}`;
  kills that device's sessions. `404 device_not_found`.
- `GET /keys` → `{wrapped_keys:[…]}` (as above).
- `PUT /keys {keys:[{method, wrapped_key, kdf_params,
  base_version}]}` → `{ok:true, keys:[{method, version}]}`.
  `base_version` is the version you last saw (0 if none); mismatch
  → `409 version_conflict {conflicts:[{method, current_version}]}`,
  nothing written.
- `POST /password/change {current_password, new_password,
  wrapped_keys?}` → `{ok:true}`; other sessions revoked. Pass the
  re-wrapped password key in the same call so it never goes stale.
- `POST /password/reset-request {email}` → always `202 {ok:true}`
  (token delivered via mail webhook if configured).
- `POST /password/reset {email, token, new_password}` → `{ok:true}`;
  all sessions revoked, password wrapped key marked `stale`.
  **Reset does not recover encrypted data** — recovery key required.
- `POST /verify-email {email, token}` → `{ok:true,
  email_verified:true}`; `POST /verify-email/resend` (Bearer) → 202.
- `GET /export` → full ciphertext export
  `{format:"oxyzen-sync-export", version:1, exported_at, account,
  wrapped_keys, devices, collections:{bookmarks:[records], …}}`
  (records include tombstones). Attachment filename
  `oxyzen-sync-export.json`.
- `DELETE /account {password, confirm:"DELETE"}` → `204`; account,
  devices, sessions, keys, records and audit rows all deleted.

### Records

Collections: `bookmarks | tabs | settings` only.

- `GET /:collection?since=<cursor>&limit=<1..500>` →
  `{collection, records:[{record_id, version, ciphertext, nonce,
  deleted, device_id, seq, updated_at}], next_cursor, has_more}`.
  Delta sync: start `since=0`, then persist `next_cursor` per
  collection and page while `has_more`. Tombstones have
  `ciphertext:null, nonce:null, deleted:true` (kept 90 days).
- `POST /:collection/batch {records:[{record_id, base_version,
  ciphertext, nonce} | {record_id, base_version, deleted:true}]}`
  → `{ok:true, collection, results:[{record_id, version, seq}],
  cursor, storage_bytes, quota_bytes}`.
  - `record_id`: client-generated `[A-Za-z0-9_-]{1,128}` (UUID ok).
  - `base_version`: version you last saw, `0` for a new record.
    Any mismatch → whole batch `409 version_conflict
    {conflicts:[{record_id, current_version, deleted, updated_at}]}`,
    **nothing written** — delta-fetch, merge client-side, retry.
  - `ciphertext`: base64, 16 B–512 KB decoded; `nonce`: base64,
    12–32 B decoded. Tombstones must not carry ciphertext/nonce.
  - Limits: ≤500 records and ≤1 MB decoded ciphertext+nonce per
    batch (`413 batch_too_large`), 10 MB ciphertext per account and
    100 000 records (`413 quota_exceeded`).
  - After a batch, delta-fetch from your **previous** cursor — do
    not jump straight to the batch `cursor`, or another device's
    records written just before yours would be skipped.

### Rate limits / abuse

Per-IP: register 10/h, login+reset+verify 20/15 min, refresh+logout
120/h, reset-request 5/h. Per-account: reads 120/min, writes 60/min,
export/delete/password-change/verify-resend 5/h. `429
too_many_requests` + `Retry-After`. Progressive account lockout
after 5 failed logins (1→30 min). Passwords hashed with scrypt
(N=32768); tokens stored as SHA-256 hashes only; no plaintext
(password, token, email, ciphertext) in logs; audit table holds
event names + timestamps only.

## Tests

`node --test zen-sync.test.js` — DB tests run the real SQL against
pg-mem when installed (`npm install --no-save pg-mem`), otherwise
they skip; validation/password/flag-off tests always run.


## QR pairing (code 188)

POST /api/sync/pairing/start, /challenge (auth), /approve (auth), /poll. Ephemeral ECDH P-256, HKDF-SHA256, AES-256-GCM, five-minute expiry, one-time claim. Master key is device-to-device ciphertext; session bundle is encrypted to the new device public key.
