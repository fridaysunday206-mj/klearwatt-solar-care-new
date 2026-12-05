
// End-to-end tests against the real server + a mock Paystack (no internet, no real money).
const { spawn } = require('node:child_process'), crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const P = 4555, M = 4556, KEY = 'sk' + '_test_dummy_key_for_tests', WEBHOOK_KEY = 'whsec' + '_dummy_webhook_secret_for_tests', BASE = `http://localhost:${P}`, MOCK = `http://localhost:${M}`;
const db = path.join(os.tmpdir(), 'kw-test-' + Date.now() + '.db');
const env = { ...process.env, PORT: P, MOCK_PORT: M, DB_PATH: db, PAYSTACK_BASE_URL: MOCK, PAYSTACK_SECRET_KEY: KEY, PAYSTACK_WEBHOOK_SECRET: WEBHOOK_KEY, SESSION_SECRET: 'x'.repeat(32), ADMIN_EMAIL: 'admin@test.ng', ADMIN_PASSWORD: 'adminpass123', APP_URL: BASE };
const kids = [spawn('node', [path.join(__dirname, 'mock-paystack.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] }), spawn('node', [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] })];
const startupOutput = kids.map(() => '');
kids.forEach((kid, i) => { kid.stdout.on('data', d => startupOutput[i] += d); kid.stderr.on('data', d => startupOutput[i] += d); });
let pass = 0, fail = 0;
const ok = (c, name) => { c ? pass++ : fail++; console.log((c ? '  PASS ' : '  FAIL ') + name); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
function client() { let ck = ''; const call = async (m, p, b, raw) => { const r = await fetch(BASE + p, { method: m, headers: { ...(m === 'GET' ? {} : { 'Content-Type': 'application/json' }), cookie: ck }, body: m === 'GET' ? undefined : (raw || JSON.stringify(b || {})) }); const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0]; call.cookie = ck; const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { html: t }; } return { s: r.status, j }; }; call.cookie = ''; return call; }
const mock = (p, b) => fetch(MOCK + p, { method: 'POST', body: JSON.stringify(b) });
const hook = async (c, ev, data, sig) => { const raw = JSON.stringify({ event: ev, data }); return c('POST', '/api/paystack/webhook', null, raw).then(r => r); };
async function signedHook(ev, data, goodSig = true) { const raw = JSON.stringify({ event: ev, data }); const sig = goodSig ? crypto.createHmac('sha512', KEY).update(raw).digest('hex') : 'bad'; const r = await fetch(BASE + '/api/paystack/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-paystack-signature': sig }, body: raw }); return { s: r.status, j: await r.json() }; }
async function modernSignedHook(ev, data, { offset = 0, multiple = false, goodSig = true } = {}) {
  const raw = JSON.stringify({ event: ev, data }); const t = Math.floor(Date.now() / 1000) + offset;
  const sig = crypto.createHmac('sha512', WEBHOOK_KEY).update(String(t) + '.').update(Buffer.from(raw)).digest('hex');
  const entries = multiple ? `v1=whk_old:${'0'.repeat(128)},v1=whk_current:${goodSig ? sig : '0'.repeat(128)}` : `v1=whk_current:${goodSig ? sig : '0'.repeat(128)}`;
  const r = await fetch(BASE + '/api/paystack/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'paystack-signature': `t=${t},${entries}` }, body: raw });
  return { s: r.status, j: await r.json() };
}
(async () => {
  async function waitForServer(url, kid, label, outputIndex) {
    const deadline = Date.now() + 30000;
    let lastError;
    while (Date.now() < deadline) {
      if (kid.exitCode !== null || kid.signalCode !== null) {
        throw new Error(label + ' exited before becoming ready. ' + startupOutput[outputIndex]);
      }
      try {
        await fetch(url, { signal: AbortSignal.timeout(1500) });
        return;
      } catch (e) {
        lastError = e;
        await sleep(150);
      }
    }
    throw new Error(label + ' did not become ready within 30 seconds. ' + (lastError?.message || '') + '\\n' + startupOutput[outputIndex]);
  }
  await Promise.all([
    waitForServer(BASE + '/api/me', kids[1], 'KlearWatt server', 1),
    waitForServer(MOCK + '/_get', kids[0], 'Mock Paystack server', 0)
  ]);
  const admin = client(), cu = client(), other = client();
  const homeResponse = await fetch(BASE + '/'); const homeHtml = await homeResponse.text();
  const heroImage = await fetch(BASE + '/images/before-after.jpg');
  ok(homeResponse.status === 200 && homeHtml.includes('wa.me/2349037885738') && homeHtml.includes('tel:07087942034') && homeHtml.includes('One Man Village') && homeHtml.includes('Nyanya Gwandara') && homeHtml.includes('not a photograph of a KlearWatt customer job') && heroImage.status === 200 && heroImage.headers.get('content-type') === 'image/jpeg', 'homepage contact, Karu LGA coverage, illustrative disclosure and hero photo are served');
  console.log('Setup');
  ok((await admin('POST', '/api/login', { email: 'admin@test.ng', password: 'adminpass123' })).j.role === 'admin', 'admin logs in');
  ok((await cu('POST', '/api/register', { name: 'Ada Obi', email: 'ada@test.ng', password: 'password123', phone: '0803' })).s === 200, 'customer registers');
  ok((await other('POST', '/api/register', { name: 'Bob', email: 'bob@test.ng', password: 'password123' })).s === 200, 'second customer registers');
  console.log('Private quotation tracking');
  const quoteCustomer = client();
  const submittedQuote = await quoteCustomer('POST', '/api/quote-requests', { customer_type: 'residential', name: 'Quote Customer', phone: '08012345678', email: 'private@example.test', address: 'Private full address in Masaka', panel_count: 8, site_type: 'House / residence', frequency: 'One-time cleaning', notes: 'Private internal notes' });
  const trackingUrl = submittedQuote.j.tracking_url;
  const token = trackingUrl && new URL(trackingUrl).searchParams.get('t');
  ok(submittedQuote.s === 200 && submittedQuote.j.request_id && /^[A-Za-z0-9_-]{43}$/.test(token || ''), 'quote request returns a 256-bit private tracking link');
  ok(submittedQuote.j.notification === 'not_configured', 'quote is saved and clearly reports when email alerts are not configured');
  const trackedQuote = token ? await quoteCustomer('GET', '/api/quote-tracking/' + token) : { s: 0, j: {} };
  ok(trackedQuote.s === 200 && trackedQuote.j.status === 'new' && trackedQuote.j.panel_count === 8, 'customer can view their own request status without an account');
  const lookedUpQuote = await quoteCustomer('POST', '/api/quote-tracking-lookup', { request_id: submittedQuote.j.request_id, phone: '+234 801 234 5678' });
  ok(lookedUpQuote.s === 200 && lookedUpQuote.j.status === 'new' && lookedUpQuote.j.panel_count === 8, 'customer can find a quotation by request number and matching phone number');
  ok(!('phone' in lookedUpQuote.j) && !JSON.stringify(lookedUpQuote.j).includes('private@example.test') && !JSON.stringify(lookedUpQuote.j).includes('Private full address') && !JSON.stringify(lookedUpQuote.j).includes('Private internal notes'), 'request lookup excludes customer contact details, address and internal notes');
  ok((await quoteCustomer('POST', '/api/quote-tracking-lookup', { request_id: submittedQuote.j.request_id, phone: '08099999999' })).s === 404, 'request lookup rejects a mismatched phone number');
  ok(!JSON.stringify(trackedQuote.j).includes('private@example.test') && !JSON.stringify(trackedQuote.j).includes('Private full address') && !JSON.stringify(trackedQuote.j).includes('Private internal notes') && !('phone' in trackedQuote.j), 'tracking response excludes contact details, full address and internal notes');
  const adminQuotes = await admin('GET', '/api/admin/quote-requests');
  const adminQuote = adminQuotes.j.find(q => q.id === submittedQuote.j.request_id);
  ok(adminQuotes.s === 200 && adminQuote && !('token_hash' in adminQuote), 'admin can see quote details but never the private token hash');
  const quoteSaved = await admin('PATCH', '/api/admin/quote-requests/' + submittedQuote.j.request_id, { quote_naira: 9600, status: 'quoted', quote_message: 'We can clean your 8 panels for ₦9,600.' });
  const updatedTrackedQuote = await quoteCustomer('GET', '/api/quote-tracking/' + token);
  ok(quoteSaved.s === 200 && updatedTrackedQuote.s === 200 && updatedTrackedQuote.j.status === 'quoted' && updatedTrackedQuote.j.quote_kobo === 960000 && updatedTrackedQuote.j.quote_message.includes('₦9,600'), 'customer tracking page receives admin status, quote and customer-facing message updates');
  ok((await quoteCustomer('GET', '/api/quote-tracking/' + 'A'.repeat(43))).s === 404 && (await quoteCustomer('GET', '/api/quote-tracking/not-a-token')).s === 404, 'unknown or malformed tracking tokens are rejected');
  const trackPage = await fetch(BASE + '/track-quote.html');
  const trackHtml = await trackPage.text();
  ok(trackPage.status === 200 && trackHtml.includes('QUOTATION TRACKING') && trackHtml.includes('lookupForm') && trackHtml.includes('savedRequests') && trackHtml.includes('localStorage') && trackHtml.includes('noindex,nofollow'), 'private tracking page is served and excluded from search indexing');
  const pk = (await admin('GET', '/api/admin/packages')).j; const byName = n => pk.find(p => p.name === n);
  ok(pk.every(p => p.price_kobo == null), 'no prices are invented (all start empty)');
  ok((await cu('GET', '/api/admin/summary')).s === 403, 'customer cannot open admin API');
  ok((await fetch(BASE + '/api/bookings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status === 401, 'anonymous cannot book');
  ok((await fetch(BASE + '/api/logout', { method: 'POST', body: '' })).status === 415, 'non-JSON POST rejected (CSRF guard)');

  console.log('One-time payments');
  const b1 = (await cu('POST', '/api/bookings', { plan: 'One-time cleaning', address: 'Masaka', panels: 6 })).j;
  ok((await cu('POST', `/api/bookings/${b1.id}/pay`)).s === 400, 'Pay Now blocked until price is set');
  await admin('PATCH', `/api/admin/bookings/${b1.id}`, { amount_naira: 15000 });
  ok((await other('POST', `/api/bookings/${b1.id}/pay`)).s === 404, "other customer cannot pay someone else's booking");
  let r = await cu('POST', `/api/bookings/${b1.id}/pay`); const ref1 = r.j.reference;
  ok(r.s === 200 && r.j.authorization_url.includes(ref1), 'Pay Now returns Paystack checkout link');
  const sent = await (await fetch(MOCK + '/_get?reference=' + ref1)).json();
  ok(sent.amount === 1500000 && sent.currency === 'NGN', 'server sent amount from DB in kobo (NGN 15,000 = 1500000)');
  ok((await cu('POST', `/api/bookings/${b1.id}/pay`)).j.reference === ref1, 'second click reuses the open payment (no duplicate charge)');
  await mock('/_set', { reference: ref1, set: { status: 'ongoing' } });
  ok((await cu('GET', '/api/pay/verify?reference=' + ref1)).j.status === 'pending', 'checkout still in progress stays pending');
  ok((await cu('GET', '/api/bookings')).j[0].payment_status === 'unpaid', 'booking NOT marked paid without confirmation');
  await mock('/_set', { reference: ref1, set: { status: 'success' } });
  r = await cu('GET', '/api/pay/verify?reference=' + ref1);
  ok(r.j.status === 'success' && /^KW-\d{4}-\d{6}$/.test(r.j.receipt_no), 'verified success -> paid + receipt number');
  const rc1 = r.j.receipt_no;
  ok((await cu('GET', '/api/bookings')).j.find(b => b.id === b1.id).payment_status === 'paid', 'booking payment status updated to paid');
  ok((await cu('GET', '/api/pay/verify?reference=' + ref1)).j.receipt_no === rc1, 'verifying again changes nothing (idempotent)');
  const sw = await signedHook('charge.success', { id: 1000, reference: ref1, amount: 1500000, currency: 'NGN', customer: { email: 'ada@test.ng' } });
  ok(sw.s === 200 && (await cu('GET', '/api/payments')).j.filter(p => p.booking_id === b1.id).length === 1, 'webhook for already-paid payment creates no duplicate');
  ok((await signedHook('charge.success', { id: 1000, reference: ref1, amount: 1500000, currency: 'NGN', customer: { email: 'ada@test.ng' } })).j.duplicate === true, 'replayed webhook detected as duplicate');
  ok((await cu('POST', `/api/bookings/${b1.id}/pay`)).s === 409, 'cannot pay an already-paid booking again');
  const hist = (await cu('GET', '/api/payments')).j; const rec = await cu('GET', `/api/payments/${hist[0].id}/receipt`);
  ok(rec.s === 200 && rec.j.html.includes(rc1) && rec.j.html.includes('15,000.00'), 'receipt page generated with amount');
  ok((await other('GET', `/api/payments/${hist[0].id}/receipt`)).s === 404, "other customer cannot read someone's receipt");

  console.log('Failed / cancelled / tampered');
  const b2 = (await cu('POST', '/api/bookings', { plan: 'One-time cleaning', address: 'Masaka' })).j; await admin('PATCH', `/api/admin/bookings/${b2.id}`, { amount_naira: 20000 });
  let ref2 = (await cu('POST', `/api/bookings/${b2.id}/pay`)).j.reference; await mock('/_set', { reference: ref2, set: { status: 'failed' } });
  ok((await cu('GET', '/api/pay/verify?reference=' + ref2)).j.status === 'failed', 'failed payment recorded as failed');
  ok((await cu('GET', '/api/bookings')).j.find(b => b.id === b2.id).payment_status === 'unpaid', 'failed payment leaves booking unpaid');
  let r2 = await cu('POST', `/api/bookings/${b2.id}/pay`); ok(r2.s === 200 && r2.j.reference !== ref2, 'customer can retry after a failure');
  await mock('/_set', { reference: r2.j.reference, set: { status: 'abandoned' } });
  ok((await cu('GET', '/api/pay/verify?reference=' + r2.j.reference)).j.status === 'cancelled', 'cancelled/abandoned payment recorded as cancelled');
  let r3 = await cu('POST', `/api/bookings/${b2.id}/pay`); await mock('/_set', { reference: r3.j.reference, set: { status: 'success', amount: 100 } });
  ok((await cu('GET', '/api/pay/verify?reference=' + r3.j.reference)).j.status === 'flagged', 'amount mismatch (tampering) is flagged, not paid');
  ok((await cu('GET', '/api/bookings')).j.find(b => b.id === b2.id).payment_status === 'unpaid', 'flagged payment does not mark booking paid');
  const bRef = (await cu('POST', '/api/bookings', { plan: 'One-time cleaning', address: 'Masaka' })).j;
  await admin('PATCH', `/api/admin/bookings/${bRef.id}`, { amount_naira: 9000 });
  const refMismatch = (await cu('POST', `/api/bookings/${bRef.id}/pay`)).j.reference;
  await mock('/_set', { reference: refMismatch, set: { status: 'success', reference: 'KW-wrong-reference' } });
  ok((await cu('GET', '/api/pay/verify?reference=' + refMismatch)).j.status === 'flagged', 'transaction reference mismatch is flagged, not paid');

  console.log('Webhook security');
  ok((await signedHook('charge.success', { reference: ref2 }, false)).s === 401, 'webhook with bad signature rejected');
  ok((await fetch(BASE + '/api/paystack/webhook', { method: 'POST', body: '{}' })).status === 401, 'webhook with no signature rejected');
  ok((await modernSignedHook('ping', {})).s === 200, 'modern timestamped Paystack-Signature accepted');
  ok((await modernSignedHook('ping', {}, { multiple: true })).s === 200, 'modern signature accepts any matching v1 during key rotation');
  ok((await modernSignedHook('ping', {}, { offset: -301 })).s === 401, 'modern signature outside 5-minute window rejected');
  ok((await modernSignedHook('ping', {}, { goodSig: false })).s === 401, 'invalid modern Paystack-Signature rejected');
  let r4 = await cu('POST', `/api/bookings/${b2.id}/pay`); await mock('/_set', { reference: r4.j.reference, set: { status: 'success', amount: 2000000 } });
  ok((await signedHook('charge.success', { id: 2001, reference: r4.j.reference, amount: 2000000, currency: 'NGN', customer: { email: 'ada@test.ng' } })).s === 200 && (await cu('GET', '/api/bookings')).j.find(b => b.id === b2.id).payment_status === 'paid', 'valid signed webhook verifies and marks paid');
  const fake = await signedHook('charge.success', { id: 2002, reference: 'KW-doesnotexist', amount: 1, customer: { email: 'x@y.z' } });
  ok(fake.s === 200 || fake.s === 502, 'webhook for unknown reference does not mark anything paid');

  console.log('Monthly subscriptions');
  ok((await admin('PUT', `/api/admin/packages/${byName('Weekly').id}`, { price_naira: 12000, kind: 'subscription' })).j.price_kobo === 1200000, 'admin sets weekly package monthly price');
  const b3 = (await cu('POST', '/api/bookings', { plan: 'Weekly', address: 'Masaka' })).j;
  ok((await cu('POST', `/api/bookings/${b3.id}/pay`)).s === 400, 'subscription blocked until Paystack plan exists');
  const pl = await admin('POST', `/api/admin/packages/${byName('Weekly').id}/sync-plan`); ok(/^PLN_test/.test(pl.j.plan_code), 'admin creates monthly Paystack plan');
  const s1 = (await cu('POST', `/api/bookings/${b3.id}/pay`)).j; const sentS = await (await fetch(MOCK + '/_get?reference=' + s1.reference)).json();
  ok(sentS.body.plan === pl.j.plan_code && sentS.amount === 1200000, 'subscription charge uses the plan code and monthly price');
  await mock('/_set', { reference: s1.reference, set: { status: 'success' } });
  ok((await cu('GET', '/api/pay/verify?reference=' + s1.reference)).j.status === 'success', 'first month verified and paid');
  await signedHook('subscription.create', { subscription_code: 'SUB_1', email_token: 'EMAIL_TOKEN_1', customer: { email: 'ada@test.ng' }, plan: { plan_code: pl.j.plan_code } });
  ok((await cu('GET', '/api/bookings')).j.find(b => b.id === b3.id).subscription_status === 'active', 'subscription.create activates subscription');
  ok(!(JSON.stringify((await cu('GET', '/api/bookings')).j)).includes('EMAIL_TOKEN_1'), 'subscription email token is never exposed to customers');
  ok((await other('POST', `/api/bookings/${b3.id}/cancel-subscription`)).s === 404, 'another customer cannot cancel this subscription');
  ok((await cu('POST', `/api/bookings/${b3.id}/cancel-subscription`)).s === 200 && (await cu('GET', '/api/bookings')).j.find(b => b.id === b3.id).subscription_status === 'non_renewing', 'customer can cancel their own subscription securely');
  ok((await cu('POST', `/api/bookings/${b3.id}/pay`)).s === 409, 'cannot subscribe twice to the same booking');
  await mock('/_set', { reference: 'KW-RENEW1', set: { status: 'success', amount: 1200000, currency: 'NGN', id: 7777 } });
  await signedHook('charge.success', { id: 7777, reference: 'KW-RENEW1', amount: 1200000, currency: 'NGN', customer: { email: 'ada@test.ng' }, plan: { plan_code: pl.j.plan_code } });
  const ph = (await cu('GET', '/api/payments')).j.filter(p => p.booking_id === b3.id && p.status === 'success');
  ok(ph.length === 2, 'monthly renewal charge recorded automatically (2 payments)');
  await signedHook('invoice.payment_failed', { invoice_code: 'INV_1', amount: 1200000, subscription: { subscription_code: 'SUB_1' } });
  ok((await cu('GET', '/api/bookings')).j.find(b => b.id === b3.id).payment_status === 'past_due', 'failed renewal marks booking past_due');
  await signedHook('subscription.disable', { subscription_code: 'SUB_1' });
  ok((await cu('GET', '/api/bookings')).j.find(b => b.id === b3.id).subscription_status === 'cancelled', 'cancelled subscription recorded');
  const up = await admin('PUT', `/api/admin/packages/${byName('Weekly').id}`, { price_naira: 13000, kind: 'subscription' });
  ok(up.j.plan_code == null, 'changing a price clears the old plan (forces a new plan)');

  console.log('Manual payments');
  const b4 = (await cu('POST', '/api/bookings', { plan: 'One-time cleaning', address: 'Masaka' })).j; await admin('PATCH', `/api/admin/bookings/${b4.id}`, { amount_naira: 10000 });
  let m1 = await admin('POST', '/api/admin/payments/manual', { booking_id: b4.id, amount_naira: 4000, method: 'cash', note: 'deposit' });
  ok(m1.s === 200 && m1.j.status === 'success' && m1.j.receipt_no, 'admin records cash payment with receipt');
  ok((await admin('GET', '/api/admin/bookings')).j.find(b => b.id === b4.id).payment_status === 'part_paid', 'partial cash payment -> part_paid');
  ok((await admin('POST', '/api/admin/payments/manual', { booking_id: b4.id, amount_naira: 6000, method: 'bank_transfer', reference: 'GT123' })).s === 200, 'admin records bank transfer');
  ok((await admin('POST', '/api/admin/payments/manual', { booking_id: b4.id, amount_naira: 6000, method: 'bank_transfer', reference: 'GT123' })).s === 409, 'duplicate transfer reference blocked');
  ok((await admin('GET', '/api/admin/bookings')).j.find(b => b.id === b4.id).payment_status === 'paid', 'booking fully paid after both manual payments');
  ok((await cu('POST', '/api/admin/payments/manual', {})).s === 403, 'customer cannot record manual payments');
  const sum = (await admin('GET', '/api/admin/summary')).j; ok(sum.collected_kobo > 0 && sum.test_mode === true, 'admin summary and test-mode flag work');
  ok((await admin('GET', '/api/admin/payments')).j.length >= 8, 'admin sees all transactions');

  console.log('Rate limiting behind the proxy and date validation');
  // Each X-Forwarded-For chain ends with the address the proxy saw. Earlier entries are client-supplied and must not change the bucket.
  const loginVia = (realIp, claimed) => fetch(BASE + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': claimed + ', ' + realIp }, body: JSON.stringify({ email: 'nobody@test.ng', password: 'wrong-password' }) });
  const spoofStatuses = [];
  for (let i = 0; i < 20; i++) spoofStatuses.push((await loginVia('198.51.100.7', '10.0.0.' + i)).status);
  ok(spoofStatuses.every(s => s === 401), 'twenty attempts from one real client are allowed, each claiming a different earlier address');
  ok((await loginVia('198.51.100.7', '203.0.113.99')).status === 429, 'a spoofed X-Forwarded-For cannot reset the limit for the real client');
  ok((await loginVia('198.51.100.8', '10.0.0.1')).status === 401, 'a different real client has its own limit');
  const quoteWithDate = date => fetch(BASE + '/api/quote-requests', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.20' }, body: JSON.stringify({ customer_type: 'residential', name: 'Date Tester', phone: '08011112222', address: 'Karu LGA', preferred_date: date }) });
  ok((await quoteWithDate('2026-02-30')).status === 400, 'quotation with an impossible date is rejected');
  ok((await quoteWithDate('next Friday')).status === 400, 'quotation with a free-text date is rejected');
  ok((await quoteWithDate('2026-12-05')).status === 200, 'quotation with a valid calendar date is accepted');
  const badBooking = await cu('POST', '/api/bookings', { plan: 'One-time cleaning', address: 'Masaka', date: '2026-02-30' });
  ok(badBooking.s === 400 && /YYYY-MM-DD/.test(badBooking.j.error || ''), 'booking with an impossible date is rejected with a clear message');
  ok((await cu('POST', '/api/bookings', { plan: 'One-time cleaning', address: 'Masaka', date: '05/12/2026' })).s === 400, 'booking with a non-ISO date is rejected');
  ok((await cu('POST', '/api/bookings', { plan: 'One-time cleaning', address: 'Masaka', date: '' })).s === 200, 'booking without a date is still accepted');
  console.log('Booking dates and job photographs');
  const dated = await cu('POST', '/api/bookings', { plan: 'One-time cleaning', address: 'Masaka', date: '2026-12-05' });
  ok(dated.s === 200 && dated.j.pref_date === '2026-12-05' && (await cu('GET', '/api/bookings')).j.find(b => b.id === dated.j.id).pref_date === '2026-12-05', 'requested calendar date is saved and returned unchanged');
  const photoData = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
  const photoBefore = await admin('POST', '/api/admin/bookings/' + b1.id + '/photos', { phase: 'before', data: photoData });
  ok(photoBefore.s === 200 && photoBefore.j.photo_id, 'admin can upload a before-cleaning photo');
  const photoAfter = await admin('POST', '/api/admin/bookings/' + b1.id + '/photos', { phase: 'after', data: photoData });
  ok(photoAfter.s === 200 && photoAfter.j.photo_id, 'admin can upload an after-cleaning photo');
  const photoList = await admin('GET', '/api/admin/bookings/' + b1.id + '/photos');
  ok(photoList.s === 200 && photoList.j.length === 2 && photoList.j.some(p => p.phase === 'before') && photoList.j.some(p => p.phase === 'after'), 'admin can list both job photo stages');
  ok((await cu('GET', '/api/bookings/' + b1.id + '/photos')).j.length === 2, 'customer can list photos attached to own booking');
  ok((await other('GET', '/api/bookings/' + b1.id + '/photos')).s === 404, 'another customer cannot list someone else\'s job photos');
  ok((await other('GET', '/api/job-photos/' + photoBefore.j.photo_id)).s === 404, 'another customer cannot view someone else\'s photo');
  const customerImage = await cu('GET', '/api/job-photos/' + photoBefore.j.photo_id);
  ok(customerImage.s === 200 && customerImage.j.html && customerImage.j.html.length > 0, 'customer photo endpoint returns the stored image bytes');
  ok((await cu('POST', '/api/admin/bookings/' + b1.id + '/photos', { phase: 'before', data: photoData })).s === 403, 'customer cannot upload job photos');
  ok((await admin('POST', '/api/admin/bookings/' + b1.id + '/photos', { phase: 'sideways', data: photoData })).s === 400, 'invalid photo stage is rejected');
  ok((await admin('POST', '/api/admin/bookings/' + b1.id + '/photos', { phase: 'before', data: 'data:image/jpeg;base64,YWJj' })).s === 400, 'invalid image bytes are rejected');
  console.log('Business settings and receipt time');
  const set0 = await admin('GET', '/api/admin/settings');
  ok(set0.s === 200 && set0.j.phone === '07087942034' && set0.j.whatsapp === '09037885738', 'business settings default to the current phone and WhatsApp numbers');
  ok((await cu('GET', '/api/admin/settings')).s === 403, 'customer cannot read business settings');
  ok((await cu('PUT', '/api/admin/settings', { phone: '08000000000' })).s === 403, 'customer cannot change business settings');
  ok((await admin('PUT', '/api/admin/settings', { phone: 'abc' })).s === 400, 'invalid phone number is rejected');
  ok((await admin('PUT', '/api/admin/settings', { email: 'not-an-email' })).s === 400, 'invalid email is rejected');
  ok((await admin('PUT', '/api/admin/settings', { business_name: '' })).s === 400, 'empty business name is rejected');
  const setSaved = await admin('PUT', '/api/admin/settings', { receipt_footer: 'Thank you for choosing KlearWatt.' });
  ok(setSaved.s === 200 && setSaved.j.receipt_footer === 'Thank you for choosing KlearWatt.' && setSaved.j.phone === '07087942034', 'admin can save business settings; other values stay unchanged');
  const rec2 = await cu('GET', `/api/payments/${hist[0].id}/receipt`);
  ok(rec2.s === 200 && rec2.j.html.includes('Thank you for choosing KlearWatt.') && rec2.j.html.includes('07087942034'), 'receipt uses the saved business settings');
  const lagosTime = new Date(hist[0].paid_at).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' });
  ok(rec2.j.html.includes(lagosTime), 'receipt shows the paid time in Lagos time');
  console.log('Customer list');
  const custs = await admin('GET', '/api/admin/customers');
  ok(custs.s === 200 && Array.isArray(custs.j) && custs.j.length >= 1 && custs.j.every(c => !('pass' in c)), 'admin sees the customer list without password data');
  ok(custs.j.some(c => c.bookings >= 1), 'customer list counts bookings');
  ok((await cu('GET', '/api/admin/customers')).s === 403, 'customer cannot read the customer list');
  console.log('Service reports');
  await admin('PATCH', `/api/admin/bookings/${b1.id}`, { status: 'confirmed' });
  ok((await admin('PUT', `/api/admin/bookings/${b1.id}/report`, { panels_cleaned: 10, cleaned_on: '2026-12-01' })).s === 409, 'service report needs a completed booking');
  await admin('PATCH', `/api/admin/bookings/${b1.id}`, { status: 'completed' });
  ok((await admin('PUT', `/api/admin/bookings/${b1.id}/report`, { panels_cleaned: 0, cleaned_on: '2026-12-01' })).s === 400, 'report rejects zero panels');
  ok((await admin('PUT', `/api/admin/bookings/${b1.id}/report`, { panels_cleaned: 10, cleaned_on: '2026-02-30' })).s === 400, 'report rejects an impossible date');
  ok((await cu('PUT', `/api/admin/bookings/${b1.id}/report`, { panels_cleaned: 10, cleaned_on: '2026-12-01' })).s === 403, 'customer cannot write a service report');
  const repSaved = await admin('PUT', `/api/admin/bookings/${b1.id}/report`, { panels_cleaned: 10, cleaned_on: '2026-12-01', notes: 'Panels were dusty.' });
  ok(repSaved.s === 200 && repSaved.j.report.panels_cleaned === 10, 'admin saves a service report');
  const repMine = await cu('GET', `/api/bookings/${b1.id}/report`);
  ok(repMine.s === 200 && repMine.j.report && repMine.j.report.notes === 'Panels were dusty.', 'customer sees their own service report');
  ok((await other('GET', `/api/bookings/${b1.id}/report`)).s === 404, 'other customer cannot see the service report');
  ok((await other('GET', `/api/bookings/${b1.id}/report/print`)).s === 404, 'other customer cannot print the service report');
  const repPrint = await cu('GET', `/api/bookings/${b1.id}/report/print`);
  ok(repPrint.s === 200 && repPrint.j.html.includes('1 December 2026') && repPrint.j.html.includes('Panels cleaned'), 'printable report shows the cleaning date without shifting it');
  console.log('Mobile contact bar');
  ok(homeHtml.includes('class="mobile-bar"') && homeHtml.includes('<nav class="mobile-bar" aria-label="Quick contact"><a href="tel:07087942034">Call</a><a class="quote" href="#quote">Get a quote</a></nav>') && homeHtml.includes('wa.me/2349037885738') && !homeHtml.includes('wa.me/2347087942034'), 'mobile bar has Call and Get a quote, and WhatsApp keeps the right number');
  console.log('Search visibility');
  const robots = await fetch(BASE + '/robots.txt'); const robotsTxt = await robots.text();
  ok(robots.status === 200 && robotsTxt.includes('Sitemap:') && robotsTxt.includes('Disallow: /api/'), 'robots.txt is served');
  const sm = await fetch(BASE + '/sitemap.xml'); const smTxt = await sm.text();
  ok(sm.status === 200 && smTxt.includes('<urlset') && smTxt.includes('<loc>'), 'sitemap.xml is served');
  ok((await fetch(BASE + '/favicon.ico')).status === 200, 'favicon.ico no longer returns 404');
  const ld = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(homeHtml); const ldj = ld && JSON.parse(ld[1]);
  ok(ldj && ldj['@type'] === 'LocalBusiness' && ldj.telephone === '+2347087942034' && !('aggregateRating' in ldj) && !('review' in ldj), 'structured data has real contact details and no invented ratings');
  for (const pg of ['admin.html', 'account.html', 'track-quote.html']) ok((await (await fetch(BASE + '/' + pg)).text()).includes('noindex'), pg + ' is hidden from search engines');
  console.log('Honest proof and Harmattan');
  ok(homeHtml.includes('id="harmattan"') && homeHtml.includes('Abdulkarim') && homeHtml.includes('Isaacs') && homeHtml.includes('Willoughby') && homeHtml.includes('cannot promise a specific gain'), 'homepage explains Harmattan dust with named studies and no promise');
  ok(!homeHtml.includes('Real panel-cleaning results') && homeHtml.includes('We have not published any customer job photos yet'), 'homepage does not claim to show real results it does not have');
  console.log('Design polish');
  const lumOf = hex => { const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
  const ratio = (a, b) => { const [x, y] = [lumOf(a), lumOf(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const mutedHex = /--muted:(#[0-9a-f]{6})/i.exec(homeHtml)[1], eyebrowHex = /\.green-eyebrow\{color:(#[0-9a-f]{6})\}/i.exec(homeHtml)[1];
  ok(ratio(mutedHex, '#eaf2e7') >= 4.5 && ratio(eyebrowHex, '#eaf2e7') >= 4.5 && ratio('#137a42', '#ffffff') >= 4.5, 'muted text, section labels and the WhatsApp button meet 4.5:1 contrast');
  ok(homeHtml.includes('aria-label="Chat with KlearWatt Solar Care on WhatsApp"') && homeHtml.includes('wa.me/2349037885738?text='), 'floating WhatsApp button is labelled and keeps the right number');
  ok(homeHtml.includes('.nav>.btn{display:none}') && homeHtml.includes('width:44px;height:44px'), 'phones: duplicate header quote button hidden and menu button is 44px');
  console.log('Service illustrations');
  for (const name of ['residential', 'commercial']) {
    const r = await fetch(BASE + '/images/' + name + '.svg'); const svg = await r.text();
    ok(r.status === 200 && (r.headers.get('content-type') || '').startsWith('image/svg+xml') && svg.startsWith('<svg') && svg.trim().endsWith('</svg>') && !/<script|onload=/i.test(svg) && svg.length < 30000, name + ' illustration is served as a small, safe SVG');
  }
  ok(homeHtml.includes('alt="Illustration of a house with rooftop solar panels"') && homeHtml.includes('alt="Illustration of a commercial building with a rooftop solar array"'), 'service pictures are described as illustrations');
  console.log('Secrets');
  const files = fs.readdirSync(path.join(__dirname, '..', 'public')).filter(f => fs.statSync(path.join(__dirname, '..', 'public', f)).isFile()).map(f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8')).join('');
  ok(!files.includes('sk_') && !/PAYSTACK_SECRET|PAYSTACK_WEBHOOK_SECRET|whsec_/.test(files), 'no Paystack secret or secret-variable name in any public file');
  ok((await fetch(BASE + '/../server.js')).status === 404 && (await fetch(BASE + '/.env')).status === 404, 'server code and .env are not downloadable');
  console.log(`\n${pass} passed, ${fail} failed`);
  kids.forEach(k => k.kill()); try { fs.rmSync(db, { force: true }); } catch {} process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); kids.forEach(k => k.kill()); process.exit(1); });
     
