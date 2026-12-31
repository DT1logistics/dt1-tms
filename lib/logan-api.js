// Token-protected API Logan uses to read loads, flag missing info, create loads, and post the weekly fuel rate.
// Same gate as GET /admin/backup: 404 when LOGAN_API_TOKEN is unset or shorter than 32
// characters, 401 on a missing or wrong Bearer token, compared in constant time.
// This router cannot reject, delete, or change users, passwords, or equipment, and it can never
// reject a load or send one back (forbiddenReviewChange still blocks that on /review and POST /loads).
// Accepting and approving are off by default. Only when LOGAN_API_CAN_APPROVE=1 (exactly "1", read
// on every request) it can also:
//   POST /api/logan/loads/:id/accept            same as the admin "Accept load" (review decision
//                                               'accepted', clears the review flag); Submitted loads only
//   POST /api/logan/loads/:id/approve-settlement same as the admin "Approve for Settlement" route
// Both record the actor 'Logan (API)'. With the variable unset they answer 403. The older paths
// /loads/:id/approve, /reject, /delete and every other method on /accept stay 403 regardless.
// Customer-payment writes are also off by default. Only when LOGAN_API_CAN_MARK_PAID=1 it can:
//   POST /api/logan/loads/:id/customer-payment  record a per-load payment (not on an issued invoice)
//   POST /api/logan/invoices/mark-paid          mark an already issued invoice paid
// Those writes never create an invoice or assign a number. Undo stays admin-UI only.
const express = require('express');
const review = require('./load-review');
const equipment = require('./equipment');
const { loadStatusLabel, acceptBlockReason } = require('./load-status');
const loadDate = require('./load-date');
const loadNumber = require('./load-number');
const fuelCalc = require('./fuel-surcharge');

const ACTOR = 'Logan (API)';

// Accept and Approve for Settlement over the API are off unless this is exactly "1".
function canApprove() {
  return process.env.LOGAN_API_CAN_APPROVE === '1';
}

// Customer-payment writes over the API are off unless this is exactly "1".
function canMarkPaid() {
  return process.env.LOGAN_API_CAN_MARK_PAID === '1';
}

// EIA diesel is quoted in dollars per gallon (e.g. $6.309). Keep the range
// generous enough for spikes, tight enough to catch a missing decimal.
const MIN_DIESEL_RATE = 0.001;
const MAX_DIESEL_RATE = 20;

function isIsoDate(value) {
  const s = String(value == null ? '' : value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const year = Number(s.slice(0, 4));
  const month = Number(s.slice(5, 7));
  const day = Number(s.slice(8, 10));
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null;
  return s;
}

function parseDieselRate(body) {
  const b = body || {};
  const keys = ['central_atlantic_rate', 'diesel_price', 'diesel_rate', 'rate'];
  let raw;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) continue;
    const value = b[key];
    if (value == null || String(value).trim() === '') continue;
    raw = value;
    break;
  }
  if (raw == null) return null;
  const rate = typeof raw === 'number' ? raw : parseFloat(String(raw).trim());
  return Number.isFinite(rate) ? rate : null;
}

function fuelRateJson(row) {
  if (!row) return null;
  const diesel = Number(row.central_atlantic_rate);
  return {
    id: row.id,
    effective_date: String(row.effective_date || '').slice(0, 10),
    central_atlantic_rate: diesel,
    base_rate: row.base_rate != null ? Number(row.base_rate) : fuelCalc.BASE_DIESEL,
    surcharge_percent: fuelCalc.fscPercent(diesel),
    updated_by: row.updated_by || null,
    updated_at: row.updated_at || null
  };
}

function latestFuelRate(db, effectiveDate) {
  if (effectiveDate) {
    return db.prepare(`
      SELECT * FROM fuel_rates
      WHERE effective_date = ?
        AND central_atlantic_rate IS NOT NULL
        AND surcharge_percent IS NOT NULL
      ORDER BY id DESC
      LIMIT 1
    `).get(effectiveDate) || null;
  }
  return db.prepare(`
    SELECT * FROM fuel_rates
    WHERE central_atlantic_rate IS NOT NULL AND surcharge_percent IS NOT NULL
    ORDER BY effective_date DESC, id DESC
    LIMIT 1
  `).get() || null;
}


function bearerToken(req) {
  const auth = req.get('authorization') || '';
  const match = /^Bearer\s+(\S+)\s*$/i.exec(auth);
  return match ? match[1] : '';
}

function createRateLimiter(limit, windowMs) {
  const buckets = new Map();
  return function allow(key) {
    const now = Date.now();
    const recent = (buckets.get(key) || []).filter((stamp) => now - stamp < windowMs);
    if (recent.length >= limit) {
      buckets.set(key, recent);
      return false;
    }
    recent.push(now);
    buckets.set(key, recent);
    if (buckets.size > 5000) {
      buckets.forEach((stamps, id) => {
        if (!stamps.some((stamp) => now - stamp < windowMs)) buckets.delete(id);
      });
    }
    return true;
  };
}

function clientIp(req) {
  return (req.ip || (req.socket && req.socket.remoteAddress) || 'unknown').replace(/^::ffff:/, '');
}

// A blank truck_id means no unit. A value must resolve to an active truck or hotshot.
function explicitTruckChoice(body) {
  if (!body || !Object.prototype.hasOwnProperty.call(body, 'truck_id')) return false;
  return String(body.truck_id == null ? '' : body.truck_id).trim() !== '';
}

function loadJson(row, baseUrl, payment) {
  if (!row) return null;
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const body = {
    id: row.id,
    load_number: loadNumber.publicLoadNumber(row),
    ticket_number: row.ticket_number || null,
    load_date: row.load_date || null,
    status: row.status || 'draft',
    status_label: loadStatusLabel(row.status, row.settlement_status, row),
    entry_mode: row.entry_mode || null,
    created_via: row.created_via || null,
    created_by_role: row.created_by_role || null,
    driver_id: row.driver_id || null,
    driver_name: row.driver_name || null,
    truck_id: row.truck_id || null,
    truck_number: row.truck_number || null,
    project_id: row.project_id || null,
    project: row.project_display || null,
    customer: row.customer_name || null,
    origin: row.origin || null,
    destination: row.destination || row.description || null,
    detention: Number(row.detention) === 1,
    detention_amount: Number(row.detention) === 1 && row.detention_amount != null ? row.detention_amount : null,
    notes: row.notes || null,
    weight_quantity: row.weight_quantity == null ? null : row.weight_quantity,
    rate: row.rate == null ? null : row.rate,
    review_status: row.review_status || 'none',
    review_notes: row.review_notes || null,
    review_set_by_name: row.review_set_by_name || null,
    review_set_at: row.review_set_at || null,
    review_decision: row.review_decision || null,
    review_decision_reason: row.review_decision_reason || null,
    review_decision_by_name: row.review_decision_by_name || null,
    review_decision_at: row.review_decision_at || null,
    created_at: row.created_at || null,
    link: `${base}/loads/${row.id}`
  };
  if (payment) body.customer_payment = payment;
  return body;
}

function paymentFor(deps, row) {
  if (!row || !deps.customerPayment) return null;
  return deps.customerPayment.publicStatus(deps.customerPayment.statusForLoad(deps.getDb(), row));
}

function jsonLoad(deps, row) {
  return loadJson(row, deps.publicBaseUrl(), paymentFor(deps, row));
}

function mountLoganApi(app, deps) {
  const limit = Math.min(600, Math.max(10, Number(process.env.LOGAN_API_RATE_LIMIT) || 60));
  const windowMs = Math.min(600000, Math.max(1000, Number(process.env.LOGAN_API_RATE_WINDOW_MS) || 60000));
  const allow = createRateLimiter(limit, windowMs);
  const router = express.Router();

  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const expected = process.env.LOGAN_API_TOKEN;
    if (!deps.tokenConfigured(expected)) return res.status(404).json({ error: 'Not found' });
    if (!allow(clientIp(req))) return res.status(429).json({ error: 'Too many requests' });
    if (!deps.tokenMatches(bearerToken(req), expected)) return res.status(401).json({ error: 'Unauthorized' });
    next();
  });

  function deny(req, res) {
    res.status(403).json({ error: 'Forbidden' });
  }

  // Off by default. When LOGAN_API_CAN_APPROVE is not "1" the two opt-in routes answer 403 like any
  // other denied route. These two are registered before the deny rules below; only POST on
  // /accept and /approve-settlement is handled here, and every other method falls to the deny.
  function requireApproveFlag(req, res, next) {
    if (canApprove()) return next();
    res.status(403).json({ error: 'Forbidden', detail: 'Accepting and approving loads through the API is not enabled (LOGAN_API_CAN_APPROVE)' });
  }

  router.post('/loads/:id/accept', requireApproveFlag, (req, res) => {
    const id = parseInt(req.params.id, 10);
    const existing = Number.isInteger(id) ? deps.getDb().prepare('SELECT * FROM loads WHERE id = ?').get(id) : null;
    if (!existing) return res.status(404).json({ error: 'Not found' });
    const blocked = acceptBlockReason(existing);
    if (blocked) return res.status(409).json({ error: blocked });
    const result = deps.decideLoadReview(existing.id, { decision: 'accepted', actorId: null, actorName: ACTOR });
    if (result.error) return res.status(result.code || 400).json({ error: result.error });
    res.json({ accepted: true, load: jsonLoad(deps, deps.findLoadByKey(String(existing.id))) });
  });

  router.post('/loads/:id/approve-settlement', requireApproveFlag, (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(404).json({ error: 'Not found' });
    const result = deps.approveLoadForSettlement(id, { id: null, name: ACTOR });
    if (result.error) return res.status(result.code || 400).json({ error: result.error });
    res.json({ approved_for_settlement: true, load: jsonLoad(deps, deps.findLoadByKey(String(id))) });
  });

  function requireMarkPaidFlag(req, res, next) {
    if (canMarkPaid()) return next();
    res.status(403).json({ error: 'Forbidden', detail: 'Recording customer payments through the API is not enabled (LOGAN_API_CAN_MARK_PAID)' });
  }

  function paymentError(res, err) {
    const status = err && err.status ? err.status : 400;
    res.status(status).json({ error: err && err.message ? err.message : 'Could not record customer payment', code: err && err.code ? err.code : 'customer-payment' });
  }

  router.post('/loads/:id/customer-payment', requireMarkPaidFlag, (req, res) => {
    const id = parseInt(req.params.id, 10);
    const existing = Number.isInteger(id) ? deps.findLoadByKey(String(id)) : null;
    if (!existing) return res.status(404).json({ error: 'Not found' });
    const body = req.body || {};
    try {
      const result = deps.customerPayment.recordLoadPayment(deps.getDb(), {
        load: existing,
        paidOn: body.paid_on || body.date_paid,
        amount: body.amount_received,
        actorId: null,
        actorName: ACTOR,
        allowCorrect: false
      });
      if (!result.idempotent) {
        const apiReq = { session: { user: { id: null, name: ACTOR, role: 'admin' } } };
        deps.logAudit(apiReq, 'Recorded customer payment', 'load', existing.id,
          `Customer payment recorded: $${Number(result.row.amount_received).toFixed(2)} on ${result.row.paid_on}`);
      }
      res.status(result.created ? 201 : 200).json({
        recorded: !!result.created,
        idempotent: !!result.idempotent,
        load: jsonLoad(deps, deps.findLoadByKey(String(existing.id)))
      });
    } catch (err) {
      paymentError(res, err);
    }
  });

  router.post('/invoices/mark-paid', requireMarkPaidFlag, (req, res) => {
    const body = req.body || {};
    try {
      const result = deps.customerPayment.markIssuedInvoicePaid(deps.getDb(), {
        invoiceNumber: body.invoice_number,
        splitId: body.split_id,
        customerId: body.customer_id,
        projectId: body.project_id,
        weekStart: body.week_start,
        paidOn: body.paid_on || body.date_paid,
        amount: body.amount_received,
        actorId: null,
        actorName: ACTOR
      });
      if (!result.idempotent) {
        const apiReq = { session: { user: { id: null, name: ACTOR, role: 'admin' } } };
        const invoice = result.invoice || {};
        deps.logAudit(apiReq, 'Invoice status', invoice.kind === 'split' ? 'split_invoice' : 'project_invoice',
          invoice.kind === 'split' ? invoice.splitId : invoice.projectId,
          `${invoice.invoiceNumber || 'invoice'} · week of ${invoice.weekStart || ''}: ${result.detail}`);
      }
      const invoice = result.invoice || {};
      res.json({
        marked_paid: !result.idempotent,
        idempotent: !!result.idempotent,
        invoice: {
          kind: invoice.kind || null,
          invoice_number: invoice.invoiceNumber || null,
          split_id: invoice.splitId || null,
          customer_id: invoice.customerId || null,
          project_id: invoice.projectId || null,
          week_start: invoice.weekStart || null,
          paid: !!invoice.paidAt,
          paid_on: deps.customerPayment.dateOnly(invoice.paidAt),
          amount_received: invoice.amountReceived != null ? Number(invoice.amountReceived) : null
        }
      });
    } catch (err) {
      paymentError(res, err);
    }
  });

  router.all('/loads/:id/approve-settlement', deny);
  router.all('/loads/:id/customer-payment', deny);
  router.all('/loads/:id/customer-payment/undo', deny);
  router.all('/invoices/mark-paid', deny);
  router.all('/invoices/mark-paid/undo', deny);
  router.all('/loads/:id/reject', deny);
  router.all('/loads/:id/accept', deny);
  router.all('/loads/:id/approve', deny);
  router.all('/loads/:id/delete', deny);
  router.delete('/loads/:id', deny);
  router.delete('/loads/:id/review', deny);
  router.all('/users', deny);
  router.all('/users/:id', deny);
  router.all('/password', deny);
  router.all('/password/:id', deny);
  router.all('/equipment', deny);
  router.all('/equipment/:id', deny);
  router.post('/drivers', deny);
  router.put('/drivers', deny);
  router.patch('/drivers', deny);
  router.patch('/drivers/:id', deny);
  router.delete('/drivers/:id', deny);

  router.get('/drivers', (req, res) => {
    const drivers = deps.getDb().prepare(`
      SELECT id, name, email, status
      FROM users
      WHERE role = 'driver'
      ORDER BY name
    `).all();
    res.json({
      drivers: drivers.map((driver) => ({
        id: driver.id,
        name: driver.name || '',
        email: driver.email || '',
        status: driver.status || 'active'
      }))
    });
  });

  router.get('/loads', (req, res) => {
    const db = deps.getDb();
    const params = [];
    let sql = deps.loadQuery();
    const flagged = req.query.flagged === '1' || req.query.review === 'flagged' || req.query.review_status === 'flagged_missing_info';
    if (flagged) {
      // Accepted as-is (isAcceptedAsIs): Approved for Settlement, or Accept. Not listed as flagged.
      sql += " WHERE l.review_status = 'flagged_missing_info' AND IFNULL(l.status, '') != 'approved' AND IFNULL(l.review_decision, '') != 'accepted'";
    } else if (req.query.review_status && review.REVIEW_STATUSES.includes(String(req.query.review_status))) {
      sql += ' WHERE l.review_status = ?';
      params.push(String(req.query.review_status));
    }
    const parsedLimit = parseInt(req.query.limit, 10);
    const rowLimit = Math.min(100, Math.max(1, Number.isInteger(parsedLimit) ? parsedLimit : 50));
    const parsedOffset = parseInt(req.query.offset, 10);
    const rowOffset = Number.isInteger(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;
    const paidFilter = req.query.customer_paid === '1' || req.query.paid === '1'
      ? '1'
      : (req.query.customer_paid === '0' || req.query.unpaid === '1' || req.query.customer_paid === 'unpaid' ? '0' : '');
    sql += ' ORDER BY l.created_at DESC, l.id DESC';
    let rows = db.prepare(sql).all(...params);
    if (paidFilter) {
      rows = rows.filter((row) => {
        const status = deps.customerPayment.statusForLoad(db, row);
        return paidFilter === '1' ? status.paid : !status.paid;
      });
    }
    const page = rows.slice(rowOffset, rowOffset + rowLimit);
    const loads = page.map((row) => jsonLoad(deps, row));
    res.json({ loads, limit: rowLimit, offset: rowOffset, has_more: rowOffset + page.length < rows.length });
  });

  router.get('/loads/:key', (req, res) => {
    const row = deps.findLoadByKey(req.params.key);
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json({ load: jsonLoad(deps, row) });
  });

  function updateReview(req, res) {
    const body = req.body || {};
    if (review.forbiddenReviewChange(body)) {
      return res.status(403).json({ error: 'Logan cannot accept or reject loads' });
    }
    const status = String(body.review_status || '').trim();
    if (!review.REVIEW_STATUSES.includes(status)) {
      return res.status(400).json({ error: 'review_status must be none, needs_review, flagged_missing_info, or cleared' });
    }
    const id = parseInt(req.params.id, 10);
    const existing = Number.isInteger(id) ? deps.getDb().prepare('SELECT * FROM loads WHERE id = ?').get(id) : null;
    if (!existing) return res.status(404).json({ error: 'Not found' });
    let notes;
    if (Object.prototype.hasOwnProperty.call(body, 'review_notes')) notes = review.normalizeNotes(body.review_notes);
    else if (Object.prototype.hasOwnProperty.call(body, 'missing_items')) notes = review.normalizeNotes(body.missing_items);
    else notes = existing.review_notes || null;
    const result = deps.applyLoadReview(existing.id, {
      status,
      notes,
      actorId: null,
      actorName: ACTOR
    });
    if (result.error) return res.status(result.code || 400).json({ error: result.error });
    res.json({ load: jsonLoad(deps, deps.findLoadByKey(String(existing.id))) });
  }

  router.post('/loads/:id/review', updateReview);
  router.patch('/loads/:id/review', updateReview);

  router.post('/loads', (req, res) => {
    const body = req.body || {};
    if (review.forbiddenReviewChange(body)) {
      return res.status(403).json({ error: 'Logan cannot accept or reject loads' });
    }
    const action = body.action === 'draft' ? 'draft' : (body.action && body.action !== 'submit' ? null : 'submit');
    if (!action) return res.status(400).json({ error: 'action must be draft or submit' });
    const apiBody = { ...body, action };
    delete apiBody.shipper_detention;
    delete apiBody.shipper_detention_amount;
    const apiReq = {
      body: apiBody,
      session: { user: { id: null, name: ACTOR, role: 'admin' } }
    };
    const project = deps.findActiveProject(body.project_id);
    const values = deps.buildLoadValues(apiReq, project, null);
    if (!loadDate.isValidLoadDate(values.load_date)) {
      return res.status(400).json({ error: 'Load Date is required (load_date as YYYY-MM-DD)' });
    }
    if (values.detentionError) return res.status(400).json({ error: values.detentionError });
    if (explicitTruckChoice(body)) {
      const allowed = equipment.resolveAssignedTruckId(deps.getDb(), body.truck_id, null);
      if (!allowed || !values.truck_id) {
        return res.status(400).json({
          error: 'Choose an active truck or hotshot. Inactive, sold, and total-loss units cannot be assigned to a new load.'
        });
      }
    }
    if (!values.driver_id) return res.status(400).json({ error: 'Select a contractor' });
    const driver = deps.getDb().prepare("SELECT id, name FROM users WHERE id = ? AND role = 'driver'").get(values.driver_id);
    if (!driver) return res.status(400).json({ error: 'Select a contractor' });
    if (!project && action !== 'draft') return res.status(400).json({ error: 'Select an active project' });
    const entry = deps.resolveLoadEntry(apiReq, null);
    const id = deps.insertNewLoad(values, entry, { id: null, name: ACTOR, via: 'api' });
    deps.logAudit(apiReq, entry.auditAction, 'load', id, entry.auditDetail);
    if (typeof deps.recordDetentionAudit === 'function') deps.recordDetentionAudit(apiReq, id, null, values);
    const row = deps.findLoadByKey(String(id));
    res.status(201).json({ load: jsonLoad(deps, row) });
  });


  router.get('/fuel-rate', (req, res) => {
    const row = latestFuelRate(deps.getDb());
    res.json({ fuel_rate: fuelRateJson(row) });
  });

  router.post('/fuel-rate', (req, res) => {
    const body = req.body || {};
    const effectiveDate = isIsoDate(body.effective_date);
    if (!effectiveDate) {
      return res.status(400).json({ error: 'effective_date is required as YYYY-MM-DD' });
    }
    const rate = parseDieselRate(body);
    if (rate == null || rate < MIN_DIESEL_RATE || rate > MAX_DIESEL_RATE) {
      return res.status(400).json({
        error: `central_atlantic_rate must be a positive diesel price between ${MIN_DIESEL_RATE} and ${MAX_DIESEL_RATE}`
      });
    }
    const percent = fuelCalc.fscPercent(rate);
    const db = deps.getDb();
    const existing = latestFuelRate(db, effectiveDate);
    let id;
    let created = false;
    if (existing) {
      db.prepare(`
        UPDATE fuel_rates
        SET central_atlantic_rate = ?, base_rate = 4.00, surcharge_percent = ?,
            updated_by = ?, updated_by_id = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(rate, percent, ACTOR, null, existing.id);
      id = existing.id;
    } else {
      const result = db.prepare(`
        INSERT INTO fuel_rates (
          effective_date, central_atlantic_rate, base_rate, surcharge_percent, updated_by, updated_by_id, updated_at
        ) VALUES (?, ?, 4.00, ?, ?, ?, CURRENT_TIMESTAMP)
      `).run(effectiveDate, rate, percent, ACTOR, null);
      id = result.lastInsertRowid;
      created = true;
    }
    const apiReq = { session: { user: { id: null, name: ACTOR, role: 'admin' } } };
    deps.logAudit(apiReq, 'Updated fuel rate', 'fuel_rate', id, `$${Number(rate).toFixed(3)} effective ${effectiveDate}`);
    const row = db.prepare('SELECT * FROM fuel_rates WHERE id = ?').get(id);
    res.status(created ? 201 : 200).json({
      created,
      updated: !created,
      fuel_rate: fuelRateJson(row)
    });
  });

  app.use('/api/logan', router);
}

module.exports = { mountLoganApi, loadJson, bearerToken, createRateLimiter, isIsoDate, parseDieselRate, fuelRateJson, MIN_DIESEL_RATE, MAX_DIESEL_RATE, canMarkPaid };
