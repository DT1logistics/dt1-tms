// Run: npm test
// Logan API accept and approve-settlement: off unless LOGAN_API_CAN_APPROVE=1, same logic as the admin
// routes, actor 'Logan (API)', and reject / delete / old approve paths still denied.
const assert = require('assert');
const h = require('./helpers/server');

function insertLoad(dataDir, fields) {
  h.writeDb(dataDir, (database) => {
    const columns = Object.keys(fields);
    database.prepare('INSERT INTO loads (' + columns.join(', ') + ') VALUES (' + columns.map(() => '?').join(', ') + ')')
      .run(...columns.map((key) => fields[key]));
  });
  return h.readRows(dataDir, 'SELECT id FROM loads WHERE ticket_number = ?', [fields.ticket_number])[0].id;
}

function row(dataDir, id) {
  return h.readRows(dataDir, 'SELECT * FROM loads WHERE id = ?', [id])[0];
}

function audits(dataDir, id) {
  return h.readRows(dataDir, "SELECT actor_name, action, entity_id FROM audit_log WHERE entity_type = 'load' ORDER BY id")
    .filter((a) => String(a.entity_id) === String(id));
}

(async () => {
  const { check, results } = h.makeChecker();
  const adminPassword = 'Logan-Approve-Admin-1';
  const apiToken = 'logan-approve-test-token-0123456789abcdef0';
  const api = { Authorization: 'Bearer ' + apiToken, 'Content-Type': 'application/json' };
  const post = (srv, p, body) => h.request(srv.port, api, { method: 'POST', path: p, body: JSON.stringify(body || {}) });

  const dirOn = h.tempDataDir('dt1-logan-approve-on-');
  const dirOff = h.tempDataDir('dt1-logan-approve-off-');
  const on = await h.startServer({ DATA_DIR: dirOn, LOGAN_TMS_PASSWORD: adminPassword, LOGAN_API_TOKEN: apiToken, LOGAN_API_CAN_APPROVE: '1', SESSION_SECRET: 'logan-approve-on' });
  const off = await h.startServer({ DATA_DIR: dirOff, LOGAN_TMS_PASSWORD: adminPassword, LOGAN_API_TOKEN: apiToken, LOGAN_API_CAN_APPROVE: '', SESSION_SECRET: 'logan-approve-off' });
  try {
    const adminOn = await h.loginAdmin(on.port, adminPassword);
    const idsOn = await h.seedBasics(on.port, dirOn, adminOn);
    const adminOff = await h.loginAdmin(off.port, adminPassword);
    const idsOff = await h.seedBasics(off.port, dirOff, adminOff);
    const mk = (dataDir, ids, ticket, extra) => insertLoad(dataDir, Object.assign({
      load_date: '2026-12-10', driver_id: ids.driverId, project_id: ids.projectId, weight_quantity: 10, rate: 12,
      ticket_number: ticket, status: 'submitted'
    }, extra || {}));
    const flagged = { review_status: 'flagged_missing_info', review_notes: 'BOL file', missing_info_note: 'BOL file' };

    // ---- flag ON ----
    await check('accept works with the flag on, clears the review flag, and leaves status Submitted', async () => {
      const id = mk(dirOn, idsOn, 'LA-1', flagged);
      const res = await post(on, '/api/logan/loads/' + id + '/accept');
      assert.strictEqual(res.status, 200, res.body);
      const body = JSON.parse(res.body);
      assert.strictEqual(body.accepted, true);
      assert.strictEqual(body.load.review_decision, 'accepted');
      assert.strictEqual(body.load.review_decision_by_name, 'Logan (API)');
      assert.strictEqual(body.load.status_label, 'Approved');
      const r = row(dirOn, id);
      assert.strictEqual(r.status, 'submitted');
      assert.strictEqual(r.review_decision, 'accepted');
      assert.strictEqual(r.review_status, 'cleared');
      assert.strictEqual(r.review_notes, null);
      assert.strictEqual(r.missing_info_note, null);
      assert.strictEqual(r.review_decision_by_name, 'Logan (API)');
    });

    await check('accept writes an audit row with actor Logan (API)', async () => {
      const id = mk(dirOn, idsOn, 'LA-2');
      assert.strictEqual((await post(on, '/api/logan/loads/' + id + '/accept')).status, 200);
      const a = audits(dirOn, id);
      assert.strictEqual(a.length, 1, JSON.stringify(a));
      assert.strictEqual(a[0].actor_name, 'Logan (API)');
      assert.strictEqual(a[0].action, 'Accepted load');
    });

    await check('accept only works from the states the admin flow accepts: 404 / 409 otherwise', async () => {
      const accepted = mk(dirOn, idsOn, 'LA-3');
      await post(on, '/api/logan/loads/' + accepted + '/accept');
      const again = await post(on, '/api/logan/loads/' + accepted + '/accept');
      assert.strictEqual(again.status, 409);
      assert.ok(/already accepted/.test(JSON.parse(again.body).error));
      const draft = mk(dirOn, idsOn, 'LA-4', { status: 'draft' });
      assert.strictEqual((await post(on, '/api/logan/loads/' + draft + '/accept')).status, 409);
      const approved = mk(dirOn, idsOn, 'LA-5', { status: 'approved' });
      assert.strictEqual((await post(on, '/api/logan/loads/' + approved + '/accept')).status, 409);
      const settled = mk(dirOn, idsOn, 'LA-6', { status: 'approved', settlement_status: 'approved' });
      assert.strictEqual((await post(on, '/api/logan/loads/' + settled + '/accept')).status, 409);
      const rejected = mk(dirOn, idsOn, 'LA-7', { review_decision: 'rejected' });
      assert.strictEqual((await post(on, '/api/logan/loads/' + rejected + '/accept')).status, 409);
      assert.strictEqual((await post(on, '/api/logan/loads/999999/accept')).status, 404);
      assert.strictEqual(row(dirOn, draft).review_decision, null);
      assert.strictEqual(row(dirOn, approved).review_decision, null);
    });

    await check('approve-settlement works with the flag on, clears the flag, and uses Logan (API)', async () => {
      const id = mk(dirOn, idsOn, 'LA-8', flagged);
      const res = await post(on, '/api/logan/loads/' + id + '/approve-settlement');
      assert.strictEqual(res.status, 200, res.body);
      const body = JSON.parse(res.body);
      assert.strictEqual(body.approved_for_settlement, true);
      assert.strictEqual(body.load.status, 'approved');
      assert.strictEqual(body.load.status_label, 'Approved for Settlement');
      const r = row(dirOn, id);
      assert.strictEqual(r.status, 'approved');
      assert.strictEqual(r.approved_by_name, 'Logan (API)');
      assert.ok(r.approved_at);
      assert.strictEqual(r.review_status, 'cleared');
      assert.strictEqual(r.review_notes, null);
      assert.strictEqual(r.missing_info_note, null);
      assert.strictEqual(Number(r.rate), 12);
      const a = audits(dirOn, id);
      assert.strictEqual(a.length, 1, JSON.stringify(a));
      assert.strictEqual(a[0].actor_name, 'Logan (API)');
      assert.strictEqual(a[0].action, 'Approved');
    });

    await check('approve-settlement respects the admin preconditions: 404 / 409', async () => {
      const done = mk(dirOn, idsOn, 'LA-9');
      assert.strictEqual((await post(on, '/api/logan/loads/' + done + '/approve-settlement')).status, 200);
      const twice = await post(on, '/api/logan/loads/' + done + '/approve-settlement');
      assert.strictEqual(twice.status, 409);
      assert.ok(/cannot be approved for settlement/.test(JSON.parse(twice.body).error));
      assert.strictEqual(audits(dirOn, done).filter((a) => a.action === 'Approved').length, 1);
      const draft = mk(dirOn, idsOn, 'LA-10', { status: 'draft' });
      assert.strictEqual((await post(on, '/api/logan/loads/' + draft + '/approve-settlement')).status, 409);
      const rejected = mk(dirOn, idsOn, 'LA-11', { status: 'draft', review_decision: 'rejected', rejection_reason: 'no BOL' });
      assert.strictEqual((await post(on, '/api/logan/loads/' + rejected + '/approve-settlement')).status, 409);
      const settled = mk(dirOn, idsOn, 'LA-12', { status: 'approved', settlement_status: 'approved' });
      assert.strictEqual((await post(on, '/api/logan/loads/' + settled + '/approve-settlement')).status, 409);
      assert.strictEqual((await post(on, '/api/logan/loads/999999/approve-settlement')).status, 404);
      assert.strictEqual(row(dirOn, draft).status, 'draft');
      assert.strictEqual(row(dirOn, rejected).status, 'draft');
    });

    await check('an accepted Submitted load can then be approved for settlement', async () => {
      const id = mk(dirOn, idsOn, 'LA-13', flagged);
      assert.strictEqual((await post(on, '/api/logan/loads/' + id + '/accept')).status, 200);
      assert.strictEqual((await post(on, '/api/logan/loads/' + id + '/approve-settlement')).status, 200);
      assert.strictEqual(row(dirOn, id).status, 'approved');
      assert.deepStrictEqual(audits(dirOn, id).map((a) => a.action), ['Accepted load', 'Approved']);
      assert.ok(audits(dirOn, id).every((a) => a.actor_name === 'Logan (API)'));
    });

    await check('admin Approve for Settlement still works and records the admin as the actor', async () => {
      const id = mk(dirOn, idsOn, 'LA-14', flagged);
      const res = await h.request(on.port, { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: h.cookieHeader(adminOn) }, { method: 'POST', path: '/loads/' + id + '/approve' });
      assert.strictEqual(res.status, 302);
      assert.ok(/saved=approved/.test(res.headers.location), res.headers.location);
      const r = row(dirOn, id);
      assert.strictEqual(r.status, 'approved');
      assert.strictEqual(r.review_status, 'cleared');
      assert.notStrictEqual(r.approved_by_name, 'Logan (API)');
      const a = audits(dirOn, id);
      assert.strictEqual(a.length, 1);
      assert.notStrictEqual(a[0].actor_name, 'Logan (API)');
    });

    await check('reject, delete, old /approve, and review-body accept or reject still 403 with the flag on', async () => {
      const id = mk(dirOn, idsOn, 'LA-15', flagged);
      for (const p of ['reject', 'approve', 'delete']) {
        const res = await post(on, '/api/logan/loads/' + id + '/' + p, { reason: 'x' });
        assert.strictEqual(res.status, 403, p);
      }
      const del = await h.request(on.port, api, { method: 'DELETE', path: '/api/logan/loads/' + id });
      assert.strictEqual(del.status, 403);
      const delReview = await h.request(on.port, api, { method: 'DELETE', path: '/api/logan/loads/' + id + '/review' });
      assert.strictEqual(delReview.status, 403);
      for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
        assert.strictEqual((await h.request(on.port, api, { method, path: '/api/logan/loads/' + id + '/accept' })).status, 403, method + ' accept');
        assert.strictEqual((await h.request(on.port, api, { method, path: '/api/logan/loads/' + id + '/approve-settlement' })).status, 403, method + ' approve-settlement');
      }
      for (const body of [{ action: 'approve' }, { action: 'accept' }, { action: 'reject' }, { review_status: 'rejected' },
        { review_status: 'cleared', review_decision: 'accepted' }, { review_status: 'cleared', decision: 'rejected', reason: 'no' }]) {
        const res = await h.request(on.port, api, { method: 'PATCH', path: '/api/logan/loads/' + id + '/review', body: JSON.stringify(body) });
        assert.strictEqual(res.status, 403, JSON.stringify(body));
        assert.strictEqual(JSON.parse(res.body).error, 'Logan cannot accept or reject loads');
      }
      const r = row(dirOn, id);
      assert.strictEqual(r.status, 'submitted');
      assert.strictEqual(r.review_decision, null);
      assert.strictEqual(r.review_status, 'flagged_missing_info');
      assert.strictEqual(h.readRows(dirOn, 'SELECT COUNT(*) AS n FROM loads WHERE id = ?', [id])[0].n, 1);
    });

    await check('a wrong or missing token is still 401 on the new routes', async () => {
      const id = mk(dirOn, idsOn, 'LA-16');
      const bad = await h.request(on.port, { Authorization: 'Bearer wrong-token-wrong-token-wrong-token-1', 'Content-Type': 'application/json' }, { method: 'POST', path: '/api/logan/loads/' + id + '/accept', body: '{}' });
      assert.strictEqual(bad.status, 401);
      const none = await h.request(on.port, { 'Content-Type': 'application/json' }, { method: 'POST', path: '/api/logan/loads/' + id + '/approve-settlement', body: '{}' });
      assert.strictEqual(none.status, 401);
      assert.strictEqual(row(dirOn, id).review_decision, null);
    });

    // ---- flag OFF ----
    await check('accept and approve-settlement 403 with the flag off, and change nothing', async () => {
      const id = mk(dirOff, idsOff, 'LB-1', flagged);
      const before = row(dirOff, id);
      const a = await post(off, '/api/logan/loads/' + id + '/accept');
      assert.strictEqual(a.status, 403, a.body);
      const b = await post(off, '/api/logan/loads/' + id + '/approve-settlement');
      assert.strictEqual(b.status, 403, b.body);
      assert.deepStrictEqual(row(dirOff, id), before);
      assert.strictEqual(audits(dirOff, id).length, 0);
    });

    await check('reject, delete, and old /approve still 403 with the flag off', async () => {
      const id = mk(dirOff, idsOff, 'LB-2');
      for (const p of ['reject', 'approve', 'delete']) {
        assert.strictEqual((await post(off, '/api/logan/loads/' + id + '/' + p)).status, 403, p);
      }
      const res = await h.request(off.port, api, { method: 'PATCH', path: '/api/logan/loads/' + id + '/review', body: JSON.stringify({ action: 'approve' }) });
      assert.strictEqual(res.status, 403);
      assert.strictEqual(JSON.parse(res.body).error, 'Logan cannot accept or reject loads');
    });
  } finally {
    await h.stop(on.child);
    await h.stop(off.child);
  }
  console.log(results.length + '/' + results.length + ' logan-api-approve checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
