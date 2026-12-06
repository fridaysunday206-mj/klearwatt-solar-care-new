'use strict';
// KlearWatt Solar Care - website + Paystack payments. Zero npm dependencies. Needs Node 22.13+.
const http = require('node:http'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const os = require('node:os');
try { for (const l of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) { const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, ''); } } catch {}
const E = k => process.env[k] || '';
const PORT = +E('PORT') || 3000, APP_URL = (E('APP_URL') || `http://localhost:${PORT}`).replace(/\/$/, '');
const PS_BASE = E('PAYSTACK_BASE_URL') || 'https://api.paystack.co';
const SECRET = E('SESSION_SECRET');
if (SECRET.length < 24) { console.error('Set SESSION_SECRET (24+ random characters) in .env'); process.exit(1); }
const PUB = path.join(__dirname, 'public');

// ---------- database ----------
const db = new DatabaseSync(E('DB_PATH') || path.join(__dirname, 'data.db'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, phone TEXT, pass TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'customer', created_at TEXT);
CREATE TABLE IF NOT EXISTS packages(id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, frequency TEXT, price_kobo INTEGER, plan_code TEXT, plan_amount_kobo INTEGER, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS bookings(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), package_id INTEGER NOT NULL REFERENCES packages(id), address TEXT, panels INTEGER, pref_date TEXT, access TEXT, notes TEXT, amount_kobo INTEGER, status TEXT NOT NULL DEFAULT 'requested', payment_status TEXT NOT NULL DEFAULT 'unpaid', plan_code TEXT, subscription_code TEXT, subscription_status TEXT, subscription_email_token TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY, reference TEXT UNIQUE NOT NULL, booking_id INTEGER REFERENCES bookings(id), user_id INTEGER REFERENCES users(id), amount_kobo INTEGER NOT NULL, method TEXT NOT NULL, status TEXT NOT NULL, auth_url TEXT, receipt_no TEXT UNIQUE, note TEXT, gateway_id TEXT, paid_at TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS webhook_events(key TEXT PRIMARY KEY, type TEXT, received_at TEXT);
CREATE TABLE IF NOT EXISTS quote_requests(id INTEGER PRIMARY KEY, customer_type TEXT NOT NULL, name TEXT NOT NULL, phone TEXT NOT NULL, email TEXT, organisation TEXT, site_type TEXT, panel_count INTEGER, mounting TEXT, access TEXT, address TEXT NOT NULL, frequency TEXT, preferred_date TEXT, notes TEXT, status TEXT NOT NULL DEFAULT 'new', quote_kobo INTEGER, created_at TEXT NOT NULL, updated_at TEXT);
CREATE TABLE IF NOT EXISTS job_photos(id INTEGER PRIMARY KEY, booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE, phase TEXT NOT NULL CHECK(phase IN ('before','after')), mime TEXT NOT NULL CHECK(mime IN ('image/jpeg','image/png','image/webp')), data BLOB NOT NULL, uploaded_at TEXT NOT NULL);`);
// Safe migrations for existing production databases.
const bookingColumns = db.prepare('PRAGMA table_info(bookings)').all();
if (!bookingColumns.some(c => c.name === 'subscription_email_token')) db.exec('ALTER TABLE bookings ADD COLUMN subscription_email_token TEXT');
// Add fields for private quotation tracking without disturbing existing customer requests.
const quoteColumns = db.prepare('PRAGMA table_info(quote_requests)').all();
if (!quoteColumns.some(c => c.name === 'token_hash')) db.exec('ALTER TABLE quote_requests ADD COLUMN token_hash TEXT');
if (!quoteColumns.some(c => c.name === 'quote_message')) db.exec('ALTER TABLE quote_requests ADD COLUMN quote_message TEXT');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS quote_requests_token_hash_idx ON quote_requests(token_hash) WHERE token_hash IS NOT NULL');

// Business settings (editable by the admin). Defaults equal the details already shown on the site.
db.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT)');
db.exec("CREATE TABLE IF NOT EXISTS site_photos(slot TEXT PRIMARY KEY CHECK(slot IN ('residential','commercial')), mime TEXT NOT NULL, data BLOB NOT NULL, caption TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL)");
db.exec('CREATE TABLE IF NOT EXISTS service_reports(booking_id INTEGER PRIMARY KEY REFERENCES bookings(id) ON DELETE CASCADE, panels_cleaned INTEGER NOT NULL, cleaned_on TEXT NOT NULL, notes TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)');
const SETTING_DEFAULTS = { business_name: 'KlearWatt Solar Care', tagline: 'Dust Off. Power On.', phone: '07087942034', whatsapp: '09037885738', email: 'fridaysunday206@gmail.com', service_area: 'Karu LGA, Nasarawa State', receipt_footer: '' };
const SETTING_MAX = { business_name: 80, tagline: 80, phone: 20, whatsapp: 20, email: 120, service_area: 120, receipt_footer: 200 };
function getSettings() { const s = { ...SETTING_DEFAULTS }; for (const r of db.prepare('SELECT key,value FROM settings').all()) if (r.key in s) s[r.key] = r.value; return s; }

// Prices are NOT invented: they start empty and are set by the admin.
for (const [n, k, f] of [['Every two weeks', 'subscription', 'biweekly'], ['Weekly', 'subscription', 'weekly'], ['One-time cleaning', 'one_time', 'once']])
  db.prepare('INSERT OR IGNORE INTO packages(name,kind,frequency) VALUES(?,?,?)').run(n, k, f);
const now = () => new Date().toISOString();
const tx = f => { db.exec('BEGIN IMMEDIATE'); try { const r = f(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };

// ---------- auth helpers ----------
const hash = p => { const s = crypto.randomBytes(16); return s.toString('hex') + ':' + crypto.scryptSync(p, s, 64).toString('hex'); };
const check = (p, h) => { const [s, k] = h.split(':'); const a = crypto.scryptSync(p, Buffer.from(s, 'hex'), 64), b = Buffer.from(k, 'hex'); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('hex');
const quoteTokenHash = token => crypto.createHash('sha256').update(token).digest('hex');
// Optional Resend email alert. Quote requests are saved even if notification delivery fails.
async function notifyNewQuote(id, d) {
  const key = E('RESEND_API_KEY'), to = E('QUOTE_ALERT_EMAIL') || E('ADMIN_EMAIL'), from = E('QUOTE_ALERT_FROM');
  if (!key || !to || !from) return { configured: false };
  const safe = v => String(v == null ? '' : v).replace(/[<>]/g, '');
  const textBody = [
    'A new KlearWatt Solar Care quotation request has been received.',
    '',
    'Request #: ' + id,
    'Customer: ' + safe(d.name),
    'Type: ' + safe(d.customer_type),
    'Phone: ' + safe(d.phone),
    'Email: ' + safe(d.email),
    'Site: ' + safe(d.address),
    'Panels: ' + safe(d.panel_count || 'Not stated'),
    'Preferred schedule: ' + safe(d.frequency || 'Not stated'),
    'Preferred date: ' + safe(d.preferred_date || 'Not stated'),
    '',
    'Open the KlearWatt admin dashboard to review and respond.'
  ].join('\n');
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject: 'New KlearWatt quote request #' + id, text: textBody })
    });
    if (!response.ok) throw new Error('Resend returned HTTP ' + response.status);
    return { configured: true, sent: true };
  } catch (error) {
    console.error('Quote alert email failed:', error.message);
    return { configured: true, sent: false };
  }
}
const sameStr = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const mkCookie = uid => { const v = uid + '.' + (Date.now() + 7 * 864e5); return `kw=${v}.${sign(v)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800${APP_URL.startsWith('https') ? '; Secure' : ''}`; };
const clearCookie = 'kw=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0';
function userFrom(req) {
  const c = (req.headers.cookie || '').split(/;\s*/).find(x => x.startsWith('kw='));
  if (!c) return null;
  const [uid, exp, sig] = c.slice(3).split('.');
  if (!sig || +exp < Date.now() || !sameStr(sig, sign(uid + '.' + exp))) return null;
  return db.prepare('SELECT id,name,email,phone,role FROM users WHERE id=?').get(+uid) || null;
}
const hits = new Map();
// Railway's proxy appends the address it received each request from to X-Forwarded-For. Taking the entry that many hops from the right
// uses that proxy-written address, so a visitor cannot choose it. Set TRUST_PROXY_HOPS=0 only when no proxy sits in front of the app.
const TRUST_HOPS = /^\d+$/.test(E('TRUST_PROXY_HOPS')) ? Number(E('TRUST_PROXY_HOPS')) : 1;
function clientIp(req) {
  const socketIp = req.socket.remoteAddress || 'unknown';
  if (TRUST_HOPS === 0) return socketIp;
  const chain = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
  return chain.length >= TRUST_HOPS ? chain[chain.length - TRUST_HOPS] : socketIp;
}
// Remove expired rate-limit windows (at most once a minute) so the maps cannot grow without bound.
let lastSweep = 0;
function sweepHits(t) {
  if (t - lastSweep < 6e4) return;
  lastSweep = t;
  for (const m of [hits, quoteLookupHits]) for (const [k, h] of m) if (h.r < t) m.delete(k);
}
function limit(req) { const ip = clientIp(req), t = Date.now(); sweepHits(t); let h = hits.get(ip); if (!h || h.r < t) h = { n: 0, r: t + 9e5 }; if (++h.n > 20) throw new HttpError(429, 'Too many attempts. Try again in 15 minutes.'); hits.set(ip, h); }

class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const toKobo = n => { const v = Math.round(Number(n) * 100); if (!Number.isFinite(v) || v <= 0 || v > 1e11) throw new HttpError(400, 'Enter a valid amount in naira'); return v; };
const str = (v, max = 300) => String(v == null ? '' : v).trim().slice(0, max);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Date fields are optional, but when given they must be a real calendar date in YYYY-MM-DD form.
const isIsoDate = v => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v); if (!m) return false; const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])); return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3]; };
const optionalDate = v => { const s = str(v, 20); if (s && !isIsoDate(s)) throw new HttpError(400, 'Enter the preferred date as a real calendar date in the form YYYY-MM-DD.'); return s; };

// ---------- Paystack ----------
async function ps(method, p, body) {
  if (!E('PAYSTACK_SECRET_KEY')) throw new HttpError(503, 'Online payment is not set up yet. Please pay by cash or transfer, or contact us.');
  let r, j;
  try {
    r = await fetch(PS_BASE + p, { method, headers: { Authorization: 'Bearer ' + E('PAYSTACK_SECRET_KEY'), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    j = await r.json();
  } catch { throw new HttpError(502, 'Could not reach Paystack. Please try again.'); }
  if (!r.ok || j.status === false) throw new HttpError(502, 'Paystack: ' + (j.message || 'request failed'));
  return j.data;
}
const getPay = ref => db.prepare('SELECT * FROM payments WHERE reference=?').get(ref);
function markSuccess(ref, gwId) { // atomic + idempotent: only the first caller flips the payment
  return tx(() => {
    const p = getPay(ref);
    if (!p || p.status === 'success') return false;
    const t = now();
    db.prepare("UPDATE payments SET status='success',gateway_id=?,paid_at=?,receipt_no=? WHERE id=?").run(gwId == null ? null : String(gwId), t, `KW-${t.slice(0, 4)}-${String(p.id).padStart(6, '0')}`, p.id);
    if (p.booking_id) db.prepare("UPDATE bookings SET payment_status='paid',status=CASE WHEN status='requested' THEN 'confirmed' ELSE status END WHERE id=?").run(p.booking_id);
    return true;
  });
}
// Ask Paystack (server-to-server) what really happened. Only a verified success with matching amount/currency marks paid.
// final=true (customer returned / admin re-check): 'abandoned' means cancelled. final=false (double-click, webhook): an unpaid checkout may still be open, so never cancel it.
async function syncPayment(ref, final = true) {
  let p = getPay(ref);
  if (!p) return null;
  if (p.status === 'success' || p.method !== 'paystack') return p;
  const d = await ps('GET', '/transaction/verify/' + encodeURIComponent(ref));
  if (d.status === 'success') {
    if (d.reference !== ref || d.amount !== p.amount_kobo || d.currency !== 'NGN') db.prepare("UPDATE payments SET status='flagged',note=? WHERE reference=? AND status<>'success'").run(`Reference/amount/currency mismatch: expected ${ref}, ${p.amount_kobo} NGN, got ${d.reference}, ${d.amount} ${d.currency}`, ref);
    else markSuccess(ref, d.id);
  } else if (d.status === 'failed') db.prepare("UPDATE payments SET status='failed' WHERE reference=? AND status='pending'").run(ref);
  else if (d.status === 'abandoned' && final) db.prepare("UPDATE payments SET status='cancelled' WHERE reference=? AND status='pending'").run(ref);
  return getPay(ref);
}
function verifyModernPaystackSignature(raw, header, secret, now = Math.floor(Date.now() / 1000)) {
  if (!Buffer.isBuffer(raw) || typeof header !== 'string' || !secret) return false;
  let timestamp = null;
  const signatures = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const name = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (name === 't') {
      if (timestamp !== null || !/^\d+$/.test(value)) return false;
      timestamp = Number(value);
    } else if (name === 'v1') {
      const j = value.indexOf(':');
      if (j !== -1) signatures.push(value.slice(j + 1));
    }
  }
  if (timestamp === null || signatures.length === 0 || Math.abs(now - timestamp) > 300) return false;
  const expected = crypto.createHmac('sha512', secret).update(String(timestamp) + '.').update(raw).digest('hex');
  return signatures.some(sig => /^[0-9a-f]{128}$/.test(sig) && sameStr(sig, expected));
}
const payable = b => b.kind === 'subscription' ? b.price_kobo : b.amount_kobo;
function canPay(b) {
  const amt = payable(b);
  if (!amt || amt <= 0) return false;
  if (b.kind === 'subscription') return !!b.plan_code_pkg && !b.subscription_code && !['active','non_renewing'].includes(b.subscription_status);
  return b.payment_status !== 'paid';
}
const BK = `SELECT b.*, p.name plan, p.kind, p.frequency, p.price_kobo, p.plan_code plan_code_pkg FROM bookings b JOIN packages p ON p.id=b.package_id`;
const shapeBooking = b => ({ id: b.id, plan: b.plan, kind: b.kind, frequency: b.frequency, address: b.address, panels: b.panels, pref_date: b.pref_date, status: b.status, payment_status: b.payment_status, subscription_status: b.subscription_status, amount_kobo: payable(b) || null, can_pay: canPay(b), created_at: b.created_at });
const shapePay = p => ({ id: p.id, reference: p.reference, booking_id: p.booking_id, plan: p.plan, amount_kobo: p.amount_kobo, method: p.method, status: p.status, receipt_no: p.receipt_no, paid_at: p.paid_at, created_at: p.created_at, note: p.note });

// ---------- webhook event handling ----------
async function handleEvent(type, d) {
  const email = ((d.customer && d.customer.email) || '').toLowerCase();
  const planCode = d.plan && (d.plan.plan_code || (typeof d.plan === 'string' ? d.plan : null));
  const bookingFor = () => db.prepare('SELECT b.id,b.user_id FROM bookings b JOIN users u ON u.id=b.user_id WHERE u.email=? AND b.plan_code=? ORDER BY b.id DESC').get(email, planCode);
  if (type === 'charge.success') {
    if (!d.reference) return;
    if (!getPay(d.reference)) { // subscription renewal created by Paystack
      if (!planCode) return;
      const b = bookingFor(); if (!b) return;
      db.prepare("INSERT OR IGNORE INTO payments(reference,booking_id,user_id,amount_kobo,method,status,note,created_at) VALUES(?,?,?,?,'paystack','pending','Subscription renewal',?)").run(d.reference, b.id, b.user_id, d.amount, now());
    }
    await syncPayment(d.reference, false); // never trust the webhook body alone: re-verify with Paystack
  } else if (type === 'subscription.create') {
    const b = planCode && bookingFor();
    if (b) db.prepare("UPDATE bookings SET subscription_code=?,subscription_status='active',subscription_email_token=? WHERE id=?").run(d.subscription_code, str(d.email_token, 300) || null, b.id);
  } else if (type === 'invoice.payment_failed') {
    const code = d.subscription && d.subscription.subscription_code;
    const b = code && db.prepare('SELECT id,user_id FROM bookings WHERE subscription_code=?').get(code);
    if (b) {
      db.prepare("UPDATE bookings SET payment_status='past_due' WHERE id=?").run(b.id);
      db.prepare("INSERT OR IGNORE INTO payments(reference,booking_id,user_id,amount_kobo,method,status,note,created_at) VALUES(?,?,?,?,'paystack','failed','Subscription renewal failed',?)").run('INV-' + (d.invoice_code || d.id || crypto.randomBytes(4).toString('hex')), b.id, b.user_id, d.amount || 0, now());
    }
  } else if (type === 'subscription.disable' || type === 'subscription.not_renew') {
    db.prepare("UPDATE bookings SET subscription_status='cancelled' WHERE subscription_code=?").run(d.subscription_code);
  }
}

// ---------- routes ----------
const routes = [];
const route = (m, pat, auth, fn, raw = false) => routes.push({ m, re: new RegExp('^' + pat.replace(/:\w+/g, '([^/]+)') + '$'), auth, fn, raw });
const pubUser = u => ({ id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role });

route('POST', '/api/register', null, c => {
  limit(c.req);
  const name = str(c.data.name, 80), email = str(c.data.email, 120).toLowerCase(), phone = str(c.data.phone, 30), pw = String(c.data.password || '');
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'Enter your name and a valid email');
  if (pw.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) throw new HttpError(409, 'That email is already registered. Please log in.');
  const id = db.prepare('INSERT INTO users(name,email,phone,pass,created_at) VALUES(?,?,?,?,?)').run(name, email, phone, hash(pw), now()).lastInsertRowid;
  c.hdr['Set-Cookie'] = mkCookie(id);
  return pubUser(db.prepare('SELECT * FROM users WHERE id=?').get(id));
});
route('POST', '/api/login', null, c => {
  limit(c.req);
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(str(c.data.email, 120).toLowerCase());
  if (!u || !check(String(c.data.password || ''), u.pass)) throw new HttpError(401, 'Wrong email or password');
  c.hdr['Set-Cookie'] = mkCookie(u.id);
  return pubUser(u);
});
route('POST', '/api/logout', null, c => { c.hdr['Set-Cookie'] = clearCookie; return {}; });
route('GET', '/api/me', null, c => c.u ? pubUser(c.u) : { guest: true });
route('GET', '/api/packages', null, () => db.prepare('SELECT name,kind,frequency,price_kobo FROM packages WHERE active=1').all());

// Public quotation enquiries are stored for the admin team; they are not bookings or payments.
route('POST', '/api/quote-requests', null, async c => {
  limit(c.req);
  const d = c.data;
  const type = ['residential', 'commercial'].includes(d.customer_type) ? d.customer_type : null;
  const name = str(d.name, 80), phone = str(d.phone, 30), address = str(d.address, 240);
  if (!type || !name || !phone || !address) throw new HttpError(400, 'Choose residential or commercial and provide your name, phone and site address.');
  if (d.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(str(d.email, 120))) throw new HttpError(400, 'Enter a valid email address or leave it blank.');
  const count = d.panel_count === '' || d.panel_count == null ? null : Number(d.panel_count);
  if (count != null && (!Number.isInteger(count) || count < 1 || count > 10000000)) throw new HttpError(400, 'Enter a valid panel count.');
  const token = crypto.randomBytes(32).toString('base64url');
  const id = db.prepare(`INSERT INTO quote_requests(customer_type,name,phone,email,organisation,site_type,panel_count,mounting,access,address,frequency,preferred_date,notes,created_at,updated_at,token_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(type, name, phone, str(d.email, 120).toLowerCase(), str(d.organisation, 120), str(d.site_type, 100), count, str(d.mounting, 60), str(d.access, 60), address, str(d.frequency, 60), optionalDate(d.preferred_date), str(d.notes, 1000), now(), now(), quoteTokenHash(token)).lastInsertRowid;
  const alert = await notifyNewQuote(id, d);
  return { ok: true, request_id: id, tracking_url: APP_URL + '/track-quote.html?t=' + token, message: 'Your quotation request has been received. Save your private tracking link to check its progress.', notification: alert.sent ? 'sent' : alert.configured ? 'failed' : 'not_configured' };
});

// A high-entropy private link lets a customer check their own quotation without creating an account.
// Only the token hash is stored. The response deliberately excludes contact details, full address and internal notes.
route('GET', '/api/quote-tracking/:token', null, c => {
  limit(c.req);
  const token = str(c.m[1], 64);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new HttpError(404, 'Quotation tracking link not found.');
  const q = db.prepare('SELECT id,customer_type,site_type,panel_count,frequency,status,quote_kobo,quote_message,created_at,updated_at FROM quote_requests WHERE token_hash=?').get(quoteTokenHash(token));
  if (!q) throw new HttpError(404, 'Quotation tracking link not found.');
  return q;
});

// Allow a customer who did not create an account (or lost the private link) to find a request
// using its request number and the same phone number submitted on the quotation form.
// Return only customer-facing fields; never expose the phone, email, address or internal notes.
const quoteLookupHits = new Map();
function limitQuoteLookup(req) {
  const ip = clientIp(req), t = Date.now(); sweepHits(t);
  let h = quoteLookupHits.get(ip);
  if (!h || h.r < t) h = { n: 0, r: t + 9e5 };
  if (++h.n > 5) throw new HttpError(429, 'Too many lookup attempts. Please try again in 15 minutes.');
  quoteLookupHits.set(ip, h);
}
route('POST', '/api/quote-tracking-lookup', null, c => {
  limitQuoteLookup(c.req);
  const idText = str(c.data.request_id, 12);
  const phoneDigits = v => String(v == null ? '' : v).replace(/\D/g, '').slice(-10);
  const phone = phoneDigits(c.data.phone);
  if (!/^\d{1,10}$/.test(idText) || Number(idText) < 1 || !/^\d{10}$/.test(phone)) {
    throw new HttpError(400, 'Enter your request number and the phone number used on the quotation form.');
  }
  const q = db.prepare('SELECT id,phone,customer_type,site_type,panel_count,frequency,status,quote_kobo,quote_message,created_at,updated_at FROM quote_requests WHERE id=?').get(Number(idText));
  const storedPhone = q ? phoneDigits(q.phone) : '';
  if (!q || !sameStr(phone, storedPhone)) {
    throw new HttpError(404, 'We could not find a request matching those details. Check the request number and phone number.');
  }
  return {
    id: q.id, customer_type: q.customer_type, site_type: q.site_type, panel_count: q.panel_count,
    frequency: q.frequency, status: q.status, quote_kobo: q.quote_kobo, quote_message: q.quote_message,
    created_at: q.created_at, updated_at: q.updated_at
  };
});

route('POST', '/api/bookings', 'user', c => {
  const pk = db.prepare('SELECT * FROM packages WHERE name=? AND active=1').get(str(c.data.plan));
  if (!pk) throw new HttpError(400, 'Choose a service option');
  const address = str(c.data.address, 200); if (!address) throw new HttpError(400, 'Address is required');
  const panels = Math.max(0, parseInt(c.data.panels, 10) || 0) || null;
  const amount = pk.kind === 'one_time' ? pk.price_kobo : null; // default from admin price if set; admin may quote per job
  const id = db.prepare('INSERT INTO bookings(user_id,package_id,address,panels,pref_date,access,notes,amount_kobo,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(c.u.id, pk.id, address, panels, optionalDate(c.data.date), str(c.data.access, 40), str(c.data.notes, 600), amount, now()).lastInsertRowid;
  if (!c.u.phone && c.data.phone) db.prepare('UPDATE users SET phone=? WHERE id=?').run(str(c.data.phone, 30), c.u.id);
  return shapeBooking(db.prepare(BK + ' WHERE b.id=?').get(id));
});
route('GET', '/api/bookings', 'user', c => db.prepare(BK + ' WHERE b.user_id=? ORDER BY b.id DESC').all(c.u.id).map(shapeBooking));
// Cancellation is initiated by the booking owner. The Paystack email token is never returned to the browser.
route('POST', '/api/bookings/:id/cancel-subscription', 'user', async c => {
  const b = db.prepare('SELECT id,subscription_code,subscription_status,subscription_email_token FROM bookings WHERE id=? AND user_id=?').get(+c.m[1], c.u.id);
  if (!b) throw new HttpError(404, 'Booking not found');
  if (b.subscription_status === 'cancelled' || b.subscription_status === 'non_renewing') return { ok: true, status: b.subscription_status };
  if (b.subscription_status !== 'active' || !b.subscription_code) throw new HttpError(409, 'There is no active subscription to cancel.');
  if (!b.subscription_email_token) throw new HttpError(409, 'Cancellation is not available for this older subscription. Please contact KlearWatt for help.');
  await ps('POST', '/subscription/disable', { code: b.subscription_code, token: b.subscription_email_token });
  db.prepare("UPDATE bookings SET subscription_status='non_renewing' WHERE id=?").run(b.id);
  return { ok: true, status: 'non_renewing' };
});
route('GET', '/api/bookings/:id/photos', 'user', c => {
  const id = +c.m[1];
  if (!db.prepare('SELECT 1 FROM bookings WHERE id=? AND user_id=?').get(id, c.u.id)) throw new HttpError(404, 'Booking not found');
  return db.prepare('SELECT id,phase,mime,uploaded_at FROM job_photos WHERE booking_id=? ORDER BY id').all(id);
});
route('GET', '/api/job-photos/:id', 'user', c => {
  const p = db.prepare('SELECT p.mime,p.data,b.user_id FROM job_photos p JOIN bookings b ON b.id=p.booking_id WHERE p.id=?').get(+c.m[1]);
  if (!p || (p.user_id !== c.u.id && c.u.role !== 'admin')) throw new HttpError(404, 'Photo not found');
  return { image: p };
});
route('GET', '/api/payments', 'user', c => db.prepare('SELECT y.*, p.name plan FROM payments y LEFT JOIN bookings b ON b.id=y.booking_id LEFT JOIN packages p ON p.id=b.package_id WHERE y.user_id=? AND y.status<>\'pending\' ORDER BY y.id DESC').all(c.u.id).map(shapePay));

// Pay Now: the amount is ALWAYS taken from the database, never from the browser.
route('POST', '/api/bookings/:id/pay', 'user', async c => {
  const b = db.prepare(BK + ' WHERE b.id=? AND b.user_id=?').get(+c.m[1], c.u.id);
  if (!b) throw new HttpError(404, 'Booking not found');
  if (b.kind === 'subscription' ? (!!b.subscription_code || ['active','non_renewing'].includes(b.subscription_status)) : b.payment_status === 'paid') throw new HttpError(409, b.kind === 'subscription' ? 'This subscription has already been started for this booking. Please create a new booking to subscribe again.' : 'This booking is already paid.');
  const amount = payable(b);
  if (!amount) throw new HttpError(400, 'Your price has not been confirmed yet. We will send you a quote first.');
  if (b.kind === 'subscription' && !b.plan_code_pkg) throw new HttpError(400, 'This subscription is not ready for online payment yet. Please contact us.');
  const open = db.prepare("SELECT * FROM payments WHERE booking_id=? AND method='paystack' AND status='pending' AND auth_url IS NOT NULL AND created_at>? ORDER BY id DESC").get(b.id, new Date(Date.now() - 30 * 6e4).toISOString());
  if (open) { // do not create a second charge while one is open
    const fresh = await syncPayment(open.reference, false);
    if (fresh.status === 'success') throw new HttpError(409, 'This booking is already paid.');
    if (fresh.status === 'pending') return { authorization_url: fresh.auth_url, reference: fresh.reference, reused: true };
  }
  const ref = 'KW-' + crypto.randomBytes(9).toString('hex');
  db.prepare("INSERT INTO payments(reference,booking_id,user_id,amount_kobo,method,status,created_at) VALUES(?,?,?,?,'paystack','pending',?)").run(ref, b.id, c.u.id, amount, now());
  try {
    const body = { email: c.u.email, amount, currency: 'NGN', reference: ref, callback_url: APP_URL + '/account.html', metadata: { booking_id: b.id, user_id: c.u.id, cancel_action: APP_URL + '/account.html?reference=' + ref } };
    if (b.kind === 'subscription') { body.plan = b.plan_code_pkg; db.prepare('UPDATE bookings SET plan_code=? WHERE id=?').run(b.plan_code_pkg, b.id); }
    const d = await ps('POST', '/transaction/initialize', body);
    db.prepare('UPDATE payments SET auth_url=? WHERE reference=?').run(d.authorization_url, ref);
    return { authorization_url: d.authorization_url, reference: ref };
  } catch (e) { db.prepare("UPDATE payments SET status='failed',note=? WHERE reference=?").run('Could not start: ' + e.message, ref); throw e; }
});
route('GET', '/api/pay/verify', 'user', async c => {
  const p = getPay(str(c.q.get('reference'), 80));
  if (!p || (p.user_id !== c.u.id && c.u.role !== 'admin')) throw new HttpError(404, 'Payment not found');
  return shapePay(await syncPayment(p.reference));
});
route('GET', '/api/payments/:id/receipt', 'user', c => {
  const p = db.prepare('SELECT y.*, u.name cname, u.email cemail, u.phone cphone, p.name plan, b.address FROM payments y LEFT JOIN users u ON u.id=y.user_id LEFT JOIN bookings b ON b.id=y.booking_id LEFT JOIN packages p ON p.id=b.package_id WHERE y.id=?').get(+c.m[1]);
  if (!p || (p.user_id !== c.u.id && c.u.role !== 'admin') || p.status !== 'success') throw new HttpError(404, 'Receipt not available');
  const row = (k, v) => `<tr><td>${k}</td><td><b>${esc(v)}</b></td></tr>`;
  const S = getSettings();
  return { html: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Receipt ${esc(p.receipt_no)}</title><style>body{font-family:system-ui,sans-serif;max-width:560px;margin:24px auto;padding:0 16px;color:#17231f}h1{margin:0;color:#12372d}.t{color:#65736c}table{width:100%;border-collapse:collapse;margin:18px 0}td{padding:9px 4px;border-bottom:1px solid #e2e8df}td:first-child{color:#65736c;width:40%}.amt{font-size:1.6rem;margin:6px 0 0}button{padding:10px 16px;border:0;border-radius:8px;background:#12372d;color:#fff;font-weight:700}@media print{button{display:none}}</style><h1>${esc(S.business_name)}</h1><div class="t">${esc(S.tagline)} · ${esc(S.service_area)} · WhatsApp: ${esc(S.whatsapp)} · Calls: ${esc(S.phone)} · Email: ${esc(S.email)}</div><h2>Payment receipt</h2><div class="amt">&#8358;${(p.amount_kobo / 100).toLocaleString('en-NG', { minimumFractionDigits: 2 })}</div><table>${row('Receipt no.', p.receipt_no)}${row('Date paid', new Date(p.paid_at).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' }))}${row('Customer', p.cname)}${row('Email', p.cemail)}${row('Service', p.plan || '-')}${row('Address', p.address || '-')}${row('Method', { paystack: 'Paystack (card/bank/USSD)', cash: 'Cash', bank_transfer: 'Bank transfer' }[p.method] || p.method)}${row('Reference', p.reference)}${row('Status', 'PAID')}</table>${S.receipt_footer ? '<p class="t">' + esc(S.receipt_footer) + '</p>' : ''}<button onclick="print()">Print / Save as PDF</button>` };
});

route('POST', '/api/paystack/webhook', null, async c => {
  const key = E('PAYSTACK_SECRET_KEY');
  const legacySig = String(c.req.headers['x-paystack-signature'] || '');
  const legacyExpected = key ? crypto.createHmac('sha512', key).update(c.raw).digest('hex') : '';
  const legacyValid = !!key && /^[0-9a-f]{128}$/.test(legacySig) && sameStr(legacySig, legacyExpected);
  const modernValid = verifyModernPaystackSignature(c.raw, String(c.req.headers['paystack-signature'] || ''), E('PAYSTACK_WEBHOOK_SECRET'));
  if (!legacyValid && !modernValid) throw new HttpError(401, 'Invalid signature');
  let ev; try { ev = JSON.parse(c.raw.toString('utf8')); } catch { throw new HttpError(400, 'Bad JSON'); }
  const d = ev.data || {};
  const k = ev.event + ':' + (d.id || d.reference || d.subscription_code || d.invoice_code || crypto.createHash('sha256').update(c.raw).digest('hex'));
  if (db.prepare('INSERT OR IGNORE INTO webhook_events(key,type,received_at) VALUES(?,?,?)').run(k, ev.event, now()).changes === 0) return { ok: true, duplicate: true };
  try { await handleEvent(ev.event, d); } catch (e) { db.prepare('DELETE FROM webhook_events WHERE key=?').run(k); throw e; } // let Paystack retry
  return { ok: true };
}, true);

// ---------- admin ----------
route('GET', '/api/admin/summary', 'admin', () => ({
  collected_kobo: db.prepare("SELECT COALESCE(SUM(amount_kobo),0) s FROM payments WHERE status='success'").get().s,
  paid_count: db.prepare("SELECT COUNT(*) n FROM payments WHERE status='success'").get().n,
  pending_count: db.prepare("SELECT COUNT(*) n FROM payments WHERE status='pending'").get().n,
  flagged_count: db.prepare("SELECT COUNT(*) n FROM payments WHERE status='flagged'").get().n,
  bookings: db.prepare('SELECT COUNT(*) n FROM bookings').get().n, customers: db.prepare("SELECT COUNT(*) n FROM users WHERE role='customer'").get().n,
  paystack_configured: !!E('PAYSTACK_SECRET_KEY'), test_mode: E('PAYSTACK_SECRET_KEY').startsWith('sk' + '_' + 'test' + '_'),
}));
const reportFor = id => db.prepare('SELECT panels_cleaned,cleaned_on,notes,updated_at FROM service_reports WHERE booking_id=?').get(id) || null;
route('GET', '/api/admin/bookings/:id/report', 'admin', c => ({ report: reportFor(+c.m[1]) }));
route('PUT', '/api/admin/bookings/:id/report', 'admin', c => {
  const b = db.prepare('SELECT id,status FROM bookings WHERE id=?').get(+c.m[1]);
  if (!b) throw new HttpError(404, 'Booking not found');
  if (b.status !== 'completed') throw new HttpError(409, 'Mark the booking as completed before adding a service report.');
  const panels = Number(c.data.panels_cleaned);
  if (!Number.isInteger(panels) || panels < 1 || panels > 5000) throw new HttpError(400, 'Enter the number of panels cleaned (1 or more).');
  const on = str(c.data.cleaned_on, 20);
  if (!isIsoDate(on)) throw new HttpError(400, 'Enter the cleaning date as a real calendar date in the form YYYY-MM-DD.');
  const t = now();
  db.prepare('INSERT INTO service_reports(booking_id,panels_cleaned,cleaned_on,notes,created_at,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(booking_id) DO UPDATE SET panels_cleaned=excluded.panels_cleaned,cleaned_on=excluded.cleaned_on,notes=excluded.notes,updated_at=excluded.updated_at').run(b.id, panels, on, str(c.data.notes, 1000), t, t);
  return { report: reportFor(b.id) };
});
route('GET', '/api/bookings/:id/report', 'user', c => {
  const b = db.prepare('SELECT id FROM bookings WHERE id=? AND user_id=?').get(+c.m[1], c.u.id);
  if (!b) throw new HttpError(404, 'Booking not found');
  return { report: reportFor(b.id) };
});
route('GET', '/api/bookings/:id/report/print', 'user', c => {
  const b = db.prepare('SELECT b.id,b.address,b.user_id,p.name plan,u.name cname FROM bookings b JOIN packages p ON p.id=b.package_id JOIN users u ON u.id=b.user_id WHERE b.id=?').get(+c.m[1]);
  const r = b && reportFor(b.id);
  if (!b || !r || (b.user_id !== c.u.id && c.u.role !== 'admin')) throw new HttpError(404, 'Report not available');
  const S = getSettings();
  const day = new Date(r.cleaned_on + 'T00:00:00Z').toLocaleDateString('en-NG', { dateStyle: 'long', timeZone: 'UTC' });
  const row = (k, v) => `<tr><td>${k}</td><td><b>${esc(v)}</b></td></tr>`;
  return { html: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Service report #${b.id}</title><style>body{font-family:Arial,sans-serif;max-width:640px;margin:24px auto;padding:0 16px;color:#222}h1{color:#17452f;margin:0 0 4px}.t{color:#555;font-size:14px}table{width:100%;border-collapse:collapse;margin:16px 0}td{padding:8px;border-bottom:1px solid #ddd;vertical-align:top}button{padding:10px 16px;margin-top:12px}@media print{button{display:none}}</style><h1>${esc(S.business_name)}</h1><div class="t">${esc(S.tagline)} · ${esc(S.service_area)} · WhatsApp: ${esc(S.whatsapp)} · Calls: ${esc(S.phone)} · Email: ${esc(S.email)}</div><h2>Service report</h2><table>${row('Customer', b.cname)}${row('Booking', '#' + b.id + ' · ' + b.plan)}${row('Address', b.address || '-')}${row('Date cleaned', day)}${row('Panels cleaned', String(r.panels_cleaned))}${r.notes ? row('Notes', r.notes) : ''}</table><button onclick="print()">Print / Save as PDF</button>` };
});
// Homepage pictures for the residential and commercial cards. Uploaded by the admin; nothing is shown until a photo is uploaded.
const SITE_PHOTO_SLOTS = ['residential', 'commercial'];
const DEFAULT_PHOTO_CAPTION = 'Illustrative photo, not a KlearWatt customer job.';
function slotOf(c) { const slot = c.m[1]; if (!SITE_PHOTO_SLOTS.includes(slot)) throw new HttpError(404, 'Picture not found'); return slot; }
function parseImageDataUrl(value, maxBytes = 1800000) {
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+=*)$/.exec(String(value || ''));
  if (!match) throw new HttpError(400, 'Choose a JPG, PNG or WebP image.');
  const data = Buffer.from(match[2], 'base64');
  if (!data.length || data.length > maxBytes) throw new HttpError(413, 'Photo is too large. Choose a smaller image.');
  const valid = match[1] === 'image/jpeg'
    ? data[0] === 0xff && data[1] === 0xd8 && data[data.length - 2] === 0xff && data[data.length - 1] === 0xd9
    : match[1] === 'image/png'
      ? data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP';
  if (!valid) throw new HttpError(400, 'The selected file is not a valid image.');
  return { mime: match[1], data };
}
route('GET', '/api/site-photos', null, () => { const out = {}; for (const p of db.prepare('SELECT slot,caption,updated_at FROM site_photos').all()) out[p.slot] = { caption: p.caption, updated_at: p.updated_at }; return out; });
route('GET', '/api/site-photos/:slot/image', null, c => {
  const p = db.prepare('SELECT mime,data FROM site_photos WHERE slot=?').get(slotOf(c));
  if (!p) throw new HttpError(404, 'Picture not found');
  return { image: { mime: p.mime, data: p.data, cache: 'public, max-age=300' } };
});
route('PUT', '/api/admin/site-photos/:slot', 'admin', c => {
  const slot = slotOf(c);
  const existing = db.prepare('SELECT 1 FROM site_photos WHERE slot=?').get(slot);
  const caption = 'caption' in c.data ? str(c.data.caption, 120) : null;
  if (c.data.data) {
    const img = parseImageDataUrl(c.data.data, 5000000);
    db.prepare('INSERT INTO site_photos(slot,mime,data,caption,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(slot) DO UPDATE SET mime=excluded.mime,data=excluded.data,caption=excluded.caption,updated_at=excluded.updated_at').run(slot, img.mime, img.data, caption === null ? DEFAULT_PHOTO_CAPTION : caption, now());
  } else if (existing && caption !== null) {
    db.prepare('UPDATE site_photos SET caption=?,updated_at=? WHERE slot=?').run(caption, now(), slot);
  } else throw new HttpError(400, 'Choose a photo first.');
  return { ok: true };
});
route('POST', '/api/admin/site-photos/:slot/remove', 'admin', c => { db.prepare('DELETE FROM site_photos WHERE slot=?').run(slotOf(c)); return { ok: true }; });
// Admin backup: a consistent copy of the whole database, only after the admin re-enters their password.
const backupHits = new Map();
route('GET', '/api/admin/backup-status', 'admin', () => { const r = db.prepare("SELECT value FROM settings WHERE key='last_backup_at'").get(); return { last_backup_at: r ? r.value : null }; });
route('POST', '/api/admin/backup', 'admin', c => {
  const t = Date.now(); let h = backupHits.get(c.u.id);
  if (!h || h.r < t) h = { n: 0, r: t + 36e5 };
  if (++h.n > 5) throw new HttpError(429, 'Too many backup attempts. Try again in an hour.');
  backupHits.set(c.u.id, h);
  const row = db.prepare('SELECT pass FROM users WHERE id=?').get(c.u.id);
  if (!row || !check(String(c.data.password || ''), row.pass)) throw new HttpError(403, 'Wrong password. The backup was not downloaded.');
  const tmp = path.join(os.tmpdir(), 'klearwatt-backup-' + crypto.randomBytes(8).toString('hex') + '.db');
  try {
    db.exec("VACUUM INTO '" + tmp.replace(/'/g, "''") + "'");
    const data = fs.readFileSync(tmp);
    const stamp = now();
    db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run('last_backup_at', stamp, stamp);
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
    return { file: { name: 'klearwatt-backup-' + day + '.db', mime: 'application/vnd.sqlite3', data } };
  } finally { try { fs.unlinkSync(tmp); } catch (e) { /* temp file already gone */ } }
});
route('GET', '/api/admin/customers', 'admin', () => db.prepare(`SELECT u.id,u.name,u.email,u.phone,u.created_at,
  (SELECT COUNT(*) FROM bookings b WHERE b.user_id=u.id) bookings,
  (SELECT COUNT(*) FROM bookings b WHERE b.user_id=u.id AND b.status IN ('requested','confirmed')) open_jobs,
  (SELECT COUNT(*) FROM bookings b WHERE b.user_id=u.id AND b.status='completed') completed_jobs,
  (SELECT COALESCE(SUM(y.amount_kobo),0) FROM payments y WHERE y.user_id=u.id AND y.status='success') paid_kobo,
  (SELECT MAX(b.created_at) FROM bookings b WHERE b.user_id=u.id) last_booking
  FROM users u WHERE u.role='customer' ORDER BY COALESCE((SELECT MAX(b.created_at) FROM bookings b WHERE b.user_id=u.id), u.created_at) DESC LIMIT 500`).all());
route('GET', '/api/admin/settings', 'admin', () => getSettings());
route('PUT', '/api/admin/settings', 'admin', c => {
  const cur = getSettings(), next = {};
  for (const k of Object.keys(SETTING_DEFAULTS)) {
    if (!(k in c.data)) { next[k] = cur[k]; continue; }
    next[k] = str(c.data[k], SETTING_MAX[k]);
    if (!next[k] && k !== 'receipt_footer') throw new HttpError(400, 'Please fill in every business detail. Only the receipt footer can stay empty.');
  }
  if (!/^\+?[0-9][0-9 ]{6,18}$/.test(next.phone)) throw new HttpError(400, 'Enter a valid phone number (digits only).');
  if (!/^\+?[0-9][0-9 ]{6,18}$/.test(next.whatsapp)) throw new HttpError(400, 'Enter a valid WhatsApp number (digits only).');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.email)) throw new HttpError(400, 'Enter a valid email address.');
  const up = db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at');
  for (const [k, v] of Object.entries(next)) up.run(k, v, now());
  return getSettings();
});
route('GET', '/api/admin/packages', 'admin', () => db.prepare('SELECT * FROM packages ORDER BY id').all());
route('PUT', '/api/admin/packages/:id', 'admin', c => {
  const p = db.prepare('SELECT * FROM packages WHERE id=?').get(+c.m[1]); if (!p) throw new HttpError(404, 'Not found');
  const price = c.data.price_naira === '' || c.data.price_naira == null ? null : toKobo(c.data.price_naira);
  const kind = ['one_time', 'subscription'].includes(c.data.kind) ? c.data.kind : p.kind;
  const changed = price !== p.price_kobo || kind !== p.kind;
  db.prepare('UPDATE packages SET price_kobo=?,kind=?,active=?,plan_code=CASE WHEN ? THEN NULL ELSE plan_code END,plan_amount_kobo=CASE WHEN ? THEN NULL ELSE plan_amount_kobo END WHERE id=?').run(price, kind, c.data.active === false ? 0 : 1, changed ? 1 : 0, changed ? 1 : 0, p.id);
  return db.prepare('SELECT * FROM packages WHERE id=?').get(p.id);
});
route('POST', '/api/admin/packages/:id/sync-plan', 'admin', async c => { // creates the monthly Paystack plan for a subscription package
  const p = db.prepare('SELECT * FROM packages WHERE id=?').get(+c.m[1]);
  if (!p || p.kind !== 'subscription' || !p.price_kobo) throw new HttpError(400, 'Set a monthly price and make this package a subscription first');
  if (p.plan_code) return p;
  const d = await ps('POST', '/plan', { name: `KlearWatt - ${p.name} (monthly)`, amount: p.price_kobo, interval: 'monthly', currency: 'NGN' });
  db.prepare('UPDATE packages SET plan_code=?,plan_amount_kobo=? WHERE id=?').run(d.plan_code, p.price_kobo, p.id);
  return db.prepare('SELECT * FROM packages WHERE id=?').get(p.id);
});
route('GET', '/api/admin/bookings', 'admin', () => db.prepare(BK.replace('SELECT b.*,', 'SELECT u.name cname,u.phone cphone,u.email cemail,b.*,').replace('JOIN packages p', 'JOIN users u ON u.id=b.user_id JOIN packages p') + ' ORDER BY b.id DESC LIMIT 500').all().map(b => ({ ...shapeBooking(b), customer: b.cname, phone: b.cphone, email: b.cemail, quote_kobo: b.amount_kobo })));
route('GET', '/api/admin/quote-requests', 'admin', () => db.prepare('SELECT id,customer_type,name,phone,email,organisation,site_type,panel_count,mounting,access,address,frequency,preferred_date,notes,status,quote_kobo,quote_message,created_at,updated_at FROM quote_requests ORDER BY id DESC LIMIT 500').all());
// Job photos are stored in SQLite so they follow the database onto its persistent Railway volume.
route('GET', '/api/admin/bookings/:id/photos', 'admin', c => {
  const id = +c.m[1];
  if (!db.prepare('SELECT 1 FROM bookings WHERE id=?').get(id)) throw new HttpError(404, 'Booking not found');
  return db.prepare('SELECT id,phase,mime,uploaded_at FROM job_photos WHERE booking_id=? ORDER BY id').all(id);
});
route('POST', '/api/admin/bookings/:id/photos', 'admin', c => {
  const id = +c.m[1];
  if (!db.prepare('SELECT 1 FROM bookings WHERE id=?').get(id)) throw new HttpError(404, 'Booking not found');
  const phase = c.data.phase;
  if (!['before','after'].includes(phase)) throw new HttpError(400, 'Choose before-cleaning or after-cleaning.');
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+=*)$/.exec(String(c.data.data || ''));
  if (!match) throw new HttpError(400, 'Choose a JPG, PNG or WebP image.');
  const data = Buffer.from(match[2], 'base64');
  if (!data.length || data.length > 1800000) throw new HttpError(413, 'Photo is too large. Choose a smaller image.');
  const validImage = match[1] === 'image/jpeg'
    ? data[0] === 0xff && data[1] === 0xd8 && data[data.length - 2] === 0xff && data[data.length - 1] === 0xd9
    : match[1] === 'image/png'
      ? data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP';
  if (!validImage) throw new HttpError(400, 'The selected file is not a valid image.');
  const idPhoto = db.prepare('INSERT INTO job_photos(booking_id,phase,mime,data,uploaded_at) VALUES(?,?,?,?,?)').run(id, phase, match[1], data, now()).lastInsertRowid;
  return { ok: true, photo_id: idPhoto };
});
route('GET', '/api/admin/job-photos/:id', 'admin', c => {
  const p = db.prepare('SELECT mime,data FROM job_photos WHERE id=?').get(+c.m[1]);
  if (!p) throw new HttpError(404, 'Photo not found');
  return { image: p };
});
route('PATCH', '/api/admin/quote-requests/:id', 'admin', c => {
  const q = db.prepare('SELECT id FROM quote_requests WHERE id=?').get(+c.m[1]); if (!q) throw new HttpError(404, 'Quotation request not found');
  const allowed = ['new', 'reviewing', 'quoted', 'accepted', 'declined'];
  if (allowed.includes(c.data.status)) db.prepare('UPDATE quote_requests SET status=?,updated_at=? WHERE id=?').run(c.data.status, now(), q.id);
  if ('quote_naira' in c.data) db.prepare('UPDATE quote_requests SET quote_kobo=?,updated_at=? WHERE id=?').run(c.data.quote_naira === '' || c.data.quote_naira == null ? null : toKobo(c.data.quote_naira), now(), q.id);
  if ('quote_message' in c.data) db.prepare('UPDATE quote_requests SET quote_message=?,updated_at=? WHERE id=?').run(str(c.data.quote_message, 1000), now(), q.id);
  return db.prepare('SELECT id,customer_type,name,phone,email,organisation,site_type,panel_count,mounting,access,address,frequency,preferred_date,notes,status,quote_kobo,quote_message,created_at,updated_at FROM quote_requests WHERE id=?').get(q.id);
});
route('PATCH', '/api/admin/bookings/:id', 'admin', c => {
  const b = db.prepare('SELECT id FROM bookings WHERE id=?').get(+c.m[1]); if (!b) throw new HttpError(404, 'Not found');
  if ('amount_naira' in c.data) db.prepare('UPDATE bookings SET amount_kobo=? WHERE id=?').run(c.data.amount_naira === '' || c.data.amount_naira == null ? null : toKobo(c.data.amount_naira), b.id);
  if (['requested', 'confirmed', 'completed', 'cancelled'].includes(c.data.status)) db.prepare('UPDATE bookings SET status=? WHERE id=?').run(c.data.status, b.id);
  return { ok: true };
});
route('GET', '/api/admin/payments', 'admin', () => db.prepare('SELECT y.*, u.name customer, u.email, p.name plan FROM payments y LEFT JOIN users u ON u.id=y.user_id LEFT JOIN bookings b ON b.id=y.booking_id LEFT JOIN packages p ON p.id=b.package_id ORDER BY y.id DESC LIMIT 500').all().map(p => ({ ...shapePay(p), customer: p.customer, email: p.email })));
route('POST', '/api/admin/payments/:ref/verify', 'admin', async c => shapePay(await syncPayment(c.m[1])));
route('POST', '/api/admin/payments/manual', 'admin', c => { // cash / bank transfer recorded by the admin
  const b = db.prepare(BK + ' WHERE b.id=?').get(+c.data.booking_id); if (!b) throw new HttpError(404, 'Booking not found');
  const method = c.data.method === 'cash' ? 'cash' : c.data.method === 'bank_transfer' ? 'bank_transfer' : null; if (!method) throw new HttpError(400, 'Choose cash or bank transfer');
  const amount = toKobo(c.data.amount_naira), tag = str(c.data.reference, 60).replace(/[^\w.-]/g, '');
  const ref = tag ? `${method === 'cash' ? 'CASH' : 'TRF'}-${tag}` : 'MAN-' + crypto.randomBytes(6).toString('hex');
  try { db.prepare("INSERT INTO payments(reference,booking_id,user_id,amount_kobo,method,status,note,created_at) VALUES(?,?,?,?,?,'pending',?,?)").run(ref, b.id, b.user_id, amount, method, str(c.data.note, 300), now()); }
  catch { throw new HttpError(409, 'A payment with that reference is already recorded (duplicate blocked).'); }
  markSuccess(ref, null);
  if (b.kind === 'one_time' && b.amount_kobo) { // partial payments keep the booking as part_paid
    const s = db.prepare("SELECT SUM(amount_kobo) s FROM payments WHERE booking_id=? AND status='success'").get(b.id).s;
    if (s < b.amount_kobo) db.prepare("UPDATE bookings SET payment_status='part_paid' WHERE id=?").run(b.id);
  }
  return shapePay(getPay(ref));
});

// ---------- server ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'application/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon' };
const readBody = req => new Promise((ok, no) => { const ch = []; let n = 0; req.on('data', d => { n += d.length; if (n > (req.url.startsWith('/api/admin/site-photos/') ? 7e6 : 2.5e6)) { no(new HttpError(413, 'Too large')); req.destroy(); } else ch.push(d); }); req.on('end', () => ok(Buffer.concat(ch))); req.on('error', no); });
const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Referrer-Policy', 'same-origin');
  try {
    const url = new URL(req.url, APP_URL);
    if (url.pathname.startsWith('/api/')) {
      const r = routes.find(r => r.m === req.method && r.re.test(url.pathname));
      if (!r) throw new HttpError(404, 'Not found');
      const u = userFrom(req);
      if (r.auth && !u) throw new HttpError(401, 'Please log in');
      if (r.auth === 'admin' && u.role !== 'admin') throw new HttpError(403, 'Admin only');
      const raw = req.method === 'GET' ? Buffer.alloc(0) : await readBody(req);
      let data = {};
      if (req.method !== 'GET' && !r.raw) { // JSON-only writes block cross-site form posts (CSRF)
        if (!/application\/json/.test(req.headers['content-type'] || '')) throw new HttpError(415, 'JSON required');
        try { data = raw.length ? JSON.parse(raw) : {}; } catch { throw new HttpError(400, 'Bad JSON'); }
      }
      const hdr = {};
      const out = await r.fn({ req, u, m: url.pathname.match(r.re), q: url.searchParams, data, raw, hdr });
      if (out && out.html) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(out.html); }
      if (out && out.file) { res.writeHead(200, { 'Content-Type': out.file.mime, 'Content-Disposition': 'attachment; filename="' + out.file.name + '"', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); return res.end(out.file.data); }
      if (out && out.image) { res.writeHead(200, { 'Content-Type': out.image.mime, 'Cache-Control': out.image.cache || 'private, no-store', 'X-Content-Type-Options': 'nosniff' }); return res.end(out.image.data); }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...hdr }); return res.end(JSON.stringify(out || {}));
    }
    if (req.method === 'GET' && url.pathname === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('User-agent: *\nDisallow: /api/\nAllow: /\n\nSitemap: ' + APP_URL + '/sitemap.xml\n'); }
    if (req.method === 'GET' && url.pathname === '/sitemap.xml') { res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' }); return res.end('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>' + APP_URL + '/</loc></url>\n</urlset>\n'); }
    if (req.method === 'GET' && url.pathname === '/favicon.ico') { res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' }); return fs.createReadStream(path.join(PUB, 'favicon.svg')).pipe(res); }
    let p = decodeURIComponent(url.pathname); if (p === '/') p = '/index.html';
    const f = path.join(PUB, path.normalize(p));
    if (!f.startsWith(PUB + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(res);
  } catch (e) {
    const code = e instanceof HttpError ? e.code : 500;
    if (code === 500) console.error(e);
    if (!res.headersSent) res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: code === 500 ? 'Server error' : e.message }));
  }
});
if (E('ADMIN_EMAIL') && E('ADMIN_PASSWORD')) {
  const adminEmail = E('ADMIN_EMAIL').trim().toLowerCase();
  const existingAdmin = db.prepare('SELECT id FROM users WHERE email=?').get(adminEmail);
  if (existingAdmin) {
    db.prepare("UPDATE users SET role='admin' WHERE id=?").run(existingAdmin.id);
  } else {
    db.prepare("INSERT INTO users(name,email,pass,role,created_at) VALUES('Admin',?,?,'admin',?)").run(adminEmail, hash(E('ADMIN_PASSWORD')), now());
  }
}
server.listen(PORT, () => console.log(`KlearWatt running on ${APP_URL}  (Paystack: ${E('PAYSTACK_SECRET_KEY') ? (E('PAYSTACK_SECRET_KEY').startsWith('sk' + '_' + 'live' + '_') ? 'LIVE' : 'test') : 'NOT configured'})`));
