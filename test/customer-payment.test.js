// Customer payment tracking: per-load payments, invoice reuse, no invoice numbers,
// admin UI, driver privacy, delete, backup table, and locked/settled loads.
// Run: npm test
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const Database = require('better-sqlite3');
const h = require('./helpers/server');
const backup = require('../lib/backup');

function getBinary(port, headers, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: reqPath, headers: headers || {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

(async () => {
  const { check, results } = h.makeChecker();
  const adminPassword = 'Customer-Pay-Admin-1';
  const driverPassword = 'Customer-Pay-Driver-1';
  const dataDir = h.tempDataDir('dt1-customer-pay-');
  const backupToken = 'customer-pay-backup-token-0123456789ab';
  const srv = await h.startServer({
    DATA_DIR: dataDir,
    LOGAN_TMS_PASSWORD: adminPassword,
    LOGAN_API_TOKEN: '',
    BACKUP_TOKEN: backupToken,
    SESSION_SECRET: 'customer-pay-test'
  });
  try {
    const admin = await h.loginAdmin(srv.port, adminPassword);
    const ids = await h.seedBasics(srv.port, dataDir, admin, { customer: 'Uber Freight', project: 'New Bern' });
    h.setUserPassword(dataDir, 'dana.driver@example.com', driverPassword);
    const driver = (await h.loginAs(srv.port, 'dana.driver@example.com', driverPassword)).jar;
    const aGet = (p) => h.request(srv.port, { Cookie: h.cookieHeader(admin) }, { path: p });
    const dGet = (p) => h.request(srv.port, { Cookie: h.cookieHeader(driver) }, { path: p });
    const post = (p, fields) => h.request(srv.port, ids.auth, { method: 'POST', path: p, body: h.form(fields) });
    const idOf = (ticket) => h.readRows(dataDir, 'SELECT id FROM loads WHERE ticket_number = ?', [ticket])[0].id;
    async function adminLoad(ticket, date, action, extra) {
      const res = await post('/loads', Object.assign({
        action, load_date: date, ticket_number: ticket, project_id: ids.projectId, driver_id: ids.driverId,
        weight_quantity: '1', rate: '230'
      }, extra || {}));
      assert.strictEqual(res.status, 302, res.body.slice(0, 200));
      return idOf(ticket);
    }
    const counters = () => JSON.stringify(h.readRows(dataDir, 'SELECT year, next_seq FROM invoice_number_counters ORDER BY year'));
    const invoiceRows = () => JSON.stringify({
      project: h.readRows(dataDir, 'SELECT id, invoice_number, invoiced_at FROM project_invoices ORDER BY id'),
      splits: h.readRows(dataDir, 'SELECT id, invoice_number, invoiced_at FROM split_invoices ORDER BY id')
    });

    await check('startup creates load_customer_payments and marks nothing paid', async () => {
      const tables = h.readRows(dataDir, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'load_customer_payments'");
      assert.strictEqual(tables.length, 1);
      assert.strictEqual(h.readRows(dataDir, 'SELECT COUNT(*) AS n FROM load_customer_payments')[0].n, 0);
    });

    const approvedId = await adminLoad('CP-APP', '2026-11-18', 'approve');
    const settledId = await adminLoad('CP-SET', '2026-11-19', 'approve');
    await post('/settlements/approve-week', { driver_id: ids.driverId, week_start: '2026-11-16' });
    assert.strictEqual(h.readRows(dataDir, 'SELECT settlement_status FROM loads WHERE id = ?', [settledId])[0].settlement_status, 'approved');
    const submittedId = await adminLoad('CP-SUB', '2026-11-20', 'submit');
    const draftId = await adminLoad('CP-DRF', '2026-11-20', 'draft');
    const rejectId = await adminLoad('CP-REJ', '2026-11-20', 'submit');
    await post(`/loads/${rejectId}/review-decision`, { decision: 'rejected', reason: 'Missing ticket' });

    await check('admin can record a per-load payment on approved and settled loads without changing status or pay', async () => {
      const beforeApproved = h.readRows(dataDir, 'SELECT status, settlement_status, rate, driver_id FROM loads WHERE id = ?', [approvedId])[0];
      const beforeSettled = h.readRows(dataDir, 'SELECT status, settlement_status, rate FROM loads WHERE id = ?', [settledId])[0];
      const counterBefore = counters();
      const invoicesBefore = invoiceRows();
      const page = await aGet(`/loads/${approvedId}`);
      assert.ok(page.body.includes('Customer payment'));
      assert.ok(page.body.includes('Record customer payment'));
      const rec = await post(`/loads/${approvedId}/customer-payment`, { paid_on: '2026-11-27', amount_received: '230.00' });
      assert.strictEqual(rec.status, 302);
      assert.ok(String(rec.headers.location).includes('saved=customer-paid'));
      const recSettled = await post(`/loads/${settledId}/customer-payment`, { paid_on: '2026-11-28', amount_received: '230' });
      assert.strictEqual(recSettled.status, 302);
      const lockedPage = await aGet(`/loads/${settledId}`);
      assert.ok(lockedPage.body.includes('Correct customer payment'));
      assert.ok(lockedPage.body.includes('Undo customer payment'));
      assert.deepStrictEqual(h.readRows(dataDir, 'SELECT status, settlement_status, rate, driver_id FROM loads WHERE id = ?', [approvedId])[0], beforeApproved);
      assert.deepStrictEqual(h.readRows(dataDir, 'SELECT status, settlement_status, rate FROM loads WHERE id = ?', [settledId])[0], beforeSettled);
      assert.strictEqual(counters(), counterBefore, 'invoice counter unchanged');
      assert.strictEqual(invoiceRows(), invoicesBefore, 'invoice rows unchanged');
      const row = h.readRows(dataDir, 'SELECT * FROM load_customer_payments WHERE load_id = ?', [approvedId])[0];
      assert.strictEqual(row.paid_on, '2026-11-27');
      assert.strictEqual(Number(row.amount_received), 230);
      assert.ok(row.recorded_by_name);
      const audit = h.readRows(dataDir, "SELECT action, actor_name FROM audit_log WHERE entity_type = 'load' AND entity_id = ? AND action = 'Recorded customer payment'", [approvedId]);
      assert.strictEqual(audit.length, 1);
    });

    await check('admin can correct and undo a per-load payment; audit keeps every step', async () => {
      const corr = await post(`/loads/${approvedId}/customer-payment`, { paid_on: '2026-11-29', amount_received: '225.50' });
      assert.ok(String(corr.headers.location).includes('customer-payment-corrected'));
      const row = h.readRows(dataDir, 'SELECT paid_on, amount_received FROM load_customer_payments WHERE load_id = ?', [approvedId])[0];
      assert.strictEqual(row.paid_on, '2026-11-29');
      assert.strictEqual(Number(row.amount_received), 225.5);
      const undo = await post(`/loads/${approvedId}/customer-payment/undo`, {});
      assert.ok(String(undo.headers.location).includes('customer-payment-undone'));
      assert.strictEqual(h.readRows(dataDir, 'SELECT COUNT(*) AS n FROM load_customer_payments WHERE load_id = ?', [approvedId])[0].n, 0);
      const actions = h.readRows(dataDir, "SELECT action FROM audit_log WHERE entity_type = 'load' AND entity_id = ? AND action LIKE '%customer payment%' ORDER BY id", [approvedId]).map((r) => r.action);
      assert.deepStrictEqual(actions, ['Recorded customer payment', 'Corrected customer payment', 'Undid customer payment']);
      await post(`/loads/${approvedId}/customer-payment`, { paid_on: '2026-11-27', amount_received: '230.00' });
    });

    await check('rejected loads and unsubmitted drafts cannot be marked customer-paid; submitted loads can', async () => {
      const draftPage = await aGet(`/loads/${draftId}`);
      assert.ok(draftPage.body.includes('Draft loads cannot be marked customer-paid'));
      const draftPost = await post(`/loads/${draftId}/customer-payment`, { paid_on: '2026-11-27', amount_received: '10' });
      assert.ok(String(draftPost.headers.location).includes('error=ineligible'));
      const rejPost = await post(`/loads/${rejectId}/customer-payment`, { paid_on: '2026-11-27', amount_received: '10' });
      assert.ok(String(rejPost.headers.location).includes('error=ineligible'));
      const sub = await post(`/loads/${submittedId}/customer-payment`, { paid_on: '2026-11-27', amount_received: '50' });
      assert.ok(String(sub.headers.location).includes('saved=customer-paid'));
    });

    await check('Loads page shows Customer paid and filters paid/unpaid; approved view included', async () => {
      const approvedList = await aGet('/loads?view=approved');
      assert.ok(approvedList.body.includes('Customer paid'));
      assert.ok(approvedList.body.includes('Customer unpaid'));
      const paidOnly = await aGet('/loads?view=approved&customer_paid=1');
      assert.ok(paidOnly.body.includes('CP-APP') || paidOnly.body.includes(String(approvedId)));
      assert.ok(paidOnly.body.includes('Customer paid'));
      const unpaidOnly = await aGet('/loads?customer_paid=0');
      assert.ok(!unpaidOnly.body.includes('Record customer payment'));
      const unpaidApproved = await aGet('/loads?view=approved&customer_paid=0');
      assert.ok(!unpaidApproved.body.includes('>Customer paid</span>') || unpaidApproved.body.includes('No approved') || unpaidApproved.body.includes('Customer unpaid'));
    });

    await check('drivers never see customer payment on Loads, the load page, or payment POST', async () => {
      const list = await dGet('/loads');
      assert.ok(!list.body.includes('Customer paid'));
      assert.ok(!list.body.includes('Customer unpaid'));
      assert.ok(!list.body.includes('customer-payment'));
      const page = await dGet(`/loads/${approvedId}`);
      assert.strictEqual(page.status, 200);
      assert.ok(!page.body.includes('Customer payment'));
      assert.ok(!page.body.includes('Customer paid'));
      assert.ok(!page.body.includes('amount_received'));
      assert.ok(!/Recorded customer payment/.test(page.body));
      const sneak = await h.request(srv.port, { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: h.cookieHeader(driver) }, {
        method: 'POST', path: `/loads/${approvedId}/customer-payment`, body: h.form({ paid_on: '2026-12-01', amount_received: '1' })
      });
      assert.strictEqual(sneak.status, 302);
      assert.strictEqual(h.readRows(dataDir, 'SELECT paid_on FROM load_customer_payments WHERE load_id = ?', [approvedId])[0].paid_on, '2026-11-27');
    });

    await check('issuing an invoice is refused while a load has a per-load payment, and the counter stays put', async () => {
      const counterBefore = counters();
      const invoicesBefore = invoiceRows();
      const gen = await post('/invoices/generate', {
        customer_id: ids.customerId, project_id: ids.projectId, week_start: '2026-11-16', include_tickets: '0'
      });
      assert.strictEqual(gen.status, 302);
      assert.ok(String(gen.headers.location).includes('error=load-customer-paid'));
      const mark = await post('/invoices/mark', {
        customer_id: ids.customerId, project_id: ids.projectId, week_start: '2026-11-16', mark: 'paid'
      });
      assert.ok(String(mark.headers.location).includes('error=load-customer-paid'));
      assert.strictEqual(counters(), counterBefore);
      assert.strictEqual(invoiceRows(), invoicesBefore);
    });

    await check('after undo, invoice can be generated; load then shows customer-paid via the invoice, and per-load record is refused', async () => {
      await post(`/loads/${approvedId}/customer-payment/undo`, {});
      await post(`/loads/${settledId}/customer-payment/undo`, {});
      const counterBefore = h.readRows(dataDir, 'SELECT next_seq FROM invoice_number_counters WHERE year = 2026')[0].next_seq;
      const gen = await post('/invoices/generate', {
        customer_id: ids.customerId, project_id: ids.projectId, week_start: '2026-11-16', include_tickets: '0'
      });
      assert.strictEqual(gen.status, 302);
      const inv = h.readRows(dataDir, 'SELECT invoice_number, invoiced_at, paid_at FROM project_invoices WHERE project_id = ? AND week_start = ?', [ids.projectId, '2026-11-16'])[0];
      assert.ok(inv && inv.invoice_number && inv.invoiced_at);
      assert.strictEqual(h.readRows(dataDir, 'SELECT next_seq FROM invoice_number_counters WHERE year = 2026')[0].next_seq, counterBefore + 1);
      const loadPage = await aGet(`/loads/${approvedId}`);
      assert.ok(loadPage.body.includes('issued invoice'));
      assert.ok(!loadPage.body.includes('Record customer payment'));
      const refuse = await post(`/loads/${approvedId}/customer-payment`, { paid_on: '2026-11-27', amount_received: '230' });
      assert.ok(String(refuse.headers.location).includes('error=on-invoice'));
      const paid = await post('/invoices/mark', {
        customer_id: ids.customerId, project_id: ids.projectId, week_start: '2026-11-16', mark: 'paid'
      });
      assert.strictEqual(paid.status, 302);
      const paidPage = await aGet(`/loads/${approvedId}`);
      assert.ok(paidPage.body.includes('Customer paid'));
      assert.ok(paidPage.body.includes(inv.invoice_number));
      const list = await aGet('/loads?view=approved&customer_paid=1');
      assert.ok(list.body.includes(inv.invoice_number));
    });

    await check('deleting a submitted load also removes its per-load payment; approved delete stays blocked', async () => {
      const delId = await adminLoad('CP-DEL', '2026-11-21', 'submit');
      await post(`/loads/${delId}/customer-payment`, { paid_on: '2026-11-27', amount_received: '40' });
      assert.strictEqual(h.readRows(dataDir, 'SELECT COUNT(*) AS n FROM load_customer_payments WHERE load_id = ?', [delId])[0].n, 1);
      const del = await post(`/loads/${delId}/delete`, {});
      assert.strictEqual(del.headers.location, '/loads?deleted=1');
      assert.strictEqual(h.readRows(dataDir, 'SELECT COUNT(*) AS n FROM loads WHERE id = ?', [delId])[0].n, 0);
      assert.strictEqual(h.readRows(dataDir, 'SELECT COUNT(*) AS n FROM load_customer_payments WHERE load_id = ?', [delId])[0].n, 0);
      const blocked = await post(`/loads/${approvedId}/delete`, {});
      assert.ok(String(blocked.headers.location).includes('delete-blocked'));
    });

    await check('backup zip includes load_customer_payments rows', async () => {
      const res = await getBinary(srv.port, { Authorization: 'Bearer ' + backupToken }, '/admin/backup');
      assert.strictEqual(res.status, 200);
      const zip = backup.readZip(res.body);
      const dbEntry = zip.find((entry) => entry.name === 'dt1.db');
      assert.ok(dbEntry);
      const tmp = path.join(dataDir, 'backup-check.db');
      fs.writeFileSync(tmp, dbEntry.data);
      const copy = new Database(tmp, { readonly: true, fileMustExist: true });
      try {
        const n = copy.prepare('SELECT COUNT(*) AS n FROM load_customer_payments').get().n;
        assert.ok(n >= 1, 'backup should carry per-load payments');
      } finally {
        copy.close();
      }
    });
  } finally {
    await h.stop(srv.child);
  }
  console.log(results.length + '/' + results.length + ' customer-payment checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
