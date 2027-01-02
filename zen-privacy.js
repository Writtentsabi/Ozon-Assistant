// Public privacy / account-deletion endpoints (audit 2027-01-02
// High: Play requires a privacy policy URL and a web account-
// deletion URL once account sync ships). Served by the Zen
// server itself so the URLs are stable:
//   GET  /privacy            privacy policy (HTML)
//   GET  /privacy.json       machine-readable summary
//   GET  /terms              short terms
//   GET  /account-deletion   how to delete (in-app + web form)
//   POST /account-deletion/request {email}
//                            forwards a signed deletion request
//                            to the owner's mail webhook; the
//                            account is only deleted after the
//                            owner verifies ownership (or the
//                            user deletes in-app with password).
//   GET  /.well-known/security.txt (when a contact is configured)
// Contact address comes from ZEN_PRIVACY_CONTACT_EMAIL (owner
// sets it on Render); nothing personal is hardcoded here.
import crypto from 'crypto';

export const PRIVACY_UPDATED = '2027-01-02';

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

export function privacyContact(env = process.env) {
  const email = String(env.ZEN_PRIVACY_CONTACT_EMAIL || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? email : '';
}

function page(title, bodyHtml) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — OxyZen Browser</title>
<style>body{font-family:system-ui,sans-serif;max-width:46rem;margin:2rem auto;
padding:0 1rem;line-height:1.55}h1{font-size:1.6rem}h2{font-size:1.15rem;
margin-top:1.8rem}table{border-collapse:collapse}td,th{border:1px solid #8884;
padding:.35rem .6rem;text-align:left}code{word-break:break-all}</style>
</head><body>${bodyHtml}</body></html>`;
}

export function privacyHtml(env = process.env) {
  const contact = privacyContact(env);
  const contactHtml = contact
    ? `<a href="mailto:${esc(contact)}">${esc(contact)}</a>`
    : 'the developer contact address shown on the Google Play listing';
  return page('Privacy Policy', `
<h1>OxyZen Browser — Privacy Policy</h1>
<p>Last updated: ${PRIVACY_UPDATED}. OxyZen is a web browser with an
optional AI assistant (Zen) and optional end-to-end encrypted account
sync. Browsing itself happens on your device: pages you visit, your
history, bookmarks, downloads and saved passwords (ZenVault) stay on
the device unless you explicitly use a feature below that sends data
to the Zen server.</p>

<h2>Account sync (optional, off unless you sign in)</h2>
<p>Sync data (bookmarks, tabs, settings) is encrypted on your device
with a master key the server never receives. The server stores only
ciphertext, wrapped (encrypted) copies of the master key, your email
address, device names you provide, session token hashes, and
timestamps. With auth protocol v2 your password never leaves the
device: only a domain-separated derived credential is sent, and it
cannot decrypt your data. We cannot read synced content, and losing
both your password and recovery key means the synced data cannot be
recovered — by anyone.</p>

<h2>Zen AI assistant (optional)</h2>
<p>When you chat with Zen, use Zen Agent, request a Reader summary,
voice summary (TTS), image analysis or a YouTube summary, the text
(and images or article text you submit) is sent to the Zen server and
forwarded to AI providers (Google Gemini; OpenRouter as a fallback
with provider data-collection denied) to generate the answer. Chat
history kept on the server for continuity is deleted after 30 days.
Do not send passwords or other secrets to Zen.</p>

<h2>Weather, news and connectors</h2>
<p>Weather requests send rounded coordinates (about 100&nbsp;m) to
OpenWeatherMap via the Zen server. News requests send country/category
to NewsData. Public connectors query GitHub, Wikipedia, OpenStreetMap
(Nominatim), Frankfurter and translation services with only the query
you asked about. No account login is used for connectors.</p>

<h2>Zen Pro subscription</h2>
<p>Subscriptions are sold and managed by Google Play. The server
verifies purchase tokens with Google and stores only a hash of the
token, its expiry/state, and usage counters keyed by a hashed install
identifier, to enforce free/Pro limits.</p>

<h2>What we do not do</h2>
<p>No advertising SDKs, no sale of personal data, no tracking across
apps or websites, no plaintext sync content, no automatic crash or
analytics reporting from the app. Tor mode routes web traffic through
the Tor network on-device; Zen and sync requests are not Tor traffic
and the app says so where relevant.</p>

<h2>Retention</h2>
<table>
<tr><th>Data</th><th>Retention</th></tr>
<tr><td>Sync ciphertext + account</td><td>Until you delete the account</td></tr>
<tr><td>Sync deletion tombstones</td><td>90 days</td></tr>
<tr><td>Sessions</td><td>Max 90 days, revoked on logout/password change</td></tr>
<tr><td>Zen chat history (server)</td><td>30 days</td></tr>
<tr><td>Security audit events (no content)</td><td>180 days</td></tr>
<tr><td>Quota/entitlement counters</td><td>While needed for limits/billing</td></tr>
</table>

<h2>Your choices and rights</h2>
<p>You can export your sync data (ciphertext) and delete your account
in the app (Settings → Account), or request deletion on the web at
<a href="/account-deletion">/account-deletion</a>. Deletion removes the
account, devices, sessions, wrapped keys and all synced ciphertext
from the live database. For access, correction or other privacy
requests, contact ${contactHtml}.</p>

<h2>Children</h2>
<p>OxyZen is not directed at children under 13 (or the minimum age in
your country).</p>

<h2>Changes</h2>
<p>Material changes will be announced in the app and on this page with
a new date above.</p>
<p lang="el">Σύνοψη: η περιήγηση μένει στη συσκευή· ο συγχρονισμός είναι
κρυπτογραφημένος από άκρο σε άκρο και ο διακομιστής βλέπει μόνο
κρυπτοκείμενο· το Zen στέλνει μόνο ό,τι του δίνεις στους παρόχους AI·
διαγραφή λογαριασμού γίνεται μέσα από την εφαρμογή ή από τη σελίδα
/account-deletion.</p>`);
}

export function deletionHtml(env = process.env) {
  const contact = privacyContact(env);
  return page('Delete your OxyZen account', `
<h1>Delete your OxyZen account</h1>
<p>Deleting your account permanently removes your email address,
devices, sessions, wrapped encryption keys and all synced ciphertext
(bookmarks, tabs, settings) from the Zen server. Data stored only on
your device (history, downloads, ZenVault passwords) is not affected;
uninstalling the app or clearing its storage removes that.</p>
<h2>Fastest: in the app</h2>
<p>Open OxyZen → Settings → Account → Delete account, confirm with your
password. Deletion is immediate.</p>
<h2>On the web</h2>
<p>Enter the account email below. We will email that address to verify
ownership before deleting; submitting the form alone does not delete
anything, and the response is the same whether or not an account
exists for the address.</p>
<form method="post" action="/account-deletion/request">
<label>Email <input type="email" name="email" required maxlength="254"
autocomplete="email"></label>
<button type="submit">Request deletion</button>
</form>
${contact ? `<p>You can also write to <a href="mailto:${esc(contact)}">${esc(contact)}</a>.</p>` : ''}
<p><a href="/privacy">Privacy Policy</a></p>`);
}

export function termsHtml() {
  return page('Terms', `
<h1>OxyZen Browser — Terms</h1>
<p>Last updated: ${PRIVACY_UPDATED}. OxyZen is provided “as is”, without
warranty. The browser is free; Zen Pro is an optional Google Play
subscription that raises Zen usage limits. You are responsible for
your account password and recovery key: sync data is end-to-end
encrypted and cannot be recovered without them. Do not abuse the Zen
service (automated scraping, quota evasion, unlawful content).
Subscriptions, refunds and cancellation are handled by Google Play.
See the <a href="/privacy">Privacy Policy</a>.</p>`);
}

async function forwardDeletionRequest(email, env, fetchImpl) {
  const url = String(env.ZEN_SYNC_MAIL_WEBHOOK_URL || '').trim();
  const secret = String(env.ZEN_SYNC_MAIL_WEBHOOK_SECRET || '');
  if (!url || secret.length < 16) return false;
  let parsed;
  try { parsed = new URL(url); } catch (_) { return false; }
  const local = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !local
      && env.ZEN_SYNC_ALLOW_INSECURE_MAIL_WEBHOOK !== 'true') return false;
  const body = JSON.stringify({
    kind: 'account_deletion_request', email, token: null, expires_at: null,
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto.createHmac('sha256', secret)
    .update(`${timestamp}.${body}`).digest('hex');
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'X-Zen-Sync-Mail-Secret': secret,
        'X-Zen-Sync-Timestamp': timestamp,
        'X-Zen-Sync-Signature': `sha256=${signature}`,
      },
      body,
      signal: AbortSignal.timeout(5000),
    });
    return Boolean(res && res.ok);
  } catch (_) {
    return false;
  }
}

export function registerPrivacyRoutes(app, {
  limiter = (req, res, next) => next(),
  // Body parsers are injected by server.js so this module stays
  // importable in tests without the express dependency tree.
  bodyParsers = [],
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const html = (res, body) => res
    .set('Content-Type', 'text/html; charset=utf-8')
    .set('Cache-Control', 'public, max-age=3600')
    .send(body);
  app.get('/privacy', (req, res) => html(res, privacyHtml(env)));
  app.get('/terms', (req, res) => html(res, termsHtml()));
  app.get('/account-deletion', (req, res) => html(res, deletionHtml(env)));
  app.get('/privacy.json', (req, res) => res
    .set('Cache-Control', 'public, max-age=3600')
    .json({
      app: 'OxyZen Browser',
      updated: PRIVACY_UPDATED,
      privacy_policy: '/privacy',
      account_deletion: '/account-deletion',
      contact: privacyContact(env) || null,
      sync: 'end-to-end encrypted; server stores ciphertext only',
      data_collected: [
        'email address (sync account, optional)',
        'device name/platform (sync, optional)',
        'synced ciphertext: bookmarks, tabs, settings (optional)',
        'Zen chat/summary/TTS input when the user invokes Zen',
        'rounded coordinates for weather when requested',
        'hashed install identifier + usage counters (Zen Pro limits)',
        'hashed Google Play purchase token (Zen Pro)',
      ],
      advertising: false,
      data_sale: false,
    }));
  app.get('/.well-known/security.txt', (req, res) => {
    const contact = privacyContact(env);
    if (!contact) return res.status(404).type('text/plain').send('Not found.');
    return res.type('text/plain')
      .set('Cache-Control', 'public, max-age=3600')
      .send(`Contact: mailto:${contact}\nPreferred-Languages: en, el\n`);
  });
  app.post('/account-deletion/request', limiter, ...bodyParsers,
    async (req, res) => {
      const email = String(req.body?.email || '').trim().toLowerCase();
      const valid = email.length <= 254
        && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
      // Generic response either way: no account-existence oracle.
      if (valid) await forwardDeletionRequest(email, env, fetchImpl);
      if (String(req.get?.('accept') || '').includes('application/json')) {
        return res.status(202).json({ ok: true });
      }
      return html(res, page('Deletion request received', `
<h1>Request received</h1>
<p>If an account exists for that address, we will email it to verify
ownership before deleting anything. You can also delete immediately in
the app: Settings → Account → Delete account.</p>
<p><a href="/privacy">Privacy Policy</a></p>`));
    });
}
