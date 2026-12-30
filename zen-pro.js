// Zen Pro entitlement + quotas (3.6.0).
// Feature flag: ZEN_PRO_ENABLED=true turns metering on. Until then
// (and until Play products + service account exist) nothing is
// locked for existing users and the browser is never gated.
// Truth: Google Play Developer API purchases.subscriptionsv2.get.
// The app receives a short-lived HMAC entitlement token; purchase
// tokens are only stored hashed.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export const FREE_LIMITS = { message: 30, agent: 5, summary: 10, connector: 50, youtube: 3 };
export const PRO_LIMITS = { message: 2000, agent: 300, summary: 500, connector: 3000, youtube: 100 };
const PRODUCT_ID = process.env.ZEN_PRO_PRODUCT_ID || 'zen_pro';
const PACKAGE = process.env.PACKAGE_NAME || 'oxy.ozon.browser';

// Owner bypass: unlimited Zen for the owner only. No secret in
// app or repo. The owner sets ONE of these on Render himself:
//  ZEN_OWNER_CODE_SHA256 = sha256 hex of a long random owner code
//    (the code is typed once in Settings > Zen Pro on his phone)
//  ZEN_OWNER_INSTALL_HASHES = comma-separated sha256(installId)
//    hashes shown in Settings > Zen Pro on his phone
function timingEq(a,b){return a.length===b.length&&crypto.timingSafeEqual(Buffer.from(a),Buffer.from(b));}
export function isOwner(req){
  try{
    const codeHash=(process.env.ZEN_OWNER_CODE_SHA256||'').trim().toLowerCase();
    const code=String(req.get?.('x-zen-owner-code')||req.body?.ownerCode||'');
    if(codeHash&&code&&timingEq(sha(code),codeHash))return true;
    const allow=(process.env.ZEN_OWNER_INSTALL_HASHES||'').split(',').map(v=>v.trim().toLowerCase()).filter(Boolean);
    const install=String(req.get?.('x-zen-install')||req.body?.installId||'');
    if(allow.length&&install&&allow.includes(sha(install)))return true;
  }catch(_){}
  return false;
}
export function zenProEnabled() {
  return process.env.ZEN_PRO_ENABLED === 'true'
    && Boolean(process.env.ZEN_PRO_SECRET);
}

const storeFile = path.join(process.cwd(), 'zen_pro_store.json');
function loadStore() {
  try {
    if (fs.existsSync(storeFile)) return JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  } catch (_) { /* fresh store */ }
  return { usage: {}, revoked: {}, entitlements: {} };
}
function saveStore(store) {
  try { fs.writeFileSync(storeFile, JSON.stringify(store), 'utf8'); } catch (_) { }
}
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const monthKey = (d = new Date()) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

function signEntitlement(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', process.env.ZEN_PRO_SECRET)
    .update(body).digest('base64url');
  return `${body}.${sig}`;
}
export function readEntitlement(token) {
  if (!token || !process.env.ZEN_PRO_SECRET) return null;
  const [body, sig] = String(token).split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', process.env.ZEN_PRO_SECRET)
    .update(body).digest('base64url');
  if (sig.length !== expected.length
      || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.pro || payload.exp < Date.now()) return null;
    const store = loadStore();
    if (payload.th && store.revoked[payload.th]) return null;
    return payload;
  } catch (_) { return null; }
}

const ACTIVE_STATES = new Set([
  'SUBSCRIPTION_STATE_ACTIVE',
  'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
  'SUBSCRIPTION_STATE_CANCELED', // access until expiryTime
]);

export async function verifyPurchase(getPublisher, purchaseToken, installId) {
  const publisher = getPublisher();
  const res = await publisher.purchases.subscriptionsv2.get({
    packageName: PACKAGE, token: purchaseToken,
  });
  const sub = res.data || {};
  const line = (sub.lineItems || []).find((l) => l.productId === PRODUCT_ID)
    || (sub.lineItems || [])[0];
  const expiry = line?.expiryTime ? Date.parse(line.expiryTime) : 0;
  const pro = Boolean(line && line.productId === PRODUCT_ID
    && ACTIVE_STATES.has(sub.subscriptionState) && expiry > Date.now());
  if (pro && sub.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING') {
    try {
      await publisher.purchases.subscriptions.acknowledge({
        packageName: PACKAGE, subscriptionId: PRODUCT_ID,
        token: purchaseToken, requestBody: {},
      });
    } catch (e) { console.error('Zen Pro acknowledge:', e.message); }
  }
  const tokenHash = sha(purchaseToken);
  const store = loadStore();
  store.entitlements[tokenHash] = {
    state: sub.subscriptionState || '', expiry, install: sha(installId || ''),
    updated: Date.now(),
  };
  if (pro) delete store.revoked[tokenHash];
  saveStore(store);
  const entitlementExpiry = Math.min(expiry, Date.now() + 7 * 24 * 3600 * 1000);
  return {
    pro, state: sub.subscriptionState || '', expiryTime: line?.expiryTime || null,
    entitlement: pro ? signEntitlement({
      pro: true, exp: entitlementExpiry, th: tokenHash, install: sha(installId || ''),
    }) : '',
    entitlementExpiry: pro ? entitlementExpiry : 0,
  };
}

// Express middleware factory. kind: message|agent|summary|connector|youtube
// Fail-safe: flag off or misconfigured -> allow. Only a confirmed
// exhausted quota returns 402 with a friendly, machine-readable body.
export function zenProGate(kind, kindFromBody) {
  return (req, res, next) => {
    if (isOwner(req)) { res.set('X-Zen-Owner','1'); return next(); }
    if (!zenProEnabled()) return next();
    try {
      const actualKind = kindFromBody ? kindFromBody(req) : kind;
      if (!actualKind || !(actualKind in FREE_LIMITS)) return next();
      const entitlement = readEntitlement(req.get('x-zen-entitlement'));
      const pro = Boolean(entitlement);
      const install = String(req.get('x-zen-install') || req.body?.installId || req.ip || 'anon');
      const key = `${monthKey()}:${pro ? entitlement.th : sha(install)}`;
      const store = loadStore();
      store.usage[key] = store.usage[key] || {};
      const used = store.usage[key][actualKind] || 0;
      const limit = (pro ? PRO_LIMITS : FREE_LIMITS)[actualKind];
      if (used >= limit) {
        return res.status(402).json({
          error: 'zen_pro_limit', kind: actualKind, used, limit, pro,
          message: pro
            ? 'Zen Pro fair-use limit reached for this month.'
            : 'Free Zen limit reached for this month. Zen Pro raises it.',
        });
      }
      store.usage[key][actualKind] = used + 1;
      // Prune old months opportunistically.
      for (const k of Object.keys(store.usage)) {
        if (!k.startsWith(monthKey())) delete store.usage[k];
      }
      saveStore(store);
      res.set('X-Zen-Usage', `${actualKind}:${used + 1}/${limit}`);
      return next();
    } catch (e) {
      console.error('Zen Pro gate fail-open:', e.message);
      return next(); // never lock the browser on our bug
    }
  };
}

export function registerZenProRoutes(app, getPublisher) {
  app.get('/api/entitlement/status', (req, res) => {
    const entitlement = readEntitlement(req.get('x-zen-entitlement'));
    const owner = isOwner(req);
    res.json({
      enabled: zenProEnabled(), pro: Boolean(entitlement)||owner,
      owner, unlimited: owner,
      freeLimits: FREE_LIMITS, proLimits: PRO_LIMITS, productId: PRODUCT_ID,
    });
  });

  app.post('/api/entitlement/owner', (req,res)=>{
    const owner=isOwner(req);
    res.json({owner, unlimited:owner, pro:owner});
  });
  app.post('/api/entitlement/verify', async (req, res) => {
    if (!zenProEnabled() || !process.env.PLAY_STORE_KEY_JSON) {
      return res.json({ enabled: false, pro: false, reason: 'not_configured' });
    }
    const purchaseToken = String(req.body?.purchaseToken || '');
    if (!purchaseToken || purchaseToken.length > 4096) {
      return res.status(400).json({ error: 'Missing purchase token.' });
    }
    try {
      const result = await verifyPurchase(
        getPublisher, purchaseToken, String(req.body?.installId || ''));
      return res.json({ enabled: true, ...result });
    } catch (e) {
      console.error('Zen Pro verify:', e.message);
      return res.status(502).json({ error: 'Verification unavailable.' });
    }
  });

  // RTDN: Pub/Sub push. Always re-verify with subscriptionsv2;
  // the notification alone is never trusted for entitlement.
  app.post('/api/play/rtdn', async (req, res) => {
    try {
      const data = req.body?.message?.data;
      if (!data) return res.status(204).end();
      const event = JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
      const token = event.subscriptionNotification?.purchaseToken
        || event.voidedPurchaseNotification?.purchaseToken;
      if (token && zenProEnabled() && process.env.PLAY_STORE_KEY_JSON) {
        if (event.voidedPurchaseNotification) {
          const store = loadStore();
          store.revoked[sha(token)] = Date.now();
          saveStore(store);
        } else {
          await verifyPurchase(getPublisher, token, '');
        }
      }
      return res.status(204).end();
    } catch (e) {
      console.error('RTDN:', e.message);
      return res.status(204).end(); // ack to avoid Pub/Sub retry storm
    }
  });
}
