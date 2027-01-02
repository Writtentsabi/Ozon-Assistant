# OxyZen Account Sync — Server protocol v2 (audit 2027-01-02/203)

E2E-encrypted sync for `bookmarks`, `tabs`, `settings`. The server
stores **ciphertext only**: record payloads and wrapped master keys
are opaque base64 blobs it cannot decrypt. Incognito / Tor / Reader /
Zen chat data must never be sent here; `history` and `passwords`
collections do not exist (404 `unknown_collection`).

## Enabling (owner steps on Render)

Sync is **off by default**. Every `/api/sync/*` route answers
`503 {"error":"sync_disabled","enabled":false}` until **all** of:

1. `DATABASE_URL` set (Postgres; deliberately **no file fallback**).
2. `ZEN_SYNC_ENABLED=true`.
3. Schema init succeeded (log: `[sync] account sync enabled (Postgres)`).
4. If `ZEN_SYNC_REQUIRE_EMAIL_VERIFICATION=true`, a valid mail webhook
   (below) — otherwise sync refuses to enable at all.

Recommended from day one (no legacy accounts to migrate):
`ZEN_SYNC_REQUIRE_AUTH_V2=true`, `ZEN_SYNC_REQUIRE_PAIRING_V2=true`,
`ZEN_SYNC_REQUIRE_EMAIL_VERIFICATION=true` + mail webhook,
`ZEN_PRIVACY_CONTACT_EMAIL=<public contact>`,
`ZEN_SYNC_ENUMERATION_SECRET=<long random>`.

| Var | Effect |
|---|---|
| `ZEN_SYNC_REGISTRATION_OPEN=false` | Close sign-ups; logins keep working |
| `ZEN_SYNC_MAX_ACCOUNTS=<n>` | Hard account cap (0/unset = none) |
| `ZEN_SYNC_REQUIRE_EMAIL_VERIFICATION=true` | Data endpoints 403 until email verified |
| `ZEN_SYNC_MAIL_WEBHOOK_URL=https://…` + `ZEN_SYNC_MAIL_WEBHOOK_SECRET` (≥16) | Signed POST `{kind,email,token,expires_at}`; kinds: `verify_email`, `password_reset`, `email_change` (token set), `password_changed`, `password_reset`, `pairing_approved`, `device_revoked`, `email_changed`, `auth_upgraded`, `account_deleted`, `account_deletion_request` (token null). Headers: `X-Zen-Sync-Mail-Secret`, `X-Zen-Sync-Timestamp`, `X-Zen-Sync-Signature: sha256=HMAC(secret,"<ts>.<raw body>")`. Plain http refused except localhost (`ZEN_SYNC_ALLOW_INSECURE_MAIL_WEBHOOK=true` overrides). Redirects refused. |
| `ZEN_SYNC_REGISTRATION_WEBHOOK_URL=https://…` + `_SECRET` (≥16) | Optional pre-registration veto: POST `{kind:"registration_check",email,device_platform}` signed the same way; must answer `200 {allow:true}`; 403 denies; any failure fails registration closed (503) |
| `ZEN_SYNC_REQUIRE_AUTH_V2=true` | Refuse legacy v1 credentials (below) |
| `ZEN_SYNC_REQUIRE_PAIRING_V2=true` | Refuse QR pairing without fingerprint |
| `ZEN_SYNC_SESSION_ABSOLUTE_DAYS=90` | Hard session lifetime (1–365) |
| `ZEN_SYNC_ENUMERATION_SECRET` | Keys fake auth-params salt for unknown emails |
| `ZEN_DB_SSL`, `ZEN_DB_ALLOW_PLAINTEXT` | Postgres TLS rules (zen-store) |

Public pages (Play): `GET /privacy`, `/privacy.json`, `/terms`,
`/account-deletion`, `POST /account-deletion/request {email}` (generic
202, forwards a signed `account_deletion_request` to the mail webhook;
deletion only after ownership verification or in-app password delete),
`/.well-known/security.txt` when a contact email is configured.

## Auth protocol v2 — domain separation (audit C1)

The password never leaves the device. Client derivations (same
PBKDF2-HMAC-SHA256 primitive as the existing `passwordKek`):

```
auth_salt   = 32 random bytes (base64 in JSON)
auth_secret = PBKDF2(password, salt="oxyzen-auth-v2\0" || auth_salt,
                     iterations>=600000, 32 bytes)   -> base64url, no padding
kek_salt    = 16-32 random bytes
KEK         = PBKDF2(password, salt="oxyzen-kek-v2\0" || kek_salt,
                     iterations>=600000, 32 bytes)
password wrap: AES-256-GCM(KEK, master_key,
               AAD="oxyzen-wrapped-key-v2:<account_id>:password")
kdf_params  = {v:2, kdf:"pbkdf2-hmac-sha256", domain:"oxyzen-kek-v2",
               iterations, salt: base64(kek_salt)}
```

Different salts **and** domain prefixes: `auth_secret` cannot unwrap
the master key, and a server/log leak of `auth_secret` + wrapped key
yields nothing. Server stores `scrypt(auth_secret)` + public
`auth_salt`/`auth_kdf_params {v:2,kdf,domain:"oxyzen-auth-v2",iterations}`.
The client may supply `account_id` (UUID) at registration so the wrap
AAD can bind to it before the account exists.

Login flow: `POST /auth/params {email}` → `{auth_version:2, auth_salt,
auth_kdf_params}` (unknown emails get a deterministic fake v2 salt, so
no enumeration; legacy accounts honestly return `{auth_version:1}`),
derive `auth_secret`, then `POST /login {email, auth_secret, …}`.
A v2 account **never** accepts the raw `password` field.

Legacy v1 (raw password, pre-203 clients) still works unless
`ZEN_SYNC_REQUIRE_AUTH_V2=true`. Migration: v1 login may include
`upgrade_auth:{auth_secret,auth_salt,auth_kdf_params}` — the account
upgrades atomically in the same login (`auth_upgraded:true`); the
client then re-wraps the password key at v2 strength via `PUT /keys`
(the fresh login counts as step-up). Authenticated alternative:
`POST /auth/upgrade {current_password, auth_secret, auth_salt,
auth_kdf_params, wrapped_keys?}` — revokes other sessions, rotates
the current session's tokens, returns the new pair.

Credential fields everywhere else:

- Register: `{email, account_id?, auth_version:2, auth_secret,
  auth_salt, auth_kdf_params, device?, wrapped_keys?}` (or legacy
  `{password}` when v1 allowed). Both present → 400.
- Password change: `{current_auth_secret, new_auth_secret,
  new_auth_salt, new_auth_kdf_params, wrapped_keys?}` (legacy
  `current_password`/`new_password` for v1). Other sessions revoked,
  current session tokens **rotate** — store the returned pair. Without
  `wrapped_keys`, the password wrap is marked `stale`.
- Password reset: `{email, token, new_auth_secret, new_auth_salt,
  new_auth_kdf_params, wrapped_keys?}`. Legacy-shaped reset on a v2
  account is refused **before** the token is consumed. All sessions
  revoked; password wrap `stale` unless re-wrapped in the same call.
  Reset never recovers encrypted data — recovery key required.
- Account delete: `{auth_secret, confirm:"DELETE"}` (legacy
  `{password, confirm:"DELETE"}`).

## Step-up (audit High)

Pairing approval, wrapped-key replace/restore, recovery-key delete,
device revoke, session revoke/revoke-others, export, email change and
logout-all require more than an access token. Any of:

1. **Fresh auth**: session password-authenticated <5 min ago
   (login/register/password-change; `step_up_fresh_until` in
   responses). Paired sessions are never fresh.
2. **Step-up token**: `POST /auth/step-up {purpose, auth_secret}`
   (legacy `{password}`) → `{step_up_token, expires_at}` — 5 min,
   single-use, bound to session+purpose. Send as body
   `step_up_token` or header `X-Zen-Step-Up` (for GET export/history).
   Purposes: `pairing_approve`, `keys_replace`, `keys_restore`,
   `recovery_delete`, `device_revoke`, `sessions_revoke`, `export`,
   `email_change`, `logout_all`.
3. **Inline proof**: `{auth_secret}` (or legacy `{password}`) in the
   sensitive request body itself.

Missing proof → `403 {error:"step_up_required", purpose,
step_up_endpoint}`; wrong proof → `401 invalid_step_up`. Five failed
proofs revoke the session. Client UX: on 403, prompt for the password,
derive `auth_secret`, retry with the step-up token.

## QR pairing v2 (audit C2)

1. New device: generate EC P-256 keypair, `fingerprint =
   hex(SHA-256(SPKI DER public key))`, `POST /pairing/start
   {public_key, public_key_fingerprint, device}` →
   `{pairing_id, pairing_secret, protocol:2, sas_code,
   qr_payload:"oxyzen-pair:v2:<id>:<secret>:<fingerprint>"}`.
   Show the QR **and** the 6-digit `sas_code`.
2. Approving device scans the QR, `POST /pairing/challenge` (auth) →
   `{public_key, public_key_fingerprint, sas_code, device_name…}`.
   **Verify** `hex(SHA-256(public_key DER))` equals the fingerprint
   from the QR, show device name + SAS, and require the user to
   confirm the SAS matches the new device's screen. A server that
   substitutes its own key fails the fingerprint check.
3. Encrypt the master key to the verified public key: ephemeral ECDH
   P-256 → HKDF-SHA256(salt=pairing_id,
   info=`oxyzen-pair-v2:<fingerprint>`) → AES-256-GCM with
   AAD=`oxyzen-pair-v2:<pairing_id>:<fingerprint>`; blob JSON
   `{v:2, fingerprint, ephemeral_public_key, nonce, ciphertext}`
   base64. `POST /pairing/approve` (auth + step-up
   `pairing_approve`) with `{pairing_id, pairing_secret,
   encrypted_master_key, confirmed_fingerprint, confirmed_sas}`.
   Mismatched fingerprint/SAS/blob → 400, nothing approved.
4. New device `POST /pairing/poll {pairing_id, pairing_secret}` →
   202 pending / 200 `{protocol:2, public_key_fingerprint,
   encrypted_master_key, encrypted_session}` (one-time claim; the
   session bundle uses the same v2 blob format). Verify the returned
   fingerprint is your own before decrypting.

5-minute expiry. v1 pairing (no fingerprint) remains only for
migration unless `ZEN_SYNC_REQUIRE_PAIRING_V2=true`.

## Sessions, devices, account

Access tokens 15 min; refresh tokens 60 days rotating (60 s grace,
reuse after grace revokes the session) **and** a hard absolute cap
(default 90 days from session creation; refresh never extends past
it; `session_absolute_expires_at` in token responses).

- `GET /account` → incl. `auth_version`, `pending_email`,
  `step_up_fresh_until`, `session_absolute_expires_at`.
- `GET /devices`, `POST /devices/:id/revoke` (step-up).
- `GET /sessions`, `DELETE /sessions/:id` (step-up unless current),
  `POST /sessions/revoke-others` (step-up), `POST /logout`
  (refresh token or Bearer), `POST /logout-all` (step-up).
- `GET /keys`, `PUT /keys {keys:[{method,wrapped_key,kdf_params,
  base_version}]}` (step-up; 409 on version conflict, nothing
  written), `DELETE /keys/recovery` (step-up). Replaced/deleted wraps
  are archived (last 5/method): `GET /keys/history` +
  `POST /keys/restore {method, history_version, base_version}`
  (step-up `keys_restore`).
- `POST /email/change {new_email}` (step-up) → 202; token mailed to
  the **new** address; `POST /email/change/confirm {token}` switches
  the email, marks it verified and revokes all sessions.
- `POST /verify-email {email,token}`, `POST /verify-email/resend`
  (auth). Mail tokens: verify 24 h, reset/email-change 1 h,
  single-use, 60 s resend cooldown per kind.
- `GET /export` (step-up) → full ciphertext export.
- `DELETE /account` → 204; everything cascades, audit rows included.

## Records

Collections: `bookmarks | tabs | settings` only.
`GET /:collection?since=<cursor>&limit=<1..500>` delta sync with
tombstones (`deleted:true`, ciphertext null, kept 90 days).
`POST /:collection/batch {records:[{record_id, base_version,
ciphertext, nonce} | {record_id, base_version, deleted:true}]}` —
all-or-nothing, 409 `version_conflict` on any stale `base_version`,
≤500 records / ≤1 MB per batch, 10 MB + 100 000 records per account.
After a batch, delta-fetch from your **previous** cursor.

## Rate limits / abuse

Per-IP: register 10/h, login+auth-params+reset+verify 20/15 min,
pairing-start 10/h, refresh+logout 120/h, reset-request 5/h.
Per-account: reads 120/min, writes 60/min, sensitive 5/h, step-up
20/h. Progressive login lockout after 5 failures (1→30 min; verified
before the lock check so lock state is not a timing oracle). Tokens
stored as SHA-256 hashes only; no plaintext (password, auth_secret,
token, email, ciphertext) in logs; audit table holds event names +
timestamps only, kept 180 days.

## Tests

`node --test zen-sync.test.js` — DB tests run the real SQL against
pg-mem when installed (`npm install --no-save pg-mem`), otherwise
they skip; validation/password/flag-off tests always run.
