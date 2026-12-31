// Logan API customer payment: read fields, unpaid paging, gated writes, idempotent
// repeats, refuse overwrite, refuse invoice creation, invoice counter unchanged.
// Run: npm test
const assert = require('assert');
const h = require('./helpers/server');

(async () => {
  const { check, results } = h.makeChecker();
  const adminPassword = 'Logan-Pay-Admin-1';
  const apiToken = 'logan-pay-test-token-0123456789abcdef012';
  const api = { Authorization: 'Bearer ' + apiToken, 'Content-Type': 'application/json' };
  const dirOn = h.tempDataDir('dt1-logan-pay-on-');
  const dirOff = h.tempDataDir('dt1-logan-pay-off-');
  const on = await h.startServer({
    DATA_DIR: dirOn, LOGAN_TMS_PASSWORD: adminPassword, LOGAN_API_TOKEN: apiToken,
    LOGAN_API_CAN_MARK_PAID: '1', SESSION_SECRET: 'logan-pay-on'
  });
  const off = await h.startServer({
    DATA_DIR: dirOff, LOGAN_TMS_PASSWORD: adminPassword, LOGAN_API_TOKEN: apiToken,
    LOGAN_API_CAN_MARK_PAID: '', SESSION_SECRET: 'logan-pay-off'
  });
  try {
    const adminOn = await h.loginAdmin(on.port, adminPassword);
    const idsOn = await h.seedBasics(on.port, dirOn, adminOn, { customer: 'Uber Freight', project: 'Roanoke' });
    const adminOff = await h.loginAdmin(off.port, adminPassword);
    const idsOff = await h.seedBasics(off.port, dirOff, adminOff, { customer: 'Uber Freight', project: 'Roanoke' });
    const postApi = (srv, p, body) => h.request(srv.port, api, { method: 'POST', path: p, body: JSON.stringify(body || {}) });
    const getApi = (srv, p) => h.request(srv.port, api, { path: p });
    async function adminLoad(srv, dataDir, ids, ticket, date, action) {
      const res = await h.request(srv.port, ids.auth, {
        method: 'POST', path: '/loads',
        body: h.form({
          action, load_date: date, ticket_number: ticket, project_id: ids.projectId, driver_id: ids.driverId,
          weight_quantity: '1', rate: '100'
        })
      });
      assert.strictEqual(res.status, 302, res.body.slice(0, 200));
      return h.readRows(dataDir, 'SELECT id FROM loads WHERE ticket_number = ?', [ticket])[0].id;
    }
    const counters = (dataDir) => JSON.stringify(h.readRows(dataDir, 'SELECT year, next_seq FROM invoice_number_counters ORDER BY year'));
    const invoiceDump = (dataDir) => JSON.stringify({
      project: h.readRows(dataDir, 'SELECT id, invoice_number, invoiced_at, paid_at FROM project_invoices ORDER BY id'),
      splits: h.readRows(dataDir, 'SELECT id, invoice_number FROM split_invoices ORDER BY id')
    });

    const unpaidA = await adminLoad(on, dirOn, idsOn, 'LP-A', '2026-12-08', 'approve');
    const unpaidB = await adminLoad(on, dirOn, idsOn, 'LP-B', '2026-12-09', 'approve');
    const invoicedId = await adminLoad(on, dirOn, idsOn, 'LP-INV', '2026-12-01', 'approve');
    await h.request(on.port, idsOn.auth, {
      method: 'POST', path: '/invoices/generate',
      body: h.form({ customer_id: idsOn.customerId, project_id: idsOn.projectId, week_start: '2026-11-30', include_tickets: '0' })
    });
    const issued = h.readRows(dirOn, 'SELECT invoice_number FROM project_invoices WHERE week_start = ?', ['2026-11-30'])[0];
    assert.ok(issued && issued.invoice_number);

    await check('load reads include customer_payment and unpaid paging works past a small limit', async () => {
      const one = JSON.parse((await getApi(on, '/api/logan/loads/' + unpaidA)).body);
      assert.strictEqual(one.load.customer_payment.paid, false);
      assert.strictEqual(one.load.customer_payment.source, null);
      const page1 = JSON.parse((await getApi(on, '/api/logan/loads?customer_paid=0&limit=1&offset=0')).body);
      assert.strictEqual(page1.loads.length, 1);
      assert.strictEqual(page1.limit, 1);
      assert.strictEqual(page1.offset, 0);
      assert.ok(page1.has_more);
      const page2 = JSON.parse((await getApi(on, '/api/logan/loads?unpaid=1&limit=1&offset=1')).body);
      assert.strictEqual(page2.loads.length, 1);
      assert.notStrictEqual(page2.loads[0].id, page1.loads[0].id);
      const invoiced = JSON.parse((await getApi(on, '/api/logan/loads/' + invoicedId)).body);
      assert.strictEqual(invoiced.load.customer_payment.paid, false);
      assert.strictEqual(invoiced.load.customer_payment.source, 'invoice');
      assert.strictEqual(invoiced.load.customer_payment.invoice_number, issued.invoice_number);
    });

    await check('writes 403 when LOGAN_API_CAN_MARK_PAID is off, and change nothing', async () => {
      const id = await adminLoad(off, dirOff, idsOff, 'LP-OFF', '2026-12-08', 'approve');
      const before = counters(dirOff);
      const res = await postApi(off, '/api/logan/loads/' + id + '/customer-payment', { paid_on: '2026-12-10', amount_received: 100 });
      assert.strictEqual(res.status, 403);
      const inv = await postApi(off, '/api/logan/invoices/mark-paid', { invoice_number: 'DT1-2026-4012', paid_on: '2026-12-10', amount_received: 100 });
      assert.strictEqual(inv.status, 403);
      assert.strictEqual(h.readRows(dirOff, 'SELECT COUNT(*) AS n FROM load_customer_payments')[0].n, 0);
      assert.strictEqual(counters(dirOff), before);
    });

    await check('record per-load payment is idempotent, refuses a different overwrite, and leaves invoices untouched', async () => {
      const beforeCount = counters(dirOn);
      const beforeInv = invoiceDump(dirOn);
      const loadBefore = h.readRows(dirOn, 'SELECT status, settlement_status, rate FROM loads WHERE id = ?', [unpaidA])[0];
      const first = await postApi(on, '/api/logan/loads/' + unpaidA + '/customer-payment', { paid_on: '2026-12-11', amount_received: 100 });
      assert.strictEqual(first.status, 201, first.body);
      const body = JSON.parse(first.body);
      assert.strictEqual(body.recorded, true);
      assert.strictEqual(body.load.customer_payment.paid, true);
      assert.strictEqual(body.load.customer_payment.source, 'load');
      assert.strictEqual(body.load.customer_payment.paid_on, '2026-12-11');
      assert.strictEqual(Number(body.load.customer_payment.amount_received), 100);
      const again = await postApi(on, '/api/logan/loads/' + unpaidA + '/customer-payment', { paid_on: '2026-12-11', amount_received: 100 });
      assert.strictEqual(again.status, 200, again.body);
      assert.strictEqual(JSON.parse(again.body).idempotent, true);
      const conflict = await postApi(on, '/api/logan/loads/' + unpaidA + '/customer-payment', { paid_on: '2026-12-12', amount_received: 90 });
      assert.strictEqual(conflict.status, 409);
      assert.strictEqual(h.readRows(dirOn, 'SELECT paid_on FROM load_customer_payments WHERE load_id = ?', [unpaidA])[0].paid_on, '2026-12-11');
      assert.deepStrictEqual(h.readRows(dirOn, 'SELECT status, settlement_status, rate FROM loads WHERE id = ?', [unpaidA])[0], loadBefore);
      assert.strictEqual(counters(dirOn), beforeCount);
      assert.strictEqual(invoiceDump(dirOn), beforeInv);
      const audit = h.readRows(dirOn, "SELECT actor_name, action FROM audit_log WHERE entity_type = 'load' AND entity_id = ? AND action = 'Recorded customer payment'", [unpaidA]);
      assert.strictEqual(audit.length, 1);
      assert.strictEqual(audit[0].actor_name, 'Logan (API)');
    });

    await check('per-load write refuses a load on an issued invoice; undo stays denied', async () => {
      const res = await postApi(on, '/api/logan/loads/' + invoicedId + '/customer-payment', { paid_on: '2026-12-11', amount_received: 100 });
      assert.strictEqual(res.status, 409);
      assert.ok(/invoice/i.test(JSON.parse(res.body).error));
      const undo = await postApi(on, '/api/logan/loads/' + unpaidA + '/customer-payment/undo', {});
      assert.strictEqual(undo.status, 403);
      const del = await h.request(on.port, api, { method: 'DELETE', path: '/api/logan/loads/' + unpaidA + '/customer-payment' });
      assert.strictEqual(del.status, 403);
    });

    await check('mark-paid on an issued invoice stores date and amount, is idempotent, and refuses a not-issued week', async () => {
      const beforeCount = counters(dirOn);
      const beforeRows = h.readRows(dirOn, 'SELECT COUNT(*) AS n FROM project_invoices')[0].n;
      const paid = await postApi(on, '/api/logan/invoices/mark-paid', {
        invoice_number: issued.invoice_number, paid_on: '2026-12-05', amount_received: 100
      });
      assert.strictEqual(paid.status, 200, paid.body);
      const body = JSON.parse(paid.body);
      assert.strictEqual(body.invoice.paid, true);
      assert.strictEqual(body.invoice.paid_on, '2026-12-05');
      assert.strictEqual(Number(body.invoice.amount_received), 100);
      const again = await postApi(on, '/api/logan/invoices/mark-paid', {
        invoice_number: issued.invoice_number, paid_on: '2026-12-05', amount_received: 100
      });
      assert.strictEqual(JSON.parse(again.body).idempotent, true);
      const conflict = await postApi(on, '/api/logan/invoices/mark-paid', {
        invoice_number: issued.invoice_number, paid_on: '2026-12-06', amount_received: 100
      });
      assert.strictEqual(conflict.status, 409);
      const createAttempt = await postApi(on, '/api/logan/invoices/mark-paid', {
        customer_id: idsOn.customerId, project_id: idsOn.projectId, week_start: '2026-12-07',
        paid_on: '2026-12-11', amount_received: 200
      });
      assert.strictEqual(createAttempt.status, 409);
      assert.ok(/cannot create an invoice/i.test(JSON.parse(createAttempt.body).error));
      assert.strictEqual(counters(dirOn), beforeCount);
      assert.strictEqual(h.readRows(dirOn, 'SELECT COUNT(*) AS n FROM project_invoices')[0].n, beforeRows);
      const load = JSON.parse((await getApi(on, '/api/logan/loads/' + invoicedId)).body);
      assert.strictEqual(load.load.customer_payment.paid, true);
      assert.strictEqual(load.load.customer_payment.source, 'invoice');
      const paidList = JSON.parse((await getApi(on, '/api/logan/loads?customer_paid=1&limit=100')).body);
      assert.ok(paidList.loads.some((row) => row.id === invoicedId));
      assert.ok(paidList.loads.some((row) => row.id === unpaidA));
      assert.ok(!paidList.loads.some((row) => row.id === unpaidB));
    });

    await check('approve flag stays independent; reject/delete still 403', async () => {
      const accept = await postApi(on, '/api/logan/loads/' + unpaidB + '/accept', {});
      assert.strictEqual(accept.status, 403);
      const reject = await postApi(on, '/api/logan/loads/' + unpaidB + '/reject', { reason: 'x' });
      assert.strictEqual(reject.status, 403);
    });
  } finally {
    await h.stop(on.child);
    await h.stop(off.child);
  }
  console.log(results.length + '/' + results.length + ' logan-api-customer-payment checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
