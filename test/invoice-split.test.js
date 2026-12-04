// Split invoices (12/4/2026): pick loads on a project-week and put them on their own invoice, either as
// a normal TMS invoice or recorded as already invoiced outside the TMS (for example DT1-4011,
// or a DT1-YYYY-NNNN number that is unused and already below that year's next_seq).
// Also proves the old behavior: with no split, a project-week still has exactly one invoice, and
// existing invoices, load rows, and the official number counter are not changed by splitting.
// Run: node test/invoice-split.test.js
const assert = require('assert');
const http = require('http');
const path = require('path');
const Database = require('better-sqlite3');
const h = require('./helpers/server');
const invoiceNumber = require('../lib/invoice-number');
const customerInvoice = require('../lib/customer-invoice');
const invoiceSplit = require('../lib/invoice-split');

const TINY_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGdAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/AL//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/AL//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/AL//2Q==',
  'base64'
);

function requestRaw(port, headers, opts) {
  const o = opts || {};
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: o.method || 'GET', path: o.path || '/', headers: headers || {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

function pdfText(buffer) {
  return Buffer.from(buffer).toString('latin1').replace(/\\([()\\])/g, '$1');
}

function openTempDb() {
  const dataDir = h.tempDataDir('dt1-split-unit-');
  const db = new Database(path.join(dataDir, 'dt1.db'));
  db.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE projects (
      id INTEGER PRIMARY KEY, customer_id INTEGER, project_name TEXT, display_name TEXT,
      default_rate REAL, invoice_min_qty REAL, invoice_billing_mode TEXT, invoice_billing_seeded INTEGER
    );
    CREATE TABLE loads (
      id INTEGER PRIMARY KEY, ticket_number TEXT, load_date DATE, project_id INTEGER, driver_id INTEGER,
      weight_quantity REAL, rate REAL, status TEXT
    );
    CREATE TABLE invoice_weeks (
      id INTEGER PRIMARY KEY, customer_id INTEGER, week_start DATE, week_end DATE,
      invoiced_at DATETIME, invoiced_by INTEGER, invoiced_by_name TEXT, invoiced_amount REAL,
      paid_at DATETIME, paid_by INTEGER, paid_by_name TEXT
    );
    CREATE TABLE invoice_tracker (
      id INTEGER PRIMARY KEY, customer_id INTEGER, project_id INTEGER, week_start DATE,
      amount_received REAL, UNIQUE(customer_id, project_id, week_start)
    );
  `);
  return db;
}

function columns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

function errCode(fn) {
  try { fn(); } catch (err) { return err.code || err.message; }
  return null;
}

(async () => {
  const { check, results } = h.makeChecker();

  // ---------------- unit checks ----------------
  await check('schema: two new tables only; existing invoice tables keep their columns; running twice is safe', () => {
    const db = openTempDb();
    customerInvoice.ensureSchema(db);
    const projectInvoiceCols = columns(db, 'project_invoices');
    const trackerCols = columns(db, 'invoice_tracker');
    const loadCols = columns(db, 'loads');
    customerInvoice.ensureSchema(db);
    invoiceSplit.ensureSchema(db);
    assert.deepStrictEqual(columns(db, 'project_invoices'), projectInvoiceCols);
    assert.deepStrictEqual(columns(db, 'invoice_tracker'), trackerCols);
    assert.deepStrictEqual(columns(db, 'loads'), loadCols);
    assert.ok(projectInvoiceCols.includes('invoice_number') && !projectInvoiceCols.includes('source'));
    assert.ok(columns(db, 'split_invoices').includes('source'));
    assert.deepStrictEqual(columns(db, 'split_invoice_loads'), ['id', 'split_id', 'load_id', 'released_at', 'created_at']);
    // The one-invoice-per-project-week rule on the original table is untouched.
    db.prepare("INSERT INTO project_invoices (customer_id, project_id, week_start) VALUES (1, 1, '2026-11-02')").run();
    assert.throws(() => db.prepare("INSERT INTO project_invoices (customer_id, project_id, week_start) VALUES (1, 1, '2026-11-02')").run(), /UNIQUE/);
    db.close();
  });

  await check('external numbers: non-DT1 stay as typed; official DT1-YYYY-NNNN is canonicalized, not refused here', () => {
    const db = openTempDb();
    customerInvoice.ensureSchema(db);
    assert.strictEqual(invoiceSplit.normalizeExternalNumber('  DT1-4011 '), 'DT1-4011');
    assert.strictEqual(invoiceNumber.parseInvoiceNumber('DT1-4011'), null, 'DT1-4011 is not an official TMS number');
    assert.strictEqual(errCode(() => invoiceSplit.normalizeExternalNumber('')), 'number-required');
    assert.strictEqual(invoiceSplit.normalizeExternalNumber('DT1-2026-4011'), 'DT1-2026-4011');
    assert.strictEqual(invoiceSplit.normalizeExternalNumber('dt1 - 2026-4030'), 'DT1-2026-4030');
    assert.strictEqual(errCode(() => invoiceSplit.normalizeExternalNumber('<script>')), 'number-invalid');
    db.prepare("INSERT INTO project_invoices (customer_id, project_id, week_start, invoice_number) VALUES (1, 1, '2026-11-09', 'DT1-2026-4014')").run();
    assert.ok(invoiceSplit.numberInUse(db, 'dt1-2026-4014'));
    assert.ok(!invoiceSplit.numberInUse(db, 'DT1-4011'));
    db.close();
  });

  await check('official-format external numbers: accepted below next_seq; refused at/above it, when a TMS invoice uses it, or when duplicated; non-DT1 unchanged; counter never moves', () => {
    const db = openTempDb();
    customerInvoice.ensureSchema(db);
    invoiceSplit.ensureSchema(db);
    const week = { start: '2026-11-23', end: '2026-11-29' };
    const base = { customerId: 1, projectId: 1, week, allowedLoadIds: [1, 2, 3, 4], actorId: 4, actorName: 'Logan' };
    const counterRows = () => db.prepare('SELECT year, next_seq FROM invoice_number_counters ORDER BY year').all();

    // Remove the 2026 seed so we can prove a record below the implicit start does not write a counter row.
    db.prepare('DELETE FROM invoice_number_counters').run();
    assert.strictEqual(invoiceSplit.peekNextSeq(db, 2026), 4012);
    const implicit = invoiceSplit.createSplit(db, Object.assign({ source: 'external', loadIds: [1], number: 'DT1-2026-4011', amount: 10 }, base));
    assert.strictEqual(implicit.invoice_number, 'DT1-2026-4011');
    assert.strictEqual(implicit.invoice_seq, null);
    assert.strictEqual(implicit.source, 'external');
    assert.deepStrictEqual(counterRows(), [], 'recording an official-format external number must not create a counter row');

    invoiceNumber.ensureCounterSchema(db);
    db.prepare('UPDATE invoice_number_counters SET next_seq = 4032 WHERE year = 2026').run();
    const counterBefore = JSON.stringify(counterRows());
    assert.strictEqual(invoiceSplit.peekNextSeq(db, 2026), 4032);

    const accepted = invoiceSplit.createSplit(db, Object.assign({ source: 'external', loadIds: [2], number: 'dt1-2026-4030', amount: 3300.95 }, base));
    assert.strictEqual(accepted.invoice_number, 'DT1-2026-4030');
    assert.strictEqual(accepted.invoice_seq, null);
    assert.strictEqual(Number(accepted.amount), 3300.95);
    assert.strictEqual(JSON.stringify(counterRows()), counterBefore, 'accepted DT1 number below next_seq does not advance or consume the counter');

    assert.strictEqual(errCode(() => invoiceSplit.createSplit(db, Object.assign({ source: 'external', loadIds: [3], number: 'DT1-2026-4032', amount: 100 }, base))), 'number-official', 'rejected at next_seq');
    assert.strictEqual(errCode(() => invoiceSplit.createSplit(db, Object.assign({ source: 'external', loadIds: [3], number: 'DT1-2026-4040', amount: 100 }, base))), 'number-official', 'rejected above next_seq');

    db.prepare("INSERT INTO project_invoices (customer_id, project_id, week_start, invoice_number) VALUES (1, 2, '2026-11-02', 'DT1-2026-4028')").run();
    assert.strictEqual(errCode(() => invoiceSplit.createSplit(db, Object.assign({ source: 'external', loadIds: [3], number: 'DT1-2026-4028', amount: 100 }, base))), 'number-in-use', 'rejected when a TMS invoice already uses it');
    assert.strictEqual(errCode(() => invoiceSplit.createSplit(db, Object.assign({ source: 'external', loadIds: [3], number: 'DT1-2026-4030', amount: 100 }, base))), 'number-in-use', 'rejected for a duplicate external record');

    const other = invoiceSplit.createSplit(db, Object.assign({ source: 'external', loadIds: [3], number: '  DT1-4011 ', amount: 2602.62 }, base));
    assert.strictEqual(other.invoice_number, 'DT1-4011', 'non-DT1 numbers still stored as typed');
    assert.strictEqual(JSON.stringify(counterRows()), counterBefore, 'non-DT1 records still leave the counter alone');

    assert.strictEqual(errCode(() => invoiceSplit.createSplit(db, Object.assign({ source: 'external', loadIds: [4], number: 'DT1-2027-0001', amount: 100 }, base))), 'number-official');
    assert.deepStrictEqual(counterRows().filter((row) => row.year === 2027), [], 'a refused future-year official number must not seed that year\'s counter');

    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM split_invoices').get().n, 3, 'failed creates left nothing behind');
    db.close();
  });

  await check('a load can sit on only one live split invoice; releasing frees it; flagging only touches TMS splits', () => {
    const db = openTempDb();
    customerInvoice.ensureSchema(db);
    const week = { start: '2026-11-02', end: '2026-11-08' };
    const base = { customerId: 1, projectId: 1, week, allowedLoadIds: [1, 2, 3], actorId: 4, actorName: 'Logan', clock: new Date('2026-12-04T15:00:00Z') };
    const counter = () => JSON.stringify(db.prepare('SELECT * FROM invoice_number_counters ORDER BY year').all());
    const counterBefore = counter();
    const ext = invoiceSplit.createSplit(db, Object.assign({ source: 'external', loadIds: [1, 2], number: 'DT1-4011', amount: 590 }, base));
    assert.strictEqual(ext.invoice_number, 'DT1-4011');
    assert.strictEqual(ext.invoice_seq, null);
    assert.strictEqual(counter(), counterBefore, 'external numbers never touch the official counter');
    assert.strictEqual(errCode(() => invoiceSplit.createSplit(db, Object.assign({ source: 'tms', loadIds: [2, 3], amount: 100 }, base))), 'already-claimed');
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM split_invoices').get().n, 1, 'failed create left nothing behind');
    assert.strictEqual(errCode(() => invoiceSplit.createSplit(db, Object.assign({ source: 'tms', loadIds: [9], amount: 100 }, base))), 'bad-loads');
    assert.strictEqual(errCode(() => invoiceSplit.createSplit(db, Object.assign({ source: 'tms', loadIds: [], amount: 100 }, base))), 'no-loads');
    assert.throws(() => db.prepare('INSERT INTO split_invoice_loads (split_id, load_id) VALUES (?, 1)').run(ext.id), /UNIQUE/);
    const tms = invoiceSplit.createSplit(db, Object.assign({ source: 'tms', loadIds: [3], amount: 100 }, base));
    assert.strictEqual(tms.invoice_number, 'DT1-2026-4012');
    assert.strictEqual(invoiceSplit.flagNeedsResending(db, [1, 3]), 1);
    assert.strictEqual(invoiceSplit.getSplit(db, ext.id).needs_resending, 0);
    assert.strictEqual(invoiceSplit.getSplit(db, tms.id).needs_resending, 1);
    invoiceSplit.applySplitMark(db, { splitId: ext.id, mark: 'paid', actorName: 'Logan' });
    assert.strictEqual(errCode(() => invoiceSplit.applySplitMark(db, { splitId: ext.id, mark: 'release' })), 'paid');
    invoiceSplit.applySplitMark(db, { splitId: ext.id, mark: 'unpaid' });
    invoiceSplit.applySplitMark(db, { splitId: ext.id, mark: 'release', actorName: 'Logan' });
    assert.strictEqual(invoiceSplit.claimedLoads(db).has(1), false);
    assert.ok(invoiceSplit.getSplit(db, ext.id).voided_at, 'released split is kept on file');
    // The freed loads and the freed external number can be used again.
    const again = invoiceSplit.createSplit(db, Object.assign({ source: 'external', loadIds: [1], number: 'DT1-4011', amount: 300 }, base));
    assert.ok(again.id !== ext.id);
    db.close();
  });

  // ---------------- HTTP integration (West Rock style week) ----------------
  const adminPassword = 'Invoice-Split-Admin-1';
  const dataDir = h.tempDataDir('dt1-invoice-split-');
  const srv = await h.startServer({ DATA_DIR: dataDir, LOGAN_TMS_PASSWORD: adminPassword, LOGAN_API_TOKEN: '', SESSION_SECRET: 'invoice-split-test' });
  try {
    const admin = await h.loginAdmin(srv.port, adminPassword);
    const ids = await h.seedBasics(srv.port, dataDir, admin, { customer: 'Synagro', project: 'West Rock' });
    // Like h.form, but an array value is sent as repeated fields (the way the page's checkboxes post).
    const multiForm = (fields) => Object.entries(fields).map(([k, v]) => (Array.isArray(v)
      ? v.map((x) => `${encodeURIComponent(k)}=${encodeURIComponent(x)}`).join('&')
      : `${encodeURIComponent(k)}=${encodeURIComponent(v == null ? '' : v)}`)).filter(Boolean).join('&');
    const post = (p, fields) => h.request(srv.port, ids.auth, { method: 'POST', path: p, body: multiForm(fields) });
    const aGet = (p) => h.request(srv.port, { Cookie: h.cookieHeader(admin) }, { path: p });
    const pdfGet = (p) => requestRaw(srv.port, { Cookie: h.cookieHeader(admin) }, { path: p });
    const rows = (sql, params) => h.readRows(dataDir, sql, params);
    const idOf = (ticket) => rows('SELECT id FROM loads WHERE ticket_number = ?', [ticket])[0].id;

    await post('/drivers', { first_name: 'Devonne', last_name: 'Nelson', email: 'devonne@example.com', phone: '5555550141', pay_percentage: '30' });
    await post('/drivers', { first_name: 'James', last_name: 'Nelson', email: 'james@example.com', phone: '5555550142', pay_percentage: '30' });
    const devonne = rows("SELECT id FROM users WHERE email = 'devonne@example.com'")[0].id;
    const james = rows("SELECT id FROM users WHERE email = 'james@example.com'")[0].id;

    async function approve(ticket, date, driverId, qty) {
      const res = await post('/loads', {
        action: 'approve', load_date: date, ticket_number: ticket, project_id: ids.projectId, driver_id: driverId,
        weight_quantity: String(qty), rate: '10', has_fuel_surcharge: '0'
      });
      assert.strictEqual(res.status, 302, res.body.slice(0, 200));
      return idOf(ticket);
    }
    // Week A (Nov 2-8): Devonne 3 x $200, James 2 x $250 = $1,100.00.
    const dev = [await approve('1001', '2026-11-02', devonne, 20), await approve('1002', '2026-11-02', devonne, 20), await approve('1003', '2026-11-03', devonne, 20)];
    const jam = [await approve('2001', '2026-11-02', james, 25), await approve('2002', '2026-11-02', james, 25)];
    // Week B (Nov 9-15): two loads, invoiced the normal way first. Week C (Nov 16-22): three loads.
    const wkB = [await approve('3001', '2026-11-09', james, 20), await approve('3002', '2026-11-10', james, 20)];
    const wkC = [await approve('4001', '2026-11-16', devonne, 20), await approve('4002', '2026-11-17', devonne, 20), await approve('4003', '2026-11-18', james, 20)];
    rows('SELECT id, ticket_number FROM loads').forEach((l) => {
      h.writeDb(dataDir, (db) => db.prepare('INSERT INTO documents (load_id, filename, original_name, file_blob) VALUES (?, ?, ?, ?)')
        .run(l.id, `t${l.ticket_number}.jpg`, `t${l.ticket_number}.jpg`, TINY_JPEG));
    });
    const keyA = { customer_id: ids.customerId, project_id: ids.projectId, week_start: '2026-11-02' };
    const keyB = { customer_id: ids.customerId, project_id: ids.projectId, week_start: '2026-11-09' };
    const keyC = { customer_id: ids.customerId, project_id: ids.projectId, week_start: '2026-11-16' };
    const loadsBefore = rows('SELECT * FROM loads ORDER BY id');
    const countCards = (html, weekRange) => html.split(`Week of ${weekRange}`).length - 1;

    await check('old behavior: with no split a project-week is one invoice for all its loads, and generating keeps one number', async () => {
      const page = await aGet('/invoices');
      assert.strictEqual(countCards(page.body, 'November 2 - November 8'), 1);
      assert.ok(page.body.includes('<span>TOTAL</span><span>$1,100.00</span>'));
      assert.strictEqual(rows('SELECT COUNT(*) AS n FROM split_invoices')[0].n, 0);
      const gen = await post('/invoices/generate', Object.assign({ include_tickets: '1' }, keyB));
      assert.strictEqual(gen.status, 302);
      assert.ok(String(gen.headers.location).startsWith('/invoices/pdf?customer_id='));
      const row = rows('SELECT * FROM project_invoices WHERE week_start = ?', ['2026-11-09'])[0];
      assert.strictEqual(row.invoice_number, 'DT1-2026-4012');
      assert.strictEqual(Number(row.invoiced_amount), 400);
      await post('/invoices/generate', Object.assign({ include_tickets: '1' }, keyB));
      assert.strictEqual(rows('SELECT invoice_number FROM project_invoices WHERE week_start = ?', ['2026-11-09'])[0].invoice_number, 'DT1-2026-4012');
    });
    const weekBRow = rows('SELECT * FROM project_invoices WHERE week_start = ?', ['2026-11-09'])[0];
    const weekBTracker = rows('SELECT * FROM invoice_tracker WHERE week_start = ?', ['2026-11-09'])[0];

    await check('recording is refused for bad input and for a week that is already marked Invoiced; nothing is written', async () => {
      const ext = (fields) => post('/invoices/split/external', Object.assign({ external_number: 'DT1-4011', external_amount: '590.00' }, keyA, fields));
      const loc = (res) => String(res.headers.location);
      assert.ok(loc(await ext({})).includes('error=split-no-loads'));
      assert.ok(loc(await ext({ load_ids: dev, external_number: '' })).includes('error=split-number-required'));
      assert.ok(loc(await ext({ load_ids: dev, external_number: 'DT1-2026-4040' })).includes('error=split-number-official'));
      assert.ok(loc(await ext({ load_ids: dev, external_amount: '' })).includes('error=split-bad-amount'));
      assert.ok(loc(await ext({ load_ids: dev.concat(wkB[0]) })).includes('error=split-bad-loads'), 'a load from another week is refused');
      const blocked = await post('/invoices/split/external', Object.assign({ load_ids: wkB, external_number: 'DT1-4011', external_amount: '400' }, keyB));
      assert.ok(loc(blocked).includes('error=split-main-invoiced'));
      const generateBlocked = await post('/invoices/split/generate', Object.assign({ load_ids: [wkB[0]] }, keyB));
      assert.ok(loc(generateBlocked).includes('error=split-main-invoiced'));
      assert.strictEqual(rows('SELECT COUNT(*) AS n FROM split_invoices')[0].n, 0);
      assert.strictEqual(rows('SELECT COUNT(*) AS n FROM split_invoice_loads')[0].n, 0);
      const page = await aGet('/invoices?error=split-number-official');
      assert.ok(page.body.includes('at or above the next number the TMS will issue'));
    });

    const counterBefore = rows('SELECT next_seq FROM invoice_number_counters WHERE year = 2026')[0].next_seq;
    let externalId;
    await check('record Devonne\'s loads as already invoiced under DT1-4011 at the billed amount; the main invoice keeps only James\'s', async () => {
      const res = await post('/invoices/split/external', Object.assign({
        load_ids: dev, external_number: ' DT1-4011 ', external_amount: '590.00', external_note: 'factored on PCG schedule #100'
      }, keyA));
      assert.strictEqual(res.status, 302);
      assert.ok(String(res.headers.location).includes('saved=split-external'));
      const split = rows('SELECT * FROM split_invoices')[0];
      externalId = split.id;
      assert.strictEqual(split.source, 'external');
      assert.strictEqual(split.invoice_number, 'DT1-4011');
      assert.strictEqual(Number(split.amount), 590);
      assert.strictEqual(split.invoice_seq, null);
      assert.strictEqual(split.external_note, 'factored on PCG schedule #100');
      assert.ok(split.invoiced_by_name && split.invoiced_at);
      assert.deepStrictEqual(rows('SELECT load_id FROM split_invoice_loads WHERE released_at IS NULL ORDER BY load_id').map((r) => r.load_id), dev.slice().sort((a, b) => a - b));
      assert.strictEqual(rows('SELECT next_seq FROM invoice_number_counters WHERE year = 2026')[0].next_seq, counterBefore, 'official counter untouched');
      assert.strictEqual(rows('SELECT COUNT(*) AS n FROM project_invoices WHERE week_start = ?', ['2026-11-02'])[0].n, 0, 'no TMS invoice row was created');
      const page = await aGet('/invoices');
      assert.ok(page.body.includes('DT1-4011'));
      assert.ok(page.body.includes('Split · billed outside TMS'));
      assert.ok(page.body.includes('Recorded by'));
      assert.ok(page.body.includes('$590.00') && page.body.includes('TMS-calculated for these loads: $600.00'));
      assert.strictEqual(countCards(page.body, 'November 2 - November 8'), 2, 'one external card + one main card');
      assert.ok(page.body.includes('<span>TOTAL</span><span>$500.00</span>'), 'main invoice is James only');
      assert.ok(!page.body.includes('<span>TOTAL</span><span>$1,100.00</span>'));
      assert.ok(page.body.includes('remaining loads (1 on split invoice)'));
      const audit = rows("SELECT detail FROM audit_log WHERE action = 'Invoice recorded as billed outside the TMS'");
      assert.strictEqual(audit.length, 1);
      assert.ok(audit[0].detail.includes('DT1-4011') && audit[0].detail.includes('$590.00') && audit[0].detail.includes('TMS-calculated $600.00'));
    });

    await check('the same external number cannot be recorded twice, and the external invoice has no TMS PDF', async () => {
      const dup = await post('/invoices/split/external', Object.assign({ load_ids: jam, external_number: 'dt1-4011', external_amount: '500' }, keyA));
      assert.ok(String(dup.headers.location).includes('error=split-number-in-use'));
      const already = await post('/invoices/split/external', Object.assign({ load_ids: dev, external_number: 'OTHER-1', external_amount: '500' }, keyA));
      assert.ok(String(already.headers.location).includes('error=split-bad-loads'), 'loads already on a split are not on the main invoice any more');
      assert.strictEqual(rows('SELECT COUNT(*) AS n FROM split_invoices')[0].n, 1);
      const pdf = await pdfGet(`/invoices/pdf?split_id=${externalId}`);
      assert.strictEqual(pdf.status, 404);
    });

    await check('generating the week invoice now bills only James\'s loads, numbered from the official counter, with only his tickets', async () => {
      const res = await post('/invoices/generate', Object.assign({ include_tickets: '1' }, keyA));
      assert.strictEqual(res.status, 302);
      const row = rows('SELECT * FROM project_invoices WHERE week_start = ?', ['2026-11-02'])[0];
      assert.strictEqual(row.invoice_number, 'DT1-2026-4013');
      assert.strictEqual(Number(row.invoiced_amount), 500);
      assert.strictEqual(rows('SELECT next_seq FROM invoice_number_counters WHERE year = 2026')[0].next_seq, counterBefore + 1);
      const pdf = await pdfGet('/invoices/pdf?' + new URLSearchParams(Object.assign({ tickets: '1' }, keyA)).toString());
      assert.strictEqual(pdf.status, 200);
      const text = pdfText(pdf.body);
      assert.ok(text.includes('DT1-2026-4013'));
      assert.ok(text.includes('Ticket #: 2001') && text.includes('Ticket #: 2002'));
      ['1001', '1002', '1003'].forEach((t) => assert.ok(!text.includes(`Ticket #: ${t}`), `Devonne ticket ${t} is not on James's invoice`));
      assert.ok(!text.includes('DT1-4011'));
      const regen = await post('/invoices/generate', Object.assign({ include_tickets: '0' }, keyA));
      assert.strictEqual(regen.status, 302);
      assert.strictEqual(rows('SELECT invoice_number FROM project_invoices WHERE week_start = ?', ['2026-11-02'])[0].invoice_number, 'DT1-2026-4013', 'regenerate keeps the number');
    });

    await check('Invoice Tracker and Paid work per invoice: the external invoice has its own amount received', async () => {
      const tracker = await aGet('/invoices?tab=tracker');
      assert.ok(tracker.body.includes('DT1-4011') && tracker.body.includes('DT1-2026-4013'));
      assert.ok(tracker.body.includes('(split, billed outside TMS)'));
      const res = await post('/invoices/split/received', { split_id: externalId, amount_received: '590' });
      assert.ok(String(res.headers.location).includes('saved=received'));
      assert.strictEqual(Number(rows('SELECT amount_received FROM split_invoices WHERE id = ?', [externalId])[0].amount_received), 590);
      assert.strictEqual(rows('SELECT COUNT(*) AS n FROM invoice_tracker WHERE amount_received IS NOT NULL')[0].n, 0, 'James\'s invoice shows no payment');
      const bad = await post('/invoices/split/received', { split_id: externalId, amount_received: 'abc' });
      assert.ok(String(bad.headers.location).includes('bad-amount'));
      await post('/invoices/split/mark', { split_id: externalId, mark: 'paid' });
      assert.ok(rows('SELECT paid_at FROM split_invoices WHERE id = ?', [externalId])[0].paid_at);
      const blocked = await post('/invoices/split/mark', { split_id: externalId, mark: 'release' });
      assert.ok(String(blocked.headers.location).includes('error=split-paid'));
      assert.strictEqual(rows('SELECT COUNT(*) AS n FROM split_invoice_loads WHERE released_at IS NULL')[0].n, 3);
      await post('/invoices/split/mark', { split_id: externalId, mark: 'unpaid' });
      assert.strictEqual(rows('SELECT paid_at FROM split_invoices WHERE id = ?', [externalId])[0].paid_at, null);
      const paid = await aGet('/invoices?status=paid');
      assert.ok(!paid.body.includes('DT1-4011'));
    });

    let tmsSplitId;
    await check('generate a TMS invoice from selected loads: own number, PDF has only those loads, the rest stays on the main invoice', async () => {
      const res = await post('/invoices/split/generate', Object.assign({ load_ids: [wkC[0], wkC[1]], include_tickets: '1' }, keyC));
      assert.strictEqual(res.status, 302);
      const split = rows("SELECT * FROM split_invoices WHERE source = 'tms'")[0];
      tmsSplitId = split.id;
      assert.strictEqual(split.invoice_number, 'DT1-2026-4014');
      assert.strictEqual(split.invoice_seq, 4014);
      assert.strictEqual(Number(split.amount), 400);
      assert.ok(String(res.headers.location).includes(`/invoices/pdf?split_id=${split.id}`));
      const pdf = await pdfGet(`/invoices/pdf?split_id=${split.id}&tickets=1`);
      assert.strictEqual(pdf.status, 200);
      assert.ok(String(pdf.headers['content-disposition']).includes('DT1-2026-4014 - West Rock.pdf'));
      const text = pdfText(pdf.body);
      assert.ok(text.includes('DT1-2026-4014') && text.includes('Ticket #: 4001') && text.includes('Ticket #: 4002'));
      assert.ok(!text.includes('Ticket #: 4003'));
      const page = await aGet('/invoices');
      assert.strictEqual(countCards(page.body, 'November 16 - November 22'), 2);
      assert.ok(page.body.includes('Split invoice'));
      assert.ok(page.body.includes('<span>TOTAL</span><span>$200.00</span>'), 'remaining load is $200');
      const mainGen = await post('/invoices/generate', Object.assign({ include_tickets: '1' }, keyC));
      assert.strictEqual(mainGen.status, 302);
      const main = rows('SELECT * FROM project_invoices WHERE week_start = ?', ['2026-11-16'])[0];
      assert.strictEqual(main.invoice_number, 'DT1-2026-4015');
      assert.strictEqual(Number(main.invoiced_amount), 200);
      const regen = await post('/invoices/split/regenerate', { split_id: tmsSplitId, include_tickets: '1' });
      assert.strictEqual(regen.status, 302);
      assert.strictEqual(rows('SELECT invoice_number FROM split_invoices WHERE id = ?', [tmsSplitId])[0].invoice_number, 'DT1-2026-4014');
    });

    await check('releasing a split sends its loads back to the main invoice, which then shows a changed total; the number stays on file', async () => {
      const res = await post('/invoices/split/mark', { split_id: tmsSplitId, mark: 'release' });
      assert.ok(String(res.headers.location).includes('saved=split-released'));
      const split = rows('SELECT * FROM split_invoices WHERE id = ?', [tmsSplitId])[0];
      assert.ok(split.voided_at);
      assert.strictEqual(split.invoice_number, 'DT1-2026-4014');
      assert.strictEqual(rows('SELECT COUNT(*) AS n FROM split_invoice_loads WHERE split_id = ? AND released_at IS NULL', [tmsSplitId])[0].n, 0);
      assert.strictEqual(rows('SELECT COUNT(*) AS n FROM split_invoice_loads WHERE split_id = ?', [tmsSplitId])[0].n, 2, 'link history kept');
      assert.strictEqual(rows('SELECT next_seq FROM invoice_number_counters WHERE year = 2026')[0].next_seq, 4016, 'numbers are never reused');
      const page = await aGet('/invoices');
      assert.strictEqual(countCards(page.body, 'November 16 - November 22'), 1);
      assert.ok(page.body.includes('The total changed after this invoice was marked Invoiced (was $200.00, now $600.00)'));
    });

    await check('existing invoices, load rows, and the other week are unchanged by all of this', () => {
      assert.deepStrictEqual(rows('SELECT * FROM project_invoices WHERE week_start = ?', ['2026-11-09'])[0], weekBRow);
      assert.deepStrictEqual(rows('SELECT * FROM invoice_tracker WHERE week_start = ?', ['2026-11-09'])[0], weekBTracker);
      assert.deepStrictEqual(rows('SELECT * FROM loads ORDER BY id'), loadsBefore);
      assert.strictEqual(rows('SELECT COUNT(*) AS n FROM documents')[0].n, loadsBefore.length);
    });
  } finally {
    await h.stop(srv.child);
  }

  // Separate server: record DT1-2026-4030 on Synagro Richmond Plant Contractor, week Nov 23-29,
  // the same way Logan will after the 2026 counter is at 4032, and prove the tracker shows it.
  const adminPasswordB = 'Invoice-Split-Official-1';
  const dataDirB = h.tempDataDir('dt1-invoice-split-official-');
  const srvB = await h.startServer({ DATA_DIR: dataDirB, LOGAN_TMS_PASSWORD: adminPasswordB, LOGAN_API_TOKEN: '', SESSION_SECRET: 'invoice-split-official-test' });
  try {
    const adminB = await h.loginAdmin(srvB.port, adminPasswordB);
    const idsB = await h.seedBasics(srvB.port, dataDirB, adminB, { customer: 'Synagro', project: 'Richmond Plant Contractor' });
    const multiFormB = (fields) => Object.entries(fields).map(([k, v]) => (Array.isArray(v)
      ? v.map((x) => `${encodeURIComponent(k)}=${encodeURIComponent(x)}`).join('&')
      : `${encodeURIComponent(k)}=${encodeURIComponent(v == null ? '' : v)}`)).filter(Boolean).join('&');
    const postB = (p, fields) => h.request(srvB.port, idsB.auth, { method: 'POST', path: p, body: multiFormB(fields) });
    const getB = (p) => h.request(srvB.port, { Cookie: h.cookieHeader(adminB) }, { path: p });
    const rowsB = (sql, params) => h.readRows(dataDirB, sql, params);

    const loadRes = await postB('/loads', {
      action: 'approve', load_date: '2026-11-23', ticket_number: '4030A', project_id: idsB.projectId,
      driver_id: idsB.driverId, weight_quantity: '20', rate: '10', has_fuel_surcharge: '0'
    });
    assert.strictEqual(loadRes.status, 302, loadRes.body.slice(0, 200));
    const loadId = rowsB('SELECT id FROM loads WHERE ticket_number = ?', ['4030A'])[0].id;
    h.writeDb(dataDirB, (db) => {
      db.prepare('UPDATE invoice_number_counters SET next_seq = 4032 WHERE year = 2026').run();
    });
    const key = { customer_id: idsB.customerId, project_id: idsB.projectId, week_start: '2026-11-23' };

    await check('HTTP: official-format number at or above next_seq is refused; a used TMS number is refused', async () => {
      const reserved = await postB('/invoices/split/external', Object.assign({
        load_ids: [loadId], external_number: 'DT1-2026-4032', external_amount: '3300.95'
      }, key));
      assert.ok(String(reserved.headers.location).includes('error=split-number-official'));
      const above = await postB('/invoices/split/external', Object.assign({
        load_ids: [loadId], external_number: 'DT1-2026-4033', external_amount: '3300.95'
      }, key));
      assert.ok(String(above.headers.location).includes('error=split-number-official'));
      h.writeDb(dataDirB, (db) => {
        db.prepare("INSERT INTO project_invoices (customer_id, project_id, week_start, invoice_number) VALUES (?, ?, '2026-11-02', 'DT1-2026-4028')")
          .run(idsB.customerId, idsB.projectId);
      });
      const used = await postB('/invoices/split/external', Object.assign({
        load_ids: [loadId], external_number: 'DT1-2026-4028', external_amount: '1489.99'
      }, key));
      assert.ok(String(used.headers.location).includes('error=split-number-in-use'));
      assert.strictEqual(rowsB('SELECT COUNT(*) AS n FROM split_invoices')[0].n, 0);
      assert.strictEqual(rowsB('SELECT next_seq FROM invoice_number_counters WHERE year = 2026')[0].next_seq, 4032);
    });

    await check('HTTP: DT1-2026-4030 records on Richmond Plant Contractor Nov 23-29 and the tracker shows it as billed outside the TMS', async () => {
      const res = await postB('/invoices/split/external', Object.assign({
        load_ids: [loadId], external_number: 'dt1-2026-4030', external_amount: '3300.95',
        external_note: 'submitted to PCG'
      }, key));
      assert.strictEqual(res.status, 302);
      assert.ok(String(res.headers.location).includes('saved=split-external'));
      const split = rowsB('SELECT * FROM split_invoices')[0];
      assert.strictEqual(split.invoice_number, 'DT1-2026-4030');
      assert.strictEqual(split.source, 'external');
      assert.strictEqual(Number(split.amount), 3300.95);
      assert.strictEqual(split.invoice_seq, null);
      assert.strictEqual(rowsB('SELECT next_seq FROM invoice_number_counters WHERE year = 2026')[0].next_seq, 4032, 'counter not advanced');

      const weekPage = await getB('/invoices');
      assert.ok(weekPage.body.includes('Richmond Plant Contractor'));
      assert.ok(weekPage.body.includes('November 23 - November 29'));
      assert.ok(weekPage.body.includes('DT1-2026-4030'));
      assert.ok(weekPage.body.includes('Split · billed outside TMS'));
      assert.ok(weekPage.body.includes('$3,300.95'));

      const tracker = await getB('/invoices?tab=tracker');
      assert.ok(tracker.body.includes('Richmond Plant Contractor'));
      assert.ok(tracker.body.includes('DT1-2026-4030'));
      assert.ok(tracker.body.includes('(split, billed outside TMS)'));
      assert.ok(tracker.body.includes('Invoiced'));
      assert.ok(!tracker.body.includes('Not invoiced'), 'the Nov 23-29 tracker row is no longer Not invoiced');
      assert.strictEqual(rowsB('SELECT COUNT(*) AS n FROM split_invoices')[0].n, 1);
    });
  } finally {
    await h.stop(srvB.child);
  }

  console.log(`\n${results.length} invoice-split checks passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
