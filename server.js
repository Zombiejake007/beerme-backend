#!/usr/bin/env node
/*
 * BEERME live backend — single-file Node server, zero dependencies.
 * Mirrors the demo app's rules server-side:
 *  - accounts (customer / runner / owner), token auth
 *  - orders with the full lifecycle: open -> accepted -> en_route -> arrived
 *    -> pending_confirm -> completed / cancelled
 *  - auto-cancel + refund if unclaimed 24h before start
 *  - auto-complete if the customer doesn't confirm within 24h
 *  - runner pay: $12.98/hr (package hour ranges) + 100% of tips
 *  - per-order messages, star ratings both directions
 *  - every event is appended to events.jsonl (the owner outbox — a relay
 *    process emails these to Muse Mail so Jake gets alerted in chat)
 *
 * Run:  node server.js            (PORT env, default 8797)
 * Data: ./data.json               (created on first run, seeded owner)
 *
 * GOING LIVE still needs (owner tasks):
 *  1. A public host + HTTPS domain pointing at this process.
 *  2. Stripe/PayPal keys in env for real charges (PAYMENTS=live).
 *  3. FCM/APNs keys for true push (the app falls back to local alerts).
 *  4. A real maps/routing key for live GPS ETAs.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8797;
const DATA_FILE = path.join(__dirname, 'data.json');
const EVENTS_FILE = path.join(__dirname, 'events.jsonl');
const RUNNER_RATE = 12.98;
const BUSINESS_PAYPAL = process.env.BEERME_PAYPAL || 'austronautking@gmail.com';
const PACKAGES = {
  classic: { id: 'classic', name: 'The Classic Pour', hours: '4-5 hours', hrsMin: 4, hrsMax: 5, price: 390 },
  premium: { id: 'premium', name: 'The Full Bar Experience', hours: '7-8 hours', hrsMin: 7, hrsMax: 8, price: 580 }
};

function uid(p) { return p + crypto.randomBytes(6).toString('hex'); }
function nowISO() { return new Date().toISOString(); }

/* ---- Runner SSN storage (1099-NEC tax prep) ----
 * SSNs are NEVER stored or logged in plaintext. They are encrypted with
 * AES-256-GCM (Node built-in crypto) and only the last 4 digits are kept in
 * the clear for display. The full number is decrypted in exactly ONE place:
 * the owner-only POST /admin/taxes/1099 generation endpoint.
 * Key: process.env.SSN_ENC_KEY (32 bytes as hex or base64). If unset, an
 * ephemeral in-memory key is generated at boot — SSNs collected in that mode
 * will NOT survive a server restart (demo mode). */
let SSN_KEY = null;
(function initSsnKey() {
  const raw = process.env.SSN_ENC_KEY || '';
  if (raw) {
    if (/^[0-9a-fA-F]{64}$/.test(raw)) SSN_KEY = Buffer.from(raw, 'hex');
    else {
      const b = Buffer.from(raw, 'base64');
      SSN_KEY = b.length === 32 ? b : crypto.createHash('sha256').update(raw).digest();
    }
  } else {
    SSN_KEY = crypto.randomBytes(32);
    console.warn('[BEERME] WARNING: SSN_ENC_KEY is not set — using an ephemeral in-memory key. Runner SSNs collected now will NOT survive a server restart (demo mode). Set SSN_ENC_KEY (32-byte hex/base64) before collecting real SSNs.');
  }
})();
function encryptSSN(digits9) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', SSN_KEY, iv);
  const data = Buffer.concat([cipher.update(String(digits9), 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}
function decryptSSN(enc) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', SSN_KEY, Buffer.from(enc.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(enc.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(enc.data, 'base64')), decipher.final()]).toString('utf8');
}
/* Accept "123-45-6789" or "123456789"; return the 9 digits or null if invalid. */
function parseSSN(v) {
  const d = String(v || '').replace(/\D/g, '');
  if (d.length !== 9) return null;
  if (/^(\d)\1{8}$/.test(d)) return null;            // all same digit
  if (d.slice(0, 3) === '000' || d.slice(0, 3) === '666' || d.slice(0, 3) >= '900') return null;
  if (d.slice(3, 5) === '00' || d.slice(5) === '0000') return null;
  return d;
}
function fmtSSN(d) { return d.slice(0, 3) + '-' + d.slice(3, 5) + '-' + d.slice(5); }
function load() {
  let db = null;
  try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) { /* seed below */ }
  if (!db) {
    db = {
      users: [{ id: 'u_owner', role: 'owner', name: 'Jake (Owner)', email: 'owner@beerme.app',
        pass: 'beerme123', verified: true, status: 'active', licenseStatus: 'n/a', licenseImg: '', photo: '', phone: '', address: '', createdAt: nowISO(),
        idStatus: 'n/a', idImg: '', idDob: null, idAi: { verdict: null, notes: '', checkedAt: null },
        licenseAi: { verdict: null, notes: '', checkedAt: null } }],
      orders: [], messages: [], withdrawals: [], support: [], tokens: {}, seq: 1001,
      settings: { taxPayer: { name: 'BEERME', address: '', ein: '' } }
    };
    save(db);
  }
  /* Migrate older data files: guarantee the tax payer settings block exists. */
  if (!db.settings) db.settings = {};
  if (!db.settings.taxPayer) db.settings.taxPayer = { name: 'BEERME', address: '', ein: '' };
  /* Migrate older data files: guarantee the customer age-verification
     fields exist on every user (v3.5). Customers start at 'none'; runners
     and the owner are 'n/a' (their gate is the bartending license). */
  for (const u of db.users) {
    if (u.idStatus === undefined) u.idStatus = u.role === 'customer' ? 'none' : 'n/a';
    if (u.idImg === undefined) u.idImg = '';
    if (u.idDob === undefined) u.idDob = null;
    if (!u.idAi) u.idAi = { verdict: null, notes: '', checkedAt: null };
    if (!u.licenseAi) u.licenseAi = { verdict: null, notes: '', checkedAt: null };
  }
  return db;
}
function save(db) { fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 1)); }
let DB = load();

function event(text) {
  const line = JSON.stringify({ at: nowISO(), text });
  fs.appendFileSync(EVENTS_FILE, line + '\n');
  console.log('[event]', text);
}
/* An event that also carries a full outbound email (recipient/subject/body)
   in the same events.jsonl outbox. A mail relay reads these records and
   delivers them; until a relay + mail provider are connected, the record
   is the queued email — written the moment the triggering event happens. */
function eventMail(type, to, subject, body, text) {
  const line = JSON.stringify({ at: nowISO(), type, email: { to, subject, body }, text });
  fs.appendFileSync(EVENTS_FILE, line + '\n');
  console.log('[event]', text);
}
function runnerPay(o) {
  const p = PACKAGES[o.pkgId] || PACKAGES.classic;
  return { min: RUNNER_RATE * p.hrsMin, max: RUNNER_RATE * p.hrsMax, mid: RUNNER_RATE * (p.hrsMin + p.hrsMax) / 2 };
}
function startMs(o) { return new Date(o.date + 'T' + (o.time || '00:00') + ':00').getTime(); }

/* Server-side automatic rules, run on a timer (same rules as the app). */
function sweeps() {
  const now = Date.now(); let changed = false;
  for (const o of DB.orders) {
    if (o.status === 'open' && now >= startMs(o) - 24 * 3600 * 1000) {
      o.status = 'cancelled'; o.cancelReason = 'No Beer Runner accepted in time - auto-cancelled 24 hours before start.';
      event(`Order ${o.code} auto-cancelled (no runner) - $${o.price} refunded to ${o.customerName}.`);
      changed = true;
    }
    if (o.status === 'pending_confirm' && o.runnerDoneAt && now - o.runnerDoneAt >= 24 * 3600 * 1000) {
      o.status = 'completed'; o.completedAuto = true;
      event(`Order ${o.code} auto-completed (customer didn't confirm within 24h).`);
      changed = true;
    }
  }
  for (const w of (DB.withdrawals || [])) {
    if (w.status === 'processing' && now - new Date(w.at).getTime() >= 120000) {
      w.status = 'paid';
      event(`Withdrawal of $${w.amount.toFixed(2)} to runner ${w.runnerId} marked Paid.`);
      changed = true;
    }
  }
  if (changed) save(DB);
}
setInterval(sweeps, 60000);

function pubUser(u) {
  /* The encrypted SSN blob (ssnEnc) NEVER leaves the server. Callers only
     ever see ssnLast4 + ssnOnFile. The customer's government ID photo
     (idImg) is likewise stripped here — it is only ever returned by the
     owner-only verification endpoints. idStatus / idAi / idDob stay: a
     customer's own /me may show their own verification state. */
  const { pass, verifyCode, ssnEnc, idImg, ...rest } = u;
  rest.ssnLast4 = u.ssnLast4 || null;
  rest.ssnOnFile = !!u.ssnEnc;
  return rest;
}
function pubOrder(o) { return { ...o, runnerPay: runnerPay(o) }; }
function auth(req) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  const uidv = DB.tokens[t];
  return uidv ? DB.users.find(u => u.id === uidv) || null : null;
}
function body(req) {
  return new Promise(res => {
    let d = ''; req.on('data', c => d += c);
    req.on('end', () => { try { res(JSON.parse(d || '{}')); } catch (e) { res({}); } });
  });
}
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization,content-type', 'Access-Control-Allow-Methods': 'GET,POST' }); return res.end(); }
  try {
    if (url.pathname === '/health') return send(res, 200, { ok: true, app: 'BEERME backend', time: nowISO() });

    if (url.pathname === '/auth/register' && req.method === 'POST') {
      const b = await body(req);
      if (!b.name || !b.email || !b.pass || !['customer', 'runner'].includes(b.role)) return send(res, 400, { error: 'name, email, pass, role (customer|runner) required' });
      if (DB.users.some(u => u.email === String(b.email).toLowerCase())) return send(res, 409, { error: 'email already registered' });
      /* Beer Runners are 1099 independent contractors: an SSN is REQUIRED at
         signup (used only to prepare their annual 1099-NEC). Customers are
         never asked for one. The number is encrypted before it is stored —
         plaintext never touches disk, logs or events. */
      let ssnEnc = null, ssnLast4 = null;
      if (b.role === 'runner') {
        const digits = parseSSN(b.ssn);
        if (!digits) return send(res, 400, { error: 'Beer Runners must provide a valid Social Security number (format 123-45-6789) — it is required for your 1099 tax form.' });
        ssnEnc = encryptSSN(digits);
        ssnLast4 = digits.slice(5);
      }
      const u = { id: uid('u'), role: b.role, name: b.name, email: String(b.email).toLowerCase(), pass: b.pass,
        verified: false, status: 'active', verifyCode: String(Math.floor(100000 + Math.random() * 900000)),
        licenseStatus: b.role === 'runner' ? 'none' : 'n/a', licenseImg: '', photo: '', phone: '', address: '', createdAt: nowISO(),
        idStatus: b.role === 'customer' ? 'none' : 'n/a', idImg: '', idDob: null,
        idAi: { verdict: null, notes: '', checkedAt: null },
        licenseAi: { verdict: null, notes: '', checkedAt: null }, ssnEnc, ssnLast4 };
      DB.users.push(u); save(DB);
      event(`New ${u.role} signed up: ${u.name} (${u.email}) - verification pending.`);
      return send(res, 201, { user: pubUser(u), verifyCodeDemo: u.verifyCode });
    }
    if (url.pathname === '/auth/verify' && req.method === 'POST') {
      const b = await body(req);
      const u = DB.users.find(x => x.email === String(b.email || '').toLowerCase());
      if (!u || u.verifyCode !== String(b.code || '')) return send(res, 400, { error: 'bad code' });
      u.verified = true; delete u.verifyCode; save(DB);
      event(`${u.name} (${u.email}) verified their email.`);
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/auth/login' && req.method === 'POST') {
      const b = await body(req);
      const u = DB.users.find(x => x.email === String(b.email || '').toLowerCase());
      if (!u || u.pass !== b.pass) return send(res, 401, { error: 'bad credentials' });
      if (u.status === 'suspended') return send(res, 403, { error: 'account suspended - contact BEERME Customer Service' });
      const token = uid('tok_');
      DB.tokens[token] = u.id; save(DB);
      return send(res, 200, { token, user: pubUser(u) });
    }

    const me = auth(req);
    if (!me) return send(res, 401, { error: 'login required' });

    if (url.pathname === '/config' && req.method === 'GET') return send(res, 200, { paypalEmail: BUSINESS_PAYPAL, runnerRate: RUNNER_RATE, packages: PACKAGES });
    if (url.pathname === '/me' && req.method === 'GET') return send(res, 200, { user: pubUser(me) });
    if (url.pathname === '/me' && req.method === 'POST') {
      const b = await body(req);
      if (b.name) me.name = b.name;
      if (b.phone !== undefined) me.phone = b.phone;
      if (b.address !== undefined) me.address = String(b.address).slice(0, 300);
      if (b.ssn !== undefined) {
        /* Runners who signed up before SSN collection can add it here (needed
           for their 1099-NEC). Encrypted on arrival, same as at signup. */
        if (me.role !== 'runner') return send(res, 403, { error: 'SSN is only collected from Beer Runners' });
        const digits = parseSSN(b.ssn);
        if (!digits) return send(res, 400, { error: 'That Social Security number doesn\'t look valid — use the format 123-45-6789.' });
        me.ssnEnc = encryptSSN(digits);
        me.ssnLast4 = digits.slice(5);
        event(`Runner ${me.name} added their SSN for tax purposes (last 4 on file).`);
      }
      if (b.photo !== undefined) me.photo = b.photo;
      if (b.payoutMethod !== undefined) me.payoutMethod = b.payoutMethod;
      if (b.payoutDetail !== undefined) me.payoutDetail = b.payoutDetail;
      if (b.licenseImg) { me.licenseImg = b.licenseImg; me.licenseStatus = 'submitted'; event(`Runner ${me.name} uploaded a bartending license (pending review).`); }
      if (b.idImg) {
        /* Customer age verification (21+): a government ID photo, reviewed
           with the same AI-check flow as runner licenses. Runners use the
           license flow instead — an ID upload from a runner is refused.
           A (re-)upload always restarts the review: status back to
           'submitted' and any previous AI verdict cleared. */
        if (me.role !== 'customer') return send(res, 403, { error: 'age verification ID upload is for customers only — runners use the license upload' });
        me.idImg = b.idImg; me.idStatus = 'submitted';
        me.idAi = { verdict: null, notes: '', checkedAt: null };
        event(`Customer ${me.name} submitted an ID for age verification (pending review).`);
      }
      save(DB); return send(res, 200, { user: pubUser(me) });
    }

    if (url.pathname === '/me/withdraw' && req.method === 'POST') {
      if (me.role !== 'runner') return send(res, 403, { error: 'runners only' });
      if (!me.payoutMethod || !me.payoutDetail) return send(res, 400, { error: 'add a payout method first' });
      const b = await body(req);
      const amt = Math.round(parseFloat(b.amount) * 100) / 100;
      if (isNaN(amt) || amt < 10) return send(res, 400, { error: 'minimum withdrawal is $10' });
      const gross = DB.orders.filter(o => o.runnerId === me.id && o.status === 'completed' && !o.refunded)
        .reduce((s, o) => s + runnerPay(o).mid + (o.tip || 0), 0);
      const withdrawn = (DB.withdrawals || []).filter(w => w.runnerId === me.id).reduce((s, w) => s + w.amount, 0);
      const balance = Math.round((gross - withdrawn) * 100) / 100;
      if (amt > balance) return send(res, 400, { error: 'amount exceeds available balance of $' + balance.toFixed(2) });
      if (!DB.withdrawals) DB.withdrawals = [];
      const w = { id: uid('w'), runnerId: me.id, amount: amt, method: me.payoutMethod, detail: me.payoutDetail, status: 'processing', at: nowISO() };
      DB.withdrawals.push(w); save(DB);
      event(`Runner ${me.name} withdrew $${amt.toFixed(2)} to ${me.payoutMethod}.`);
      return send(res, 201, { withdrawal: w, balance: Math.round((balance - amt) * 100) / 100 });
    }
    if (url.pathname === '/me/withdrawals' && req.method === 'GET') {
      const list = (DB.withdrawals || []).filter(w => w.runnerId === me.id);
      return send(res, 200, { withdrawals: list });
    }

    if (url.pathname === '/support' && req.method === 'POST') {
      const b = await body(req);
      const text = String(b.text || '').trim();
      if (!text) return send(res, 400, { error: 'empty message' });
      if (!DB.support) DB.support = [];
      if (me.role === 'owner') {
        const target = DB.users.find(x => x.id === b.userId);
        if (!target) return send(res, 404, { error: 'user not found' });
        const m = { id: uid('s'), userId: target.id, fromId: me.id, fromName: 'Customer Service', text, at: nowISO(), read: false };
        DB.support.push(m); save(DB);
        event(`Owner replied to ${target.name} in support.`);
        return send(res, 201, { message: m });
      }
      const m = { id: uid('s'), userId: me.id, fromId: me.id, fromName: me.name, text, at: nowISO(), read: false };
      DB.support.push(m); save(DB);
      event(`${me.name} (${me.role}) sent BEERME a support message: "${text.slice(0, 80)}"`);
      return send(res, 201, { message: m });
    }
    if (url.pathname === '/support' && req.method === 'GET') {
      const all = DB.support || [];
      if (me.role === 'owner') return send(res, 200, { support: all });
      return send(res, 200, { support: all.filter(m => m.userId === me.id) });
    }

    if (url.pathname === '/orders' && req.method === 'GET') {
      let list = DB.orders;
      if (me.role === 'customer') list = list.filter(o => o.customerId === me.id);
      if (me.role === 'runner') list = list.filter(o => o.status === 'open' || o.runnerId === me.id);
      return send(res, 200, { orders: list.map(pubOrder) });
    }
    if (url.pathname === '/orders' && req.method === 'POST') {
      if (me.role !== 'customer') return send(res, 403, { error: 'customers only' });
      /* Age gate (Florida law, 21+): a customer cannot book until their
         government ID age verification has been approved by the owner. */
      if (me.idStatus !== 'approved') return send(res, 403, { error: 'age verification required' });
      const b = await body(req);
      const p = PACKAGES[b.pkgId];
      if (!p || !b.date || !b.address) return send(res, 400, { error: 'pkgId, date, address required' });
      const o = { id: uid('o'), code: 'BM-' + (DB.seq++), customerId: me.id, customerName: me.name, customerEmail: me.email,
        pkgId: p.id, pkgName: p.name, hours: p.hours, price: p.price, eventType: b.eventType || 'Party',
        date: b.date, time: b.time || '18:00', address: b.address, setup: b.setup || '', guests: b.guests || 25,
        secondRunner: !!b.secondRunner, paymentMethod: b.paymentMethod || 'Card', payee: BUSINESS_PAYPAL, paymentStatus: process.env.PAYMENTS === 'live' ? 'requires_payment' : 'demo_paid',
        status: 'open', runnerId: null, runnerName: null, createdAt: nowISO(), runnerDoneAt: null, enRoute: null, tip: null, rating: null, custRating: null };
      DB.orders.unshift(o); save(DB);
      event(`New order ${o.code}: ${me.name} booked ${p.name} ($${p.price}) for ${o.date} ${o.time} in Tampa - ~${o.guests} guests${o.secondRunner ? ', 2nd runner requested' : ''}.`);
      return send(res, 201, { order: pubOrder(o) });
    }

    if (parts[0] === 'orders' && parts[1]) {
      const o = DB.orders.find(x => x.id === parts[1]);
      if (!o) return send(res, 404, { error: 'no such order' });
      const action = parts[2];
      const b = req.method === 'POST' ? await body(req) : {};
      const done = (txt) => { save(DB); if (txt) event(txt); return send(res, 200, { order: pubOrder(o) }); };

      if (action === 'cancel' && req.method === 'POST') {
        if (o.customerId !== me.id) return send(res, 403, { error: 'not your order' });
        if (o.status !== 'open') return send(res, 409, { error: 'locked in - a runner already accepted, no cancellations or refunds' });
        o.status = 'cancelled'; o.cancelReason = 'Cancelled by customer before a runner accepted - full refund issued.';
        return done(`Order ${o.code} cancelled by customer ${o.customerName} (was still open) - $${o.price} refunded.`);
      }
      if (action === 'accept' && req.method === 'POST') {
        if (me.status === 'suspended') return send(res, 403, { error: 'account suspended' });
        if (me.role !== 'runner' || !['approved', 'submitted'].includes(me.licenseStatus)) return send(res, 403, { error: 'licensed runners only' });
        if (o.status !== 'open') return send(res, 409, { error: 'already taken' });
        o.status = 'accepted'; o.runnerId = me.id; o.runnerName = me.name;
        return done(`Order ${o.code} accepted by ${me.name} - locked in.`);
      }
      if (action === 'omw' && req.method === 'POST') {
        if (o.runnerId !== me.id || o.status !== 'accepted') return send(res, 409, { error: 'not your accepted job' });
        o.status = 'en_route';
        o.enRoute = { startedAt: Date.now(), lat: b.lat || null, lng: b.lng || null }; // live build streams real GPS here
        return done(`Runner ${me.name} is on the way for order ${o.code}.`);
      }
      if (action === 'arrive' && req.method === 'POST') {
        if (o.runnerId !== me.id || o.status !== 'en_route') return send(res, 409, { error: 'not en route' });
        o.status = 'arrived';
        return done(`Runner ${me.name} arrived for order ${o.code}.`);
      }
      if (action === 'complete' && req.method === 'POST') {
        if (o.runnerId !== me.id || o.status !== 'arrived') return send(res, 409, { error: 'not your arrived job' });
        o.status = 'pending_confirm'; o.runnerDoneAt = Date.now();
        return done(`Runner ${me.name} marked order ${o.code} complete - waiting on customer confirmation (auto-completes in 24h).`);
      }
      if (action === 'confirm' && req.method === 'POST') {
        if (o.customerId !== me.id || o.status !== 'pending_confirm') return send(res, 409, { error: 'not awaiting your confirmation' });
        if (typeof b.tip === 'number') o.tip = Math.max(0, Math.round(b.tip));
        o.status = 'completed'; o.completedAuto = false;
        return done(`Order ${o.code} confirmed complete by customer ${o.customerName}${o.tip ? ' with a $' + o.tip + ' tip' : ''}.`);
      }
      if (action === 'tip' && req.method === 'POST') {
        if (o.customerId !== me.id || o.status !== 'completed' || o.tip !== null) return send(res, 409, { error: 'cannot tip this order' });
        o.tip = Math.max(0, Math.round(Number(b.tip) || 0));
        return done(`Customer ${o.customerName} tipped $${o.tip} on order ${o.code}.`);
      }
      if (action === 'rate' && req.method === 'POST') {
        if (o.status !== 'completed') return send(res, 409, { error: 'job not completed' });
        const stars = Math.max(1, Math.min(5, parseInt(b.stars, 10) || 0));
        if (!stars) return send(res, 400, { error: 'stars 1-5 required' });
        const rec = { stars, comment: b.comment || '', at: nowISO() };
        if (me.id === o.customerId && !o.rating) { o.rating = rec; return done(`Customer ${o.customerName} rated runner ${o.runnerName} ${stars} stars on order ${o.code}.`); }
        if (me.id === o.runnerId && !o.custRating) { o.custRating = rec; return done(`Runner ${o.runnerName} rated customer ${o.customerName} ${stars} stars on order ${o.code}.`); }
        return send(res, 403, { error: 'cannot rate this order' });
      }
      if (action === 'messages' && req.method === 'GET') {
        if (![o.customerId, o.runnerId, 'u_owner'].includes(me.id) && me.role !== 'owner') return send(res, 403, { error: 'not a party to this order' });
        return send(res, 200, { messages: DB.messages.filter(m => m.orderId === o.id) });
      }
      if (action === 'messages' && req.method === 'POST') {
        const otherId = me.id === o.customerId ? o.runnerId : (me.id === o.runnerId ? o.customerId : null);
        if (!otherId) return send(res, 403, { error: 'not a party to this order' });
        const m = { id: uid('m'), orderId: o.id, fromId: me.id, toId: otherId, text: String(b.text || '').slice(0, 2000), at: nowISO(), read: false };
        if (!m.text) return send(res, 400, { error: 'empty message' });
        DB.messages.push(m); save(DB);
        return send(res, 201, { message: m });
      }
      if (!action && req.method === 'GET') return send(res, 200, { order: pubOrder(o) });
    }

    if (url.pathname === '/events' && req.method === 'GET') {
      if (me.role !== 'owner') return send(res, 403, { error: 'owner only' });
      let lines = [];
      try { lines = fs.readFileSync(EVENTS_FILE, 'utf8').trim().split('\n').slice(-100).map(l => JSON.parse(l)); } catch (e) {}
      return send(res, 200, { events: lines });
    }
    if (url.pathname === '/admin/runners' && req.method === 'GET') {
      /* Owner-only runner directory: everyone with role 'runner', with the
         fields the Owner Console license queue needs. Pending reviews
         (licenseStatus 'submitted') sort first, then newest signups first. */
      if (me.role !== 'owner') return send(res, 403, { error: 'owner only' });
      const rank = { submitted: 0, none: 1, approved: 2, rejected: 3 };
      const runners = DB.users.filter(x => x.role === 'runner')
        .map(r => ({ id: r.id, name: r.name, email: r.email, phone: r.phone || '', licenseStatus: r.licenseStatus,
          licenseImg: r.licenseImg || '', status: r.status || 'active', createdAt: r.createdAt || '',
          ssnOnFile: !!r.ssnEnc, ssnLast4: r.ssnLast4 || null,
          licenseAi: r.licenseAi || { verdict: null, notes: '', checkedAt: null } }))
        .sort((a, b) => ((rank[a.licenseStatus] !== undefined ? rank[a.licenseStatus] : 4) - (rank[b.licenseStatus] !== undefined ? rank[b.licenseStatus] : 4)) || (a.createdAt < b.createdAt ? 1 : -1));
      return send(res, 200, { runners });
    }
    if (url.pathname === '/admin/dispute' && req.method === 'POST') {
      /* Owner resolves a no-service dispute (filed via a support message that
         references the order). UPHELD: customer refunded in full; if a runner
         had accepted the job, that runner is SUSPENDED (no-show rule) and
         their tokens are revoked. NOT UPHELD: dispute closed, nothing changes. */
      if (me.role !== 'owner') return send(res, 403, { error: 'owner only' });
      const b = await body(req);
      const o = DB.orders.find(x => x.id === b.orderId || x.code === b.orderCode);
      if (!o) return send(res, 404, { error: 'no such order' });
      if (b.decision === 'upheld') {
        o.disputeStatus = 'upheld';
        o.refunded = true;
        o.refundNote = 'Refunded in full - no-service claim upheld by owner review.';
        if (o.status !== 'completed') { o.status = 'cancelled'; o.cancelReason = 'No-service dispute upheld - customer refunded in full.'; }
        let suspendedRunner = null;
        if (o.runnerId) {
          const r = DB.users.find(x => x.id === o.runnerId);
          if (r) {
            r.status = 'suspended'; suspendedRunner = r;
            for (const t of Object.keys(DB.tokens)) if (DB.tokens[t] === r.id) delete DB.tokens[t];
          }
        }
        save(DB);
        event(`Dispute UPHELD on order ${o.code}: customer ${o.customerName} refunded $${o.price}.` + (suspendedRunner ? ` Runner ${suspendedRunner.name} SUSPENDED PERMANENTLY (accepted the job, no service).` : ''));
        if (suspendedRunner) {
          eventMail('runner_suspended', suspendedRunner.email,
            'Your BEERME Beer Runner account has been suspended',
            `Hi ${suspendedRunner.name},\n\nYour BEERME Beer Runner account (${suspendedRunner.email}) has been suspended.\n\nReason: you accepted job ${o.code} and did not show up. The customer reported receiving no service, and that claim was confirmed on review. Accepting a job is a confirmed commitment, and a no-show is a violation of BEERME's rules.\n\nThis suspension is PERMANENT. The account cannot be reinstated, and there is no appeal process.\n\n- BEERME Tampa`,
            `Suspension email queued for runner ${suspendedRunner.name} (${suspendedRunner.email}) - account permanently suspended (no-show on order ${o.code}).`);
        }
        return send(res, 200, { order: pubOrder(o), suspendedRunner: suspendedRunner ? suspendedRunner.name : null });
      }
      o.disputeStatus = 'closed';
      o.refundNote = 'No-service claim reviewed and not upheld - dispute closed.';
      save(DB);
      event(`Dispute on order ${o.code} closed - claim not upheld.`);
      return send(res, 200, { order: pubOrder(o) });
    }
    if (url.pathname === '/admin/license-ai' && req.method === 'POST') {
      /* Owner-only: record Muse's advisory AI check of a runner's license
         photo (the review itself happens outside the server — nothing here
         generates a verdict). Jake still makes the final approve/reject call
         via /admin/license. */
      if (me.role !== 'owner') return send(res, 403, { error: 'owner only' });
      const b = await body(req);
      const r = DB.users.find(u => u.id === b.runnerId);
      if (!r) return send(res, 404, { error: 'no such user' });
      if (!['looks_valid', 'unclear', 'looks_off'].includes(b.verdict)) return send(res, 400, { error: 'verdict must be looks_valid, unclear or looks_off' });
      r.licenseAi = { verdict: b.verdict, notes: String(b.notes || ''), checkedAt: nowISO() };
      save(DB);
      event(`AI license check for runner ${r.name}: ${b.verdict}`);
      return send(res, 200, { user: pubUser(r) });
    }
    if (url.pathname === '/admin/license' && req.method === 'POST') {
      if (me.role !== 'owner') return send(res, 403, { error: 'owner only' });
      const b = await body(req);
      const r = DB.users.find(u => u.id === b.userId);
      if (!r) return send(res, 404, { error: 'no such user' });
      r.licenseStatus = b.status === 'approved' ? 'approved' : 'rejected'; save(DB);
      event(`Owner ${r.licenseStatus} the license for runner ${r.name}.`);
      return send(res, 200, { user: pubUser(r) });
    }
    if (url.pathname === '/admin/verifications' && req.method === 'GET') {
      /* Owner-only: BOTH review queues in one response — runner bartending
         licenses (same shape as GET /admin/runners) and customer government
         IDs for age verification. This is one of only two places ID photos
         and dates of birth ever leave the server (the other is the owner's
         own decision endpoints below). Pending reviews sort first. */
      if (me.role !== 'owner') return send(res, 403, { error: 'owner only' });
      const lrank = { submitted: 0, none: 1, approved: 2, rejected: 3 };
      const licenses = DB.users.filter(x => x.role === 'runner')
        .map(r => ({ id: r.id, name: r.name, email: r.email, phone: r.phone || '', licenseStatus: r.licenseStatus,
          licenseImg: r.licenseImg || '', status: r.status || 'active', createdAt: r.createdAt || '',
          ssnOnFile: !!r.ssnEnc, ssnLast4: r.ssnLast4 || null,
          licenseAi: r.licenseAi || { verdict: null, notes: '', checkedAt: null } }))
        .sort((a, b) => ((lrank[a.licenseStatus] !== undefined ? lrank[a.licenseStatus] : 4) - (lrank[b.licenseStatus] !== undefined ? lrank[b.licenseStatus] : 4)) || (a.createdAt < b.createdAt ? 1 : -1));
      const irank = { submitted: 0, rejected: 1, approved: 2 };
      const ids = DB.users.filter(x => x.role === 'customer' && ((x.idStatus && x.idStatus !== 'none') || x.idImg || x.idDob))
        .map(c => ({ id: c.id, name: c.name, email: c.email, photo: c.photo || '', createdAt: c.createdAt || '',
          idStatus: c.idStatus || 'none', idImg: c.idImg || '', idDob: c.idDob || null, status: c.status || 'active',
          idAi: c.idAi || { verdict: null, notes: '', checkedAt: null } }))
        .sort((a, b) => ((irank[a.idStatus] !== undefined ? irank[a.idStatus] : 3) - (irank[b.idStatus] !== undefined ? irank[b.idStatus] : 3)) || (a.createdAt < b.createdAt ? 1 : -1));
      return send(res, 200, { licenses, ids });
    }
    if (url.pathname === '/admin/id-ai' && req.method === 'POST') {
      /* Owner-only: record Muse's advisory AI check of a customer's
         government ID photo — the same pattern as /admin/license-ai. The
         review itself happens outside the server; nothing here generates a
         verdict. dob is the date of birth read off the ID (null when the
         photo is too unclear to read one). Jake's approve/reject via
         /admin/id is still the final call — the AI verdict alone does NOT
         unlock booking. */
      if (me.role !== 'owner') return send(res, 403, { error: 'owner only' });
      const b = await body(req);
      const c = DB.users.find(u => u.id === b.userId);
      if (!c) return send(res, 404, { error: 'no such user' });
      if (!['looks_valid', 'unclear', 'looks_off'].includes(b.verdict)) return send(res, 400, { error: 'verdict must be looks_valid, unclear or looks_off' });
      c.idAi = { verdict: b.verdict, notes: String(b.notes || ''), checkedAt: nowISO() };
      if (Object.prototype.hasOwnProperty.call(b, 'dob')) c.idDob = b.dob ? String(b.dob).slice(0, 20) : null;
      save(DB);
      event(`AI age-verification check for customer ${c.name}: ${b.verdict}`);
      return send(res, 200, { user: pubUser(c) });
    }
    if (url.pathname === '/admin/id' && req.method === 'POST') {
      /* Owner approves or rejects a customer's age verification. Approval
         is what lifts the booking gate on POST /orders. */
      if (me.role !== 'owner') return send(res, 403, { error: 'owner only' });
      const b = await body(req);
      const c = DB.users.find(u => u.id === b.userId);
      if (!c) return send(res, 404, { error: 'no such user' });
      if (c.role !== 'customer') return send(res, 400, { error: 'age verification IDs belong to customers' });
      if (!['approved', 'rejected'].includes(b.status)) return send(res, 400, { error: 'status must be approved or rejected' });
      c.idStatus = b.status; save(DB);
      event(`Owner ${b.status} the age verification ID for customer ${c.name}.`);
      return send(res, 200, { user: pubUser(c) });
    }

    /* ---- Tax Center (owner only) ----
     * Beer Runners are 1099 independent contractors. Earnings = COMPLETED
     * orders (funds released) attributed to the year of the event date:
     * hourly pay at the package midpoint + 100% of app tips. */
    function runnerYearTotals(runnerId, year) {
      const list = DB.orders.filter(o => o.runnerId === runnerId && o.status === 'completed' && !o.refunded
        && String(o.date || '').slice(0, 4) === String(year));
      const pay = list.reduce((s, o) => s + runnerPay(o).mid, 0);
      const tips = list.reduce((s, o) => s + (o.tip || 0), 0);
      return { jobs: list.length, pay: Math.round(pay * 100) / 100, tips: Math.round(tips * 100) / 100,
        total: Math.round((pay + tips) * 100) / 100 };
    }
    if (url.pathname === '/admin/taxpayer' && req.method === 'POST') {
      /* Owner edits the payer block printed on every 1099-NEC. */
      if (me.role !== 'owner') return send(res, 403, { error: 'owner only' });
      const b = await body(req);
      if (!DB.settings) DB.settings = {};
      if (!DB.settings.taxPayer) DB.settings.taxPayer = { name: 'BEERME', address: '', ein: '' };
      if (b.name !== undefined) DB.settings.taxPayer.name = String(b.name).slice(0, 120);
      if (b.address !== undefined) DB.settings.taxPayer.address = String(b.address).slice(0, 300);
      if (b.ein !== undefined) DB.settings.taxPayer.ein = String(b.ein).slice(0, 20);
      save(DB);
      event('Owner updated the 1099 payer info (business name/address/EIN).');
      return send(res, 200, { payer: DB.settings.taxPayer });
    }
    if (url.pathname === '/admin/taxes' && req.method === 'GET') {
      if (me.role !== 'owner') return send(res, 403, { error: 'owner only' });
      const year = parseInt(url.searchParams.get('year'), 10) || new Date().getFullYear();
      const runners = DB.users.filter(x => x.role === 'runner').map(r => {
        const t = runnerYearTotals(r.id, year);
        return { runnerId: r.id, name: r.name, email: r.email, address: r.address || '',
          ssnOnFile: !!r.ssnEnc, ssnLast4: r.ssnLast4 || null, jobs: t.jobs, pay: t.pay, tips: t.tips, total: t.total };
      }).filter(r => r.jobs > 0);
      const payer = (DB.settings && DB.settings.taxPayer) || { name: 'BEERME', address: '', ein: '' };
      return send(res, 200, { year, payer, runners });
    }
    if (url.pathname === '/admin/taxes/1099' && req.method === 'POST') {
      /* THE one place a full SSN is decrypted: owner-only 1099-NEC generation.
         The TIN is returned in this response only — never logged, never in
         any list endpoint. */
      if (me.role !== 'owner') return send(res, 403, { error: 'owner only' });
      const b = await body(req);
      const r = DB.users.find(u => u.id === b.runnerId && u.role === 'runner');
      if (!r) return send(res, 404, { error: 'no such runner' });
      if (!r.ssnEnc) return send(res, 400, { error: 'no SSN on file for this runner — they must add it in their Account tab before a 1099 can be prepared' });
      const year = parseInt(b.year, 10) || new Date().getFullYear();
      const t = runnerYearTotals(r.id, year);
      const payer = (DB.settings && DB.settings.taxPayer) || { name: 'BEERME', address: '', ein: '' };
      const payload = {
        form: '1099-NEC', taxYear: year,
        payer: { name: payer.name, address: payer.address, tin: payer.ein },
        recipient: { name: r.name, address: r.address || '', tin: fmtSSN(decryptSSN(r.ssnEnc)) },
        boxes: { box1_nonemployee_compensation: t.total },
        meta: { pay: t.pay, tips: t.tips, jobs: t.jobs, generatedAt: nowISO(),
          note: 'Prepared by BEERME — file with the IRS by Jan 31 via your accountant or a 1099 filing service.' }
      };
      event(`1099-NEC prepared for ${r.name} (${year}): $${t.total.toFixed(2)}`);
      return send(res, 200, payload);
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, 500, { error: String(e && e.message || e) });
  }
});

server.listen(PORT, () => console.log('BEERME backend listening on port ' + PORT));
