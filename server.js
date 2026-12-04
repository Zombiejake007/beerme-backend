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
 *  - every event is appended to events.jsonl (the owner outbox) and, when
 *    RESEND_API_KEY + OWNER_ALERT_EMAIL are set, emailed to the owner via
 *    the Resend API (see the email block below)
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

/* ---- Email alerts (Resend HTTP API — zero-dependency, Node 18+ fetch) ----
 * Env-gated: set RESEND_API_KEY + OWNER_ALERT_EMAIL to turn sending on.
 *   RESEND_API_KEY    Resend API key (secret — never logged, never stored)
 *   OWNER_ALERT_EMAIL inbox that receives an email for every owner event
 *   MAIL_FROM         sender; default "BEERME <onboarding@resend.dev>" —
 *                     Resend's shared test sender, which can only deliver
 *                     to the Resend account's own email address until a
 *                     sending domain is verified in Resend
 *   RESEND_API_BASE   API base override (tests point this at a local stub)
 * If the key or the owner address is unset, sending is fully disabled and
 * all other behavior is unchanged — events still land in events.jsonl.
 * Sending is fire-and-forget: a mail failure is logged, never thrown, and
 * never blocks or fails the request that triggered the event. */
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const OWNER_ALERT_EMAIL = process.env.OWNER_ALERT_EMAIL || '';
const MAIL_FROM = process.env.MAIL_FROM || 'BEERME <onboarding@resend.dev>';
const RESEND_API_BASE = (process.env.RESEND_API_BASE || 'https://api.resend.com').replace(/\/+$/, '');
const EMAIL_ON = !!(RESEND_API_KEY && OWNER_ALERT_EMAIL);
if (EMAIL_ON) console.log('email alerts: on (owner alerts to ' + OWNER_ALERT_EMAIL + ')');
else console.log('email alerts: off');

function sendEmail(to, subject, textBody, htmlBody) {
  if (!EMAIL_ON) return;
  const payload = { from: MAIL_FROM, to, subject, text: textBody };
  if (htmlBody) payload.html = htmlBody;
  fetch(RESEND_API_BASE + '/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  }).then(async (r) => {
    if (r.ok) { console.log('[email] sent to ' + to + ': ' + subject); return; }
    let detail = 'HTTP ' + r.status;
    try { const j = await r.json(); if (j && (j.message || j.name)) detail += ' - ' + (j.message || j.name); } catch (e) { /* keep the status only */ }
    console.warn('[email] email to ' + to + ' failed: ' + detail);
  }).catch((e) => {
    console.warn('[email] email to ' + to + ' failed: ' + (e && e.message || e));
  });
}
function ownerAlertSummary(text) {
  const s = String(text).replace(/\s+/g, ' ').trim();
  return s.length > 80 ? s.slice(0, 77) + '...' : s;
}
function ownerAlertSubject(text) {
  return 'BEERME: ' + ownerAlertSummary(text);
}

/* ---- Branded HTML email template ----
 * One shell for every email BEERME sends (owner alerts + user emails):
 * dark premium card on a near-black page, blue→pink gradient accent bar,
 * typographic BEERME wordmark (no hosted logo yet, so no external images),
 * the message as clean paragraphs, and a muted footer. Table-based layout
 * with all-inline styles so it renders in Gmail / Apple Mail / Outlook.
 * The plain-text part is always sent alongside (see sendEmail callers) and
 * keeps the original plain format for clients that don't render HTML. */
function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function textToHtmlParagraphs(text) {
  return String(text).split(/\n{2,}/).map(p =>
    '<p style="margin:0 0 14px;">' + escapeHtml(p).replace(/\n/g, '<br>') + '</p>').join('');
}
function renderEmail({ headline, bodyText, kind }) {
  const footer = kind === 'owner'
    ? 'BEERME Owner Alert &bull; Tampa, FL &mdash; you&rsquo;re receiving this because alerts are on for your BEERME owner account.'
    : 'BEERME &bull; Tampa, FL &mdash; We bring the bar to you &mdash; Parties &bull; Weddings &bull; Events.';
  const font = "font-family:Arial,Helvetica,sans-serif;";
  return '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1.0"></head>' +
    '<body style="margin:0;padding:0;background-color:#0a0a16;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#0a0a16;">' +
    '<tr><td align="center" style="padding:28px 12px;">' +
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background-color:#14142a;border:1px solid #26264a;border-radius:12px;overflow:hidden;">' +
    '<tr><td style="height:6px;line-height:6px;font-size:6px;background-color:#7c3aed;background:linear-gradient(90deg,#2563eb 0%,#7c3aed 50%,#ec4899 100%);">&nbsp;</td></tr>' +
    '<tr><td style="padding:28px 36px 0;' + font + '">' +
    '<div style="font-size:30px;font-weight:800;letter-spacing:3px;color:#ffffff;">BEERME</div>' +
    '<div style="margin-top:5px;font-size:13px;letter-spacing:1px;color:#9a9ab5;">We bring the bar to you</div>' +
    '</td></tr>' +
    '<tr><td style="padding:22px 36px 0;' + font + '">' +
    '<div style="font-size:20px;font-weight:700;line-height:1.35;color:#ffffff;">' + escapeHtml(headline) + '</div>' +
    '</td></tr>' +
    '<tr><td style="padding:14px 36px 10px;' + font + 'font-size:15px;line-height:1.65;color:#d9d9e6;">' +
    textToHtmlParagraphs(bodyText) +
    '</td></tr>' +
    '<tr><td style="padding:14px 36px 30px;' + font + '">' +
    '<div style="border-top:1px solid #26264a;padding-top:16px;font-size:12px;line-height:1.55;color:#8b8ba3;">' + footer + '</div>' +
    '</td></tr>' +
    '</table></td></tr></table></body></html>';
}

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
      orders: [], messages: [], withdrawals: [], support: [], supportState: {}, tokens: {}, seq: 1001,
      settings: { taxPayer: { name: 'BEERME', address: '', ein: '' } }
    };
    save(db);
  }
  /* Migrate older data files: guarantee the tax payer settings block exists. */
  if (!db.settings) db.settings = {};
  if (!db.settings.taxPayer) db.settings.taxPayer = { name: 'BEERME', address: '', ein: '' };
  /* Migrate older data files: per-thread Customer Service state for the
     AI-first support inbox (v3.7) — mode/escalation per user thread. */
  if (!db.supportState) db.supportState = {};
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
  const at = nowISO();
  const line = JSON.stringify({ at, text });
  fs.appendFileSync(EVENTS_FILE, line + '\n');
  console.log('[event]', text);
  /* Owner alert email — every owner event also goes to Jake's inbox
     (fire-and-forget; a no-op when email alerts are off). Plain-text part
     keeps the original format; HTML part uses the branded template. */
  if (EMAIL_ON) sendEmail(OWNER_ALERT_EMAIL, ownerAlertSubject(text),
    text + '\n\n' + at + '\n— BEERME backend',
    renderEmail({ kind: 'owner', headline: ownerAlertSummary(text), bodyText: text + '\n\n' + at }));
}
/* An event that also carries a full outbound email (recipient/subject/body)
   in the same events.jsonl outbox. The record is written the moment the
   triggering event happens, and delivery to the recipient is attempted
   immediately via Resend (see the email block above). With the default
   test sender, delivery to most addresses fails until a domain is
   verified — the failure is logged and the queued record stays the
   source of truth. */
function eventMail(type, to, subject, body, text) {
  const line = JSON.stringify({ at: nowISO(), type, email: { to, subject, body }, text });
  fs.appendFileSync(EVENTS_FILE, line + '\n');
  console.log('[event]', text);
  if (EMAIL_ON) sendEmail(to, subject, body,
    renderEmail({ kind: 'user', headline: subject, bodyText: body }));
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
      /* Beer Runners are 1099 independent contractors: BEERME needs their
         SSN to prepare the annual 1099-NEC — but signup does NOT demand it
         up front (Jake, 2026-12-04). The account is created from the basic
         details alone; the SSN is collected afterwards as a post-account
         setup step (POST /me), with its purpose explained first. If one IS
         supplied here it is validated and encrypted exactly the same way.
         Customers are never asked for one. Plaintext never touches disk,
         logs or events. */
      let ssnEnc = null, ssnLast4 = null;
      if (b.role === 'runner' && b.ssn !== undefined && String(b.ssn).trim() !== '') {
        const digits = parseSSN(b.ssn);
        if (!digits) return send(res, 400, { error: 'That Social Security number doesn\'t look valid — use the format 123-45-6789. You can also skip it for now and add it later in your Account tab.' });
        ssnEnc = encryptSSN(digits);
        ssnLast4 = digits.slice(5);
      }
      const u = { id: uid('u'), role: b.role, name: b.name, email: String(b.email).toLowerCase(), pass: b.pass,
        verified: false, status: 'active', verifyCode: String(Math.floor(100000 + Math.random() * 900000)),
        licenseStatus: b.role === 'runner' ? 'none' : 'n/a', licenseImg: '', photo: '', phone: b.phone ? String(b.phone).slice(0, 40) : '', address: '', createdAt: nowISO(),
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

    /* ================= support — AI-first inbox (v3.7) =================
     * The BEERME Assistant (🤖) is the first responder on every Customer
     * Service thread. It answers from the fixed knowledge base below —
     * BEERME's real policies, matched by keyword/intent. Deterministic,
     * no external API. A thread stays in AI mode until it escalates:
     *   - the user asks for a human (human / agent / real person / owner…)
     *   - the message is a complaint, refund demand or no-show report
     *   - the assistant can't answer twice in a row
     *   - the thread is a no-service DISPUTE (starts escalated)
     * Once escalated, the AI goes silent on that thread. Once the OWNER
     * replies, the thread stays human-handled until the owner hands it
     * back via POST /support/handoff.
     * State: DB.supportState[userId] = { mode:'ai'|'human', escalated,
     * ownerReplied, misses, dispute }. Messages carry fromType:
     * 'user' | 'ai' | 'owner' (older messages have no fromType — clients
     * infer it from fromId). */
    if (!DB.supportState) DB.supportState = {};
    const supStateOf = (userId) => {
      if (!DB.supportState[userId]) DB.supportState[userId] = { mode: 'ai', escalated: false, ownerReplied: false, misses: 0, dispute: false };
      return DB.supportState[userId];
    };
    const supPush = (userId, fromId, fromName, fromType, text) => {
      if (!DB.support) DB.support = [];
      const m = { id: uid('s'), userId, fromId, fromName, fromType, text, at: nowISO(), read: false };
      DB.support.push(m);
      return m;
    };
    const aiSay = (userId, text) => supPush(userId, 'ai', 'BEERME Assistant', 'ai', text);
    const escalateThread = (user, st, why) => {
      const was = st.escalated;
      st.escalated = true; st.mode = 'human'; st.misses = 0;
      if (!was) event(`Support escalated: ${user.name} (${user.role}) needs Customer Service — ${why}.`);
    };
    const KB = [
      { id: 'price', re: [/price/, /cost/, /how much/, /package/, /classic pour/, /full bar/, /\bplans?\b/],
        a: "Here are our two packages 🍹\n• The Classic Pour — 4–5 hours, $390\n• The Full Bar Experience — 7–8 hours, $580\nBoth include 1 professional Beer Runner bartender, full mobile bar setup & breakdown, and all the mixers & garnishes. You supply the liquor and ice (there's a host list in the app). The Full Bar Experience is our best value for weddings and big events." },
      { id: 'booking', re: [/how (does|do|to)/, /book/, /booking/, /reserve/, /order a/, /get a bartender/, /how it works/],
        a: "Booking is easy: pick a package (Classic $390 or Full Bar $580), choose your date, time and Tampa address, and check out. A Beer Runner then claims your party from the Job Board — you'll see who accepted, message them right in the app, and track them on the way over. One heads-up: customers must verify they're 21+ with a photo ID in the Account tab before a booking can go through. If no runner accepts by 24 hours before your start time, the booking auto-cancels and you're refunded in full." },
      { id: 'cancel', re: [/cancel/, /refund policy/, /refund/, /reschedule/, /change my (date|booking|party)/],
        a: "Our cancellation rules:\n• Before a runner accepts: you can cancel free, any time.\n• Once a runner accepts: the booking is locked in — no cancellations and no refunds, because your runner has committed to your party.\n• If NO runner accepts by 24 hours before the start: we auto-cancel and refund you in full.\nIf something went wrong with a booking you already had, tell me what happened — or tap 'Talk to a human' and Customer Service will look into it." },
      { id: 'payment', re: [/pay/, /paypal/, /credit card/, /debit/, /checkout/, /venmo/, /cash app/, /charged/],
        a: "Payment happens at checkout in the app — card or PayPal. All customer payments are received through BEERME's business PayPal (" + BUSINESS_PAYPAL + "). Nothing is owed to your runner at the door for the package itself — tips are separate, and 100% of any tip goes to your runner." },
      { id: 'liquor', re: [/liquor/, /alcohol/, /what do i (need|bring|buy)/, /suppl/, /bring/, /\bice\b/, /buy the/, /provide/],
        a: "You supply the liquor — BEERME doesn't sell or supply alcohol. The host list: vodka (1 × 1.75L), white rum (1 × 1.75L), tequila blanco (1 × 1.75L), gin (750ml–1L), bourbon or whiskey (1 × 1.75L), triple sec (750ml) — plus 20–30 lbs of ice, don't forget the ice! 🧊 BEERME brings the mixers, ginger beer, limes and garnishes. Optional extras if you love them: dark rum, mezcal, Aperol, prosecco, beer & wine." },
      { id: 'funds', re: [/when.*(paid|pay|money|funds)/, /get paid/, /funds/, /released/, /pending/, /hold/, /confirm/, /complete/, /auto-complete/],
        a: "Here's how completion and pay work: when the party wraps, your runner taps Complete Job. You then confirm completion in the app — and if you don't confirm within 24 hours, the job auto-completes. Runner pay + tips stay PENDING until the job is fully completed (your confirmation, or the 24-hour auto-complete) — only then do the funds land in the runner's available BEERME PAY balance. It protects you: nobody gets paid for a job that isn't done." },
      { id: 'runnerpay', re: [/runner pay/, /pay rate/, /per hour/, /12\.98/, /\bearn/, /salary/, /wage/, /how much.*(make|paid)/],
        a: "Beer Runners earn $12.98/hour plus 100% of their tips — both app tips and any cash tips at the event. Pay is based on the package booked (Classic 4–5 hrs, Full Bar 7–8 hrs) and lands in the runner's BEERME PAY balance once the job is fully completed." },
      { id: 'becomerunner', re: [/become a/, /be a runner/, /beer runner/, /work for/, /sign up as/, /apply/, /job/, /hiring/, /bartend/],
        a: "Want to pour with us? 🍺 Create a Beer Runner account in the app (Account → sign up as a Beer Runner), verify your email, then upload a photo of your bartending license — the owner reviews it (there's an AI check first to speed things up). Once approved, you pick the gigs you want from the Job Board: $12.98/hr + 100% of tips, work on your own time. You'll need your SSN at signup — it's only used, encrypted, for your annual 1099-NEC tax form." },
      { id: 'license', re: [/licen[cs]e/, /certif/, /approved/, /approval/, /review/],
        a: "Beer Runners must upload a photo of their bartending license before they can take jobs. Every submission gets an AI check (we read the name, issuer and expiry off the photo) and then the owner makes the final approve/reject call in the console. If yours was rejected, re-upload a clearer, uncropped photo of the full license and it goes back into the review queue." },
      { id: 'suspension', re: [/suspend/, /suspension/, /banned/, /kicked off/],
        a: "The strict one: when a runner accepts a job, they've confirmed it — there's no cancelling after accepting. If a runner accepts and doesn't show up, and the customer's no-service claim is confirmed on review, the customer is refunded AND the runner's account is permanently suspended (they're emailed at the address on their account). No appeals — accepting a job is a commitment." },
      { id: 'verify', re: [/verify/, /verification/, /\bid\b/, /\b21\b/, /age/, /driver/, /passport/],
        a: "Florida law: customers must be 21+ and prove it before booking. In the Account tab, open 'Age verification (21+)' and upload a clear photo of your driver's license or state ID. Our AI check reads the date of birth off it, and the owner approves it — then you're unlocked to book. Your ID photo and birthdate are used only for age verification; we never sell that data." },
      { id: 'withdraw', re: [/withdraw/, /cash out/, /payout/, /beerme pay/, /balance/, /transfer/],
        a: "Runners: your money lives in BEERME PAY (Account tab). Completed-job pay + app tips become your Available balance once the job fully completes; request a withdrawal of $10 or more to your payout method on file (bank, PayPal or Cash App). Pending money can't be withdrawn yet — it releases the moment the job completes (customer confirms, or the 24-hour auto-complete fires)." },
      { id: 'area', re: [/area/, /where/, /tampa/, /serve/, /location/, /come to/, /travel/],
        a: "We serve Tampa, FL and the immediate Tampa Bay area — house parties, birthdays, weddings and events. Book with your Tampa address in the app and a local Beer Runner will claim the job. Outside Tampa? We're Tampa-only while we grow — watch this space. 🌴" },
      { id: 'tip', re: [/tip/, /gratuity/],
        a: "Tips: 100% of every tip goes to your Beer Runner — on top of their $12.98/hr. You can tip in the app when you confirm completion (and cash at the event is fine too). App tips are taxed like regular pay — they're included in the runner's annual 1099-NEC totals." },
      { id: 'drinks', re: [/drink/, /menu/, /cocktail/, /margarita/, /mojito/, /recipe/],
        a: "Our house menu has 9 drinks: Moscow Mule, Classic Margarita, Mojito, Old Fashioned, Cosmopolitan, Whiskey Sour, Rum Punch, Tequila Sunrise and Cucumber Gin Cooler. 🍸 Runners carry the full recipes in the app (Account → Drink Menu) — and they'll happily work with the liquor you've got on hand." },
      { id: 'secondrunner', re: [/second runner/, /2 runners/, /two runners/, /another runner/, /big party/, /guests/, /large/],
        a: "Big crowd? At 40+ guests the app will ask if you want a second Beer Runner — two bartenders keep the drinks flowing at big parties and weddings. The owner confirms the second-runner add-on for your booking, so book as normal and we'll sort it with you." }
    ];
    const HUMAN_RE = /\b(human|real person|actual person|real human|agent|representative|someone real|talk to a person|talk to someone|the owner|owner|jake|customer service)\b/;
    const COMPLAINT_RE = /(refund me|my money back|money back|did ?n[o']t show|never showed|no[- ]show|did ?n[o']t receive|never came|did ?n[o']t come|did ?n[o']t arrive|never arrived|no service|did ?n[o']t get (my )?service|scam|fraud|charge ?back|lawsuit|terrible|awful|worst|unacceptable|not happy|complain|report a problem|i want to report)/;
    const aiRespond = (user, text, st, replies) => {
      const t = ' ' + text.toLowerCase() + ' ';
      if (HUMAN_RE.test(t)) {
        escalateThread(user, st, 'user asked for a human');
        replies.push(aiSay(user.id, "No problem at all — you're in line for Customer Service. 🙋 Jake's team will reply right here in this chat, and they'll see everything we've talked about. Feel free to add any details while you wait."));
        return;
      }
      if (COMPLAINT_RE.test(t)) {
        escalateThread(user, st, 'complaint / refund / no-show report');
        replies.push(aiSay(user.id, "I'm really sorry you're dealing with that. I've flagged this for Customer Service right away — you're in line, and Jake's team will check into it here. If this is about a booking where your runner didn't show: you can also file the no-service report straight from the order in My Orders — if the claim checks out, you're refunded in full and the runner is suspended."));
        return;
      }
      let best = null, bestScore = 0;
      for (const k of KB) {
        let s = 0;
        for (const re of k.re) if (re.test(t)) s++;
        if (s > bestScore) { bestScore = s; best = k; }
      }
      if (best) {
        st.misses = 0;
        replies.push(aiSay(user.id, best.a));
        return;
      }
      if (/^\s*(hi|hey|hello|yo|good (morning|afternoon|evening))\b/.test(text.toLowerCase())) {
        st.misses = 0;
        replies.push(aiSay(user.id, "Hi " + user.name.split(' ')[0] + "! 👋 I'm the BEERME Assistant — I can answer instantly about packages & prices, how booking works, cancellations, runner pay, ID verification and more. What can I do for you?"));
        return;
      }
      if (/\b(thanks|thank you|thx|awesome|perfect|great|cool|nice one)\b/.test(t)) {
        st.misses = 0;
        replies.push(aiSay(user.id, "Anytime! 🍻 Anything else — packages, booking, cancellations — just ask. And if you ever need a human, just say the word."));
        return;
      }
      st.misses = (st.misses || 0) + 1;
      if (st.misses >= 2) {
        escalateThread(user, st, 'assistant could not answer twice in a row');
        replies.push(aiSay(user.id, "That one's beyond me too — I'm passing you to Customer Service now. 🙋 You're in line, and Jake's team will reply right here. Sorry I couldn't crack it!"));
      } else {
        replies.push(aiSay(user.id, "Hmm, I don't have an answer for that one. I know BEERME's packages & prices, booking, cancellation rules, runner pay, withdrawals and ID verification inside out — try me on one of those. Or just say 'human' and I'll bring in Customer Service."));
      }
    };

    if (url.pathname === '/support' && req.method === 'POST') {
      const b = await body(req);
      const text = String(b.text || '').trim();
      if (!text) return send(res, 400, { error: 'empty message' });
      if (!DB.support) DB.support = [];
      if (me.role === 'owner') {
        const target = DB.users.find(x => x.id === b.userId);
        if (!target) return send(res, 404, { error: 'user not found' });
        const m = supPush(target.id, me.id, 'Customer Service', 'owner', text);
        const tst = supStateOf(target.id);
        tst.mode = 'human'; tst.ownerReplied = true;   // once the owner replies, the thread stays human-handled until hand-back
        save(DB);
        event(`Owner replied to ${target.name} in support.`);
        return send(res, 201, { message: m, state: tst });
      }
      const m = supPush(me.id, me.id, me.name, 'user', text);
      event(`${me.name} (${me.role}) sent BEERME a support message: "${text.slice(0, 80)}"`);
      const st = supStateOf(me.id);
      const replies = [];
      if (text.indexOf('DISPUTE') >= 0) {
        /* No-service disputes start escalated: one AI acknowledgement, then Jake's. */
        if (!st.dispute) {
          st.dispute = true;
          replies.push(aiSay(me.id, "🚩 Your no-service dispute is filed and flagged for Customer Service. Jake's team will check into it — if the claim is true, you'll be refunded in full. They'll reply right here."));
        }
        escalateThread(me, st, 'no-service dispute filed');
      } else if (st.mode === 'ai' && !st.escalated) {
        aiRespond(me, text, st, replies);
      }
      save(DB);
      return send(res, 201, { message: m, replies, state: st });
    }
    if (url.pathname === '/support' && req.method === 'GET') {
      const all = DB.support || [];
      if (me.role === 'owner') return send(res, 200, { support: all, states: DB.supportState || {} });
      return send(res, 200, { support: all.filter(m => m.userId === me.id), state: supStateOf(me.id) });
    }
    if (url.pathname === '/support/handoff' && req.method === 'POST') {
      if (me.role !== 'owner') return send(res, 403, { error: 'owner only' });
      const b = await body(req);
      const target = DB.users.find(x => x.id === b.userId);
      if (!target) return send(res, 404, { error: 'user not found' });
      const st = supStateOf(target.id);
      st.mode = 'ai'; st.escalated = false; st.ownerReplied = false; st.misses = 0;
      aiSay(target.id, "Hi again! 👋 The BEERME Assistant is back on this chat — ask me anything about packages, booking, cancellations, runner pay or verification, and I'll bring in Customer Service whenever you need a human.");
      save(DB);
      event(`Owner handed support for ${target.name} back to the BEERME Assistant.`);
      return send(res, 200, { state: st });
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
