// 12/14/2026: approving a load accepts it as-is. Approving clears the stored review flag
// (review_status) and its reasons, approved loads cannot be flagged again, and the
// one-time cleanup script clears flags already sitting on approved loads.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const h = require('./helpers/server');

function insertLoad(dataDir, fields) {
  h.writeDb(dataDir, (database) => {
    const columns = Object.keys(fields);
    database.prepare('INSERT INTO loads (' + columns.join(', ') + ') VALUES (' + columns.map(() => '?').join(', ') + ')')
      .run(...columns.map((key) => fields[key]));
  });
  return h.readRows(dataDir, 'SELECT id FROM loads WHERE ticket_number = ?', [fields.ticket_number])[0].id;
}

function review(dataDir, id) {
  return h.readRows(dataDir, 'SELECT status, review_status, review_notes, missing_info_note, ticket_number, rate FROM loads WHERE id = ?', [id])[0];
}

(async () => {
  const { check, results } = h.makeChecker();
  const adminPassword = 'Clear-Flag-Admin-1';
  const apiToken = 'clear-flag-test-token-0123456789abcdef0123';
  const dataDir = h.tempDataDir('dt1-clear-flag-');
  const srv = await h.startServer({
    DATA_DIR: dataDir,
    LOGAN_TMS_PASSWORD: adminPassword,
    LOGAN_API_TOKEN: apiToken,
    SESSION_SECRET: 'clear-review-flag-test'
  });
  try {
    const admin = await h.loginAdmin(srv.port, adminPassword);
    const ids = await h.seedBasics(srv.port, dataDir, admin);
    const adminCookie = { Cookie: h.cookieHeader(admin) };
    const formHeaders = Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded' }, adminCookie);
    const api = { Authorization: 'Bearer ' + apiToken, 'Content-Type': 'application/json' };
    const base = { load_date: '2026-12-10', driver_id: ids.driverId, project_id: ids.projectId, weight_quantity: 10, rate: 12 };

    const flaggedSubmitted = insertLoad(dataDir, Object.assign({}, base, {
      ticket_number: 'CF-1', status: 'submitted', review_status: 'flagged_missing_info',
      review_notes: 'Ticket #\nBOL file', missing_info_note: 'Ticket #\nBOL file'
    }));
    const needsReviewSubmitted = insertLoad(dataDir, Object.assign({}, base, {
      ticket_number: 'CF-2', status: 'submitted', review_status: 'needs_review'
    }));
    const stillSubmitted = insertLoad(dataDir, Object.assign({}, base, {
      ticket_number: 'CF-3', status: 'submitted', review_status: 'flagged_missing_info',
      review_notes: 'Truck', missing_info_note: 'Truck'
    }));

    await check('Approve for Settlement clears the flag and its reasons', async () => {
      const res = await h.request(srv.port, formHeaders, { method: 'POST', path: '/loads/' + flaggedSubmitted + '/approve' });
      assert.strictEqual(res.status, 302);
      const row = review(dataDir, flaggedSubmitted);
      assert.strictEqual(row.status, 'approved');
      assert.strictEqual(row.review_status, 'cleared');
      assert.strictEqual(row.review_notes, null);
      assert.strictEqual(row.missing_info_note, null);
      assert.strictEqual(row.ticket_number, 'CF-1');
      assert.strictEqual(Number(row.rate), 12);
    });

    await check('Approving a needs_review load clears Needs review', async () => {
      await h.request(srv.port, formHeaders, { method: 'POST', path: '/loads/' + needsReviewSubmitted + '/approve' });
      const row = review(dataDir, needsReviewSubmitted);
      assert.strictEqual(row.status, 'approved');
      assert.strictEqual(row.review_status, 'cleared');
    });

    await check('A Submitted load keeps its flag', async () => {
      const row = review(dataDir, stillSubmitted);
      assert.strictEqual(row.status, 'submitted');
      assert.strictEqual(row.review_status, 'flagged_missing_info');
      assert.strictEqual(row.missing_info_note, 'Truck');
    });

    await check('Admin Submit & Approve on a new load creates it approved and cleared', async () => {
      const res = await h.request(srv.port, formHeaders, {
        method: 'POST', path: '/loads',
        body: h.form({ action: 'approve', driver_id: ids.driverId, project_id: ids.projectId, ticket_number: 'CF-4',
          load_date: '2026-12-10', origin: 'A', destination: 'B', weight_quantity: '10', rate: '12' })
      });
      assert.strictEqual(res.status, 302);
      const row = h.readRows(dataDir, "SELECT id, status, review_status FROM loads WHERE ticket_number = 'CF-4'")[0];
      assert.ok(row, 'load created: ' + res.headers.location);
      assert.strictEqual(row.status, 'approved');
      assert.strictEqual(row.review_status, 'cleared');
    });

    await check('Admin edit with Submit & Approve clears the flag', async () => {
      const id = insertLoad(dataDir, Object.assign({}, base, {
        ticket_number: 'CF-5', status: 'submitted', review_status: 'flagged_missing_info', missing_info_note: 'Truck', review_notes: 'Truck'
      }));
      const res = await h.request(srv.port, formHeaders, {
        method: 'POST', path: '/loads/' + id,
        body: h.form({ action: 'approve', driver_id: ids.driverId, project_id: ids.projectId, ticket_number: 'CF-5',
          load_date: '2026-12-10', weight_quantity: '10', rate: '12' })
      });
      assert.strictEqual(res.status, 302);
      const row = review(dataDir, id);
      assert.strictEqual(row.status, 'approved', JSON.stringify(row) + ' ' + res.headers.location);
      assert.strictEqual(row.review_status, 'cleared');
      assert.strictEqual(row.missing_info_note, null);
    });

    await check('Logan API cannot re-flag an approved load', async () => {
      for (const status of ['flagged_missing_info', 'needs_review']) {
        const res = await h.request(srv.port, api, {
          method: 'POST', path: '/api/logan/loads/' + flaggedSubmitted + '/review',
          body: JSON.stringify({ review_status: status, review_notes: ['BOL file'] })
        });
        assert.strictEqual(res.status, 409, status);
      }
      const row = review(dataDir, flaggedSubmitted);
      assert.strictEqual(row.review_status, 'cleared');
      assert.strictEqual(row.missing_info_note, null);
    });

    await check('Admin cannot re-flag an approved load from the load page', async () => {
      await h.request(srv.port, formHeaders, { method: 'POST', path: '/loads/' + flaggedSubmitted + '/missing-info', body: h.form({ missing_info_note: 'Truck' }) });
      assert.strictEqual(review(dataDir, flaggedSubmitted).review_status, 'cleared');
    });

    await check('Logan API can still flag a Submitted load', async () => {
      const res = await h.request(srv.port, api, {
        method: 'POST', path: '/api/logan/loads/' + stillSubmitted + '/review',
        body: JSON.stringify({ review_status: 'flagged_missing_info', review_notes: ['Truck'] })
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(review(dataDir, stillSubmitted).review_status, 'flagged_missing_info');
    });

    const oldApprovedFlagged = insertLoad(dataDir, Object.assign({}, base, {
      ticket_number: 'CF-OLD1', status: 'approved', review_status: 'flagged_missing_info', review_notes: 'BOL file', missing_info_note: 'BOL file'
    }));
    const oldApprovedNeeds = insertLoad(dataDir, Object.assign({}, base, {
      ticket_number: 'CF-OLD2', status: 'approved', review_status: 'needs_review'
    }));
    const draftFlagged = insertLoad(dataDir, Object.assign({}, base, {
      ticket_number: 'CF-DRAFT', status: 'draft', review_status: 'flagged_missing_info', missing_info_note: 'Rate'
    }));

    await check('Approved loads do not show the flag or missing-info alerts before cleanup', async () => {
      const page = await h.request(srv.port, adminCookie, { path: '/loads/' + oldApprovedFlagged });
      assert.strictEqual(page.status, 200);
      assert.ok(!page.body.includes('Flagged — missing info'), 'approved load page hides the flag');
      const dash = await h.request(srv.port, adminCookie, { path: '/' });
      assert.ok(!dash.body.includes('Missing info flag: BOL file'), 'dashboard hides approved flag');
      const list = await h.request(srv.port, { Authorization: 'Bearer ' + apiToken }, { path: '/api/logan/loads?flagged=1' });
      const parsed = JSON.parse(list.body);
      const loads = parsed.loads || parsed;
      assert.ok(!loads.some((l) => l.id === oldApprovedFlagged), 'Logan flagged list skips approved');
      assert.ok(loads.some((l) => l.id === stillSubmitted), 'Logan flagged list keeps submitted');
    });

    await check('One-time cleanup script clears flags on approved loads only', async () => {
      const sql = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'clear-flags-on-approved.sql'), 'utf8');
      const Database = require('better-sqlite3');
      const database = new Database(path.join(dataDir, 'dt1.db'));
      const outputs = [];
      try {
        const statements = sql.split(';').map((s) => s.replace(/--.*$/gm, '').trim()).filter(Boolean);
        for (const st of statements) {
          if (/^select count/i.test(st)) outputs.push(database.prepare(st).get());
          else database.prepare(st).run();
        }
      } finally { database.close(); }
      assert.strictEqual(outputs[0].approved_flagged_before, 2);
      assert.strictEqual(outputs[outputs.length - 1].approved_flagged_after, 0);
      for (const id of [oldApprovedFlagged, oldApprovedNeeds]) {
        const row = review(dataDir, id);
        assert.strictEqual(row.review_status, 'cleared');
        assert.strictEqual(row.review_notes, null);
        assert.strictEqual(row.missing_info_note, null);
      }
      assert.strictEqual(review(dataDir, stillSubmitted).review_status, 'flagged_missing_info');
      assert.strictEqual(review(dataDir, draftFlagged).review_status, 'flagged_missing_info');
      assert.strictEqual(review(dataDir, draftFlagged).missing_info_note, 'Rate');
    });
  } finally {
    await h.stop(srv.child);
  }
  console.log(results.length + '/' + results.length + ' clear-review-flag checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
