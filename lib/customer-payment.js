// Customer payment tracking (approved plan 12/30/2026).
// Paid used to live only on invoices (project_invoices.paid_at, split_invoices.paid_at).
// Uber Freight pays on its own platform and often has no DT1 invoice, so a load can now
// carry its own customer payment in load_customer_payments. That row is separate from
// driver settlement: recording, correcting, or undoing it never changes load status,
// driver pay, or settlements, and never creates an invoice or consumes an invoice number.
//
// A load that sits on an issued TMS invoice (project-week, split, external, or a leftover
// customer-week mark) is paid only by marking that invoice paid, so the same money is
// never counted twice. If a load already has a per-load payment, issuing an invoice that
// would include it is refused until an admin undoes the per-load payment.
'use strict';

const customerInvoice = require('./customer-invoice');
const invoiceSplit = require('./invoice-split');
const loadDate = require('./load-date');
const { isRejectedDraft } = require('./load-status');

function fail(code, message, status) {
  const err = new Error(message);
  err.code = code;
  err.status = status || 400;
  return err;
}

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function parseAmount(value) {
  if (value == null) return null;
  const text = String(value).replace(/[$,\s]/g, '');
  if (text === '') return null;
  const parsed = parseFloat(text);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return roundMoney(parsed);
}

function parsePaidOn(value) {
  const text = String(value == null ? '' : value).trim();
  return loadDate.isValidLoadDate(text) ? text : null;
}

function dateOnly(value) {
  const text = String(value == null ? '' : value).trim();
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(text);
  return match ? match[1] : null;
}

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS load_customer_payments (
      load_id INTEGER PRIMARY KEY,
      paid_on DATE NOT NULL,
      amount_received REAL NOT NULL,
      recorded_by INTEGER,
      recorded_by_name TEXT,
      recorded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_by INTEGER,
      updated_by_name TEXT,
      updated_at DATETIME
    );
  `);
}

function getLoadPayment(db, loadId) {
  try {
    return db.prepare('SELECT * FROM load_customer_payments WHERE load_id = ?').get(loadId) || null;
  } catch (err) {
    return null;
  }
}

function paymentMap(db) {
  const map = new Map();
  try {
    db.prepare('SELECT * FROM load_customer_payments').all().forEach((row) => map.set(row.load_id, row));
  } catch (err) {
    // Table is created on boot; a bare test database may not have it yet.
  }
  return map;
}

function isRejectedLoad(load) {
  if (!load) return false;
  if (String(load.review_decision || '') === 'rejected') return true;
  return isRejectedDraft(load);
}

// Draft loads that were never submitted or accepted are not payable: the customer has
// not been billed for unfinished work. Submitted, accepted, Approved for Settlement,
// and Settled loads can be marked customer-paid, including when settlement has locked edits.
function paymentBlockReason(load) {
  if (!load) return 'Load not found';
  if (isRejectedLoad(load)) return 'Rejected loads cannot be marked customer-paid';
  if (load.status === 'draft' && String(load.review_decision || '') !== 'accepted') {
    return 'Draft loads cannot be marked customer-paid until they are submitted or accepted';
  }
  return null;
}

function tableExists(db, name) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  } catch (err) {
    return false;
  }
}

function trackerAmount(db, customerId, projectId, weekStart) {
  if (!tableExists(db, 'invoice_tracker')) return null;
  try {
    const row = db.prepare(`
      SELECT amount_received FROM invoice_tracker
      WHERE customer_id = ? AND project_id = ? AND week_start = ?
    `).get(customerId, projectId, weekStart);
    return row && row.amount_received != null ? Number(row.amount_received) : null;
  } catch (err) {
    return null;
  }
}

function issuedInvoiceForLoad(db, load) {
  if (!load || load.status !== 'approved') return null;
  if (tableExists(db, 'split_invoice_loads') && tableExists(db, 'split_invoices')) {
    const split = db.prepare(`
      SELECT s.*
      FROM split_invoice_loads sl
      JOIN split_invoices s ON s.id = sl.split_id
      WHERE sl.load_id = ? AND sl.released_at IS NULL AND s.voided_at IS NULL
    `).get(load.id);
    if (split && split.invoiced_at) {
      return {
        kind: 'split',
        splitId: split.id,
        invoiceNumber: split.invoice_number || null,
        invoicedAt: split.invoiced_at,
        paidAt: split.paid_at || null,
        paidByName: split.paid_by_name || null,
        amountReceived: split.amount_received != null ? Number(split.amount_received) : null,
        customerId: split.customer_id,
        projectId: split.project_id,
        weekStart: split.week_start,
        source: split.source || 'tms'
      };
    }
    if (split) return null;
  }

  const week = customerInvoice.workWeek(load.load_date);
  const customerId = Number(load.project_customer_id || load.customer_id) || 0;
  const projectId = Number(load.project_id) || 0;
  if (!week || !week.start) return null;

  let projectMark = null;
  if (tableExists(db, 'project_invoices')) {
    projectMark = db.prepare(`
      SELECT * FROM project_invoices
      WHERE customer_id = ? AND project_id = ? AND week_start = ?
    `).get(customerId, projectId, week.start) || null;
  }
  if (projectMark) {
    if (!projectMark.invoiced_at) return null;
    return {
      kind: 'project',
      invoiceId: projectMark.id,
      invoiceNumber: projectMark.invoice_number || null,
      invoicedAt: projectMark.invoiced_at,
      paidAt: projectMark.paid_at || null,
      paidByName: projectMark.paid_by_name || null,
      amountReceived: trackerAmount(db, customerId, projectId, week.start),
      customerId,
      projectId,
      weekStart: week.start,
      week
    };
  }

  if (tableExists(db, 'invoice_weeks')) {
    const weekMark = db.prepare(`
      SELECT * FROM invoice_weeks WHERE customer_id = ? AND week_start = ?
    `).get(customerId, week.start);
    if (weekMark && weekMark.invoiced_at) {
      return {
        kind: 'week',
        invoiceId: weekMark.id,
        invoiceNumber: null,
        invoicedAt: weekMark.invoiced_at,
        paidAt: weekMark.paid_at || null,
        paidByName: weekMark.paid_by_name || null,
        amountReceived: trackerAmount(db, customerId, projectId, week.start),
        customerId,
        projectId,
        weekStart: week.start,
        week
      };
    }
  }
  return null;
}

function emptyStatus() {
  return {
    paid: false,
    source: null,
    invoice_number: null,
    paid_on: null,
    amount_received: null,
    recorded_by_name: null,
    recorded_at: null,
    invoice_issued: false,
    can_record_on_load: false,
    block_reason: null
  };
}

function statusForLoad(db, load, cached) {
  const status = emptyStatus();
  if (!load) {
    status.block_reason = 'Load not found';
    return status;
  }
  const invoice = issuedInvoiceForLoad(db, load);
  const row = cached && cached.payments ? cached.payments.get(load.id) : getLoadPayment(db, load.id);
  if (invoice) {
    status.invoice_issued = true;
    status.source = 'invoice';
    status.invoice_number = invoice.invoiceNumber;
    status.paid = !!invoice.paidAt;
    status.paid_on = dateOnly(invoice.paidAt);
    status.amount_received = invoice.amountReceived;
    status.recorded_by_name = invoice.paidByName;
    status.recorded_at = invoice.paidAt;
    status.can_record_on_load = false;
    status.block_reason = invoice.paidAt
      ? 'This load is customer-paid through its invoice'
      : 'This load is on an issued invoice. Record payment by marking that invoice paid.';
    return status;
  }
  if (row) {
    status.paid = true;
    status.source = 'load';
    status.paid_on = dateOnly(row.paid_on);
    status.amount_received = row.amount_received != null ? Number(row.amount_received) : null;
    status.recorded_by_name = row.recorded_by_name || row.updated_by_name || null;
    status.recorded_at = row.updated_at || row.recorded_at || null;
    status.can_record_on_load = false;
    return status;
  }
  const blocked = paymentBlockReason(load);
  status.can_record_on_load = !blocked;
  status.block_reason = blocked;
  return status;
}

function publicStatus(status) {
  const s = status || emptyStatus();
  return {
    paid: !!s.paid,
    source: s.source,
    invoice_number: s.invoice_number,
    paid_on: s.paid_on,
    amount_received: s.amount_received,
    recorded_by_name: s.recorded_by_name,
    recorded_at: s.recorded_at
  };
}

function annotateLoads(db, loads) {
  const payments = paymentMap(db);
  (loads || []).forEach((load) => {
    load.customerPayment = statusForLoad(db, load, { payments });
  });
  return loads;
}

function samePayment(existing, paidOn, amount) {
  if (!existing) return false;
  return dateOnly(existing.paid_on) === paidOn && roundMoney(existing.amount_received) === roundMoney(amount);
}

function recordLoadPayment(db, opts) {
  const o = opts || {};
  const load = o.load;
  const paidOn = parsePaidOn(o.paidOn);
  const amount = parseAmount(o.amount);
  if (!paidOn) throw fail('bad-date', 'Enter the date paid as YYYY-MM-DD.', 400);
  if (amount == null) throw fail('bad-amount', 'Enter the amount received as a number, e.g. 230.00.', 400);
  const invoice = issuedInvoiceForLoad(db, load);
  if (invoice) {
    throw fail(
      'on-invoice',
      invoice.invoiceNumber
        ? `This load is on invoice ${invoice.invoiceNumber}. Mark that invoice paid instead of recording a payment on the load.`
        : 'This load is on an issued invoice. Mark that invoice paid instead of recording a payment on the load.',
      409
    );
  }
  const blocked = paymentBlockReason(load);
  if (blocked) throw fail('ineligible', blocked, 409);
  const existing = getLoadPayment(db, load.id);
  if (existing) {
    if (samePayment(existing, paidOn, amount)) {
      return { created: false, idempotent: true, corrected: false, row: existing };
    }
    if (!o.allowCorrect) {
      throw fail('conflict', 'This load already has a different customer payment. An admin can correct it on the load page.', 409);
    }
    db.prepare(`
      UPDATE load_customer_payments
      SET paid_on = ?, amount_received = ?, updated_by = ?, updated_by_name = ?, updated_at = CURRENT_TIMESTAMP
      WHERE load_id = ?
    `).run(paidOn, amount, o.actorId || null, o.actorName || null, load.id);
    return { created: false, idempotent: false, corrected: true, previous: existing, row: getLoadPayment(db, load.id) };
  }
  db.prepare(`
    INSERT INTO load_customer_payments (
      load_id, paid_on, amount_received, recorded_by, recorded_by_name, recorded_at
    ) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
  `).run(load.id, paidOn, amount, o.actorId || null, o.actorName || null);
  return { created: true, idempotent: false, corrected: false, row: getLoadPayment(db, load.id) };
}

function undoLoadPayment(db, loadId) {
  const existing = getLoadPayment(db, loadId);
  if (!existing) throw fail('not-paid', 'This load has no per-load customer payment to undo.', 409);
  db.prepare('DELETE FROM load_customer_payments WHERE load_id = ?').run(loadId);
  return existing;
}

function deletePaymentForLoad(db, loadId) {
  try {
    db.prepare('DELETE FROM load_customer_payments WHERE load_id = ?').run(loadId);
  } catch (err) {
    // Table may not exist on a mid-migration database.
  }
}

function loadsWithPerLoadPayment(db, loadIds) {
  const ids = (loadIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0);
  if (!ids.length) return [];
  const marks = ids.map(() => '?').join(',');
  try {
    return db.prepare(`SELECT load_id FROM load_customer_payments WHERE load_id IN (${marks})`).all(...ids)
      .map((row) => row.load_id);
  } catch (err) {
    return [];
  }
}

function invoicePaymentBlock(db, loads) {
  const ids = (loads || []).map((load) => load.id);
  const paid = loadsWithPerLoadPayment(db, ids);
  if (!paid.length) return null;
  return 'One or more loads on this invoice already have a per-load customer payment. Undo that payment on the load before issuing an invoice, so the payment is not counted twice.';
}

function findIssuedInvoice(db, query) {
  const q = query || {};
  if (q.splitId != null && String(q.splitId).trim() !== '') {
    const split = invoiceSplit.getSplit(db, parseInt(q.splitId, 10));
    if (!split || split.voided_at || !split.invoiced_at) return null;
    return {
      kind: 'split',
      splitId: split.id,
      invoiceNumber: split.invoice_number,
      paidAt: split.paid_at,
      amountReceived: split.amount_received != null ? Number(split.amount_received) : null,
      customerId: split.customer_id,
      projectId: split.project_id,
      weekStart: split.week_start,
      row: split
    };
  }
  const number = String(q.invoiceNumber || q.invoice_number || '').trim();
  if (number) {
    const key = number.replace(/\s+/g, '').toUpperCase();
    if (tableExists(db, 'project_invoices')) {
      const project = db.prepare(`
        SELECT * FROM project_invoices
        WHERE invoice_number IS NOT NULL AND UPPER(REPLACE(invoice_number, ' ', '')) = ?
      `).get(key);
      if (project && project.invoiced_at) {
        return {
          kind: 'project',
          invoiceId: project.id,
          invoiceNumber: project.invoice_number,
          paidAt: project.paid_at,
          amountReceived: trackerAmount(db, project.customer_id, project.project_id, project.week_start),
          customerId: project.customer_id,
          projectId: project.project_id,
          weekStart: project.week_start,
          week: customerInvoice.workWeek(project.week_start),
          row: project
        };
      }
    }
    if (tableExists(db, 'split_invoices')) {
      const split = db.prepare(`
        SELECT * FROM split_invoices
        WHERE voided_at IS NULL AND UPPER(REPLACE(invoice_number, ' ', '')) = ?
      `).get(key);
      if (split && split.invoiced_at) {
        return {
          kind: 'split',
          splitId: split.id,
          invoiceNumber: split.invoice_number,
          paidAt: split.paid_at,
          amountReceived: split.amount_received != null ? Number(split.amount_received) : null,
          customerId: split.customer_id,
          projectId: split.project_id,
          weekStart: split.week_start,
          row: split
        };
      }
    }
    return null;
  }
  const customerId = parseInt(q.customerId != null ? q.customerId : q.customer_id, 10);
  const projectId = parseInt(q.projectId != null ? q.projectId : q.project_id, 10);
  const weekStart = String(q.weekStart || q.week_start || '').slice(0, 10);
  if (!Number.isInteger(customerId) || !Number.isInteger(projectId) || !loadDate.isValidLoadDate(weekStart)) return null;
  if (tableExists(db, 'project_invoices')) {
    const project = db.prepare(`
      SELECT * FROM project_invoices WHERE customer_id = ? AND project_id = ? AND week_start = ?
    `).get(customerId, projectId, weekStart);
    if (project && project.invoiced_at) {
      return {
        kind: 'project',
        invoiceId: project.id,
        invoiceNumber: project.invoice_number,
        paidAt: project.paid_at,
        amountReceived: trackerAmount(db, customerId, projectId, weekStart),
        customerId,
        projectId,
        weekStart,
        week: customerInvoice.workWeek(weekStart),
        row: project
      };
    }
    if (project) return null;
  }
  if (tableExists(db, 'invoice_weeks')) {
    const weekMark = db.prepare('SELECT * FROM invoice_weeks WHERE customer_id = ? AND week_start = ?').get(customerId, weekStart);
    if (weekMark && weekMark.invoiced_at) {
      return {
        kind: 'week',
        invoiceId: weekMark.id,
        invoiceNumber: null,
        paidAt: weekMark.paid_at,
        amountReceived: trackerAmount(db, customerId, projectId, weekStart),
        customerId,
        projectId,
        weekStart,
        week: customerInvoice.workWeek(weekStart),
        row: weekMark
      };
    }
  }
  return null;
}

function invoicePaidSnapshot(invoice) {
  return {
    paid: !!(invoice && invoice.paidAt),
    paid_on: invoice ? dateOnly(invoice.paidAt) : null,
    amount_received: invoice && invoice.amountReceived != null ? Number(invoice.amountReceived) : null
  };
}

function sameInvoicePayment(invoice, paidOn, amount) {
  if (!invoice || !invoice.paidAt) return false;
  const storedDate = dateOnly(invoice.paidAt);
  const storedAmount = invoice.amountReceived != null ? roundMoney(invoice.amountReceived) : null;
  if (storedDate !== paidOn) return false;
  if (storedAmount == null) return amount == null;
  return amount != null && storedAmount === roundMoney(amount);
}

function setTrackerReceived(db, invoice, amount, actor) {
  db.prepare(`
    INSERT INTO invoice_tracker (customer_id, project_id, week_start, amount_received, updated_by, updated_by_name, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(customer_id, project_id, week_start) DO UPDATE SET
      amount_received = excluded.amount_received, updated_by = excluded.updated_by,
      updated_by_name = excluded.updated_by_name, updated_at = CURRENT_TIMESTAMP
  `).run(
    invoice.customerId, invoice.projectId, invoice.weekStart, amount,
    actor.id || null, actor.name || null
  );
}

// Marks an already issued invoice paid. Never inserts a project_invoices row, never
// sets invoiced_at, and never calls assignNumberIfNeeded / allocateInvoiceNumber.
function markIssuedInvoicePaid(db, opts) {
  const o = opts || {};
  const paidOn = parsePaidOn(o.paidOn);
  const amount = parseAmount(o.amount);
  if (!paidOn) throw fail('bad-date', 'Enter the date paid as YYYY-MM-DD.', 400);
  if (amount == null) {
    throw fail('bad-amount', 'Enter the amount received as a number, e.g. 1350.00.', 400);
  }
  const invoice = findIssuedInvoice(db, o);
  if (!invoice) {
    throw fail('not-issued', 'No issued invoice matches that request. This route cannot create an invoice or assign an invoice number.', 409);
  }
  if (invoice.paidAt) {
    if (sameInvoicePayment(invoice, paidOn, amount)) {
      return { idempotent: true, invoice: findIssuedInvoice(db, o), detail: 'Already marked Paid' };
    }
    throw fail('conflict', 'This invoice already has a different payment recorded. An admin can correct it on the Invoices page.', 409);
  }
  const actorId = o.actorId || null;
  const actorName = o.actorName || '';
  const paidAt = `${paidOn} 12:00:00`;
  const run = db.transaction(() => {
    if (invoice.kind === 'split') {
      invoiceSplit.applySplitMark(db, { splitId: invoice.splitId, mark: 'paid', actorId, actorName });
      db.prepare('UPDATE split_invoices SET paid_at = ? WHERE id = ?').run(paidAt, invoice.splitId);
      if (amount != null) invoiceSplit.setReceived(db, { splitId: invoice.splitId, amount, actorName });
    } else if (invoice.kind === 'project') {
      db.prepare(`
        UPDATE project_invoices SET paid_at = ?, paid_by = ?, paid_by_name = ?
        WHERE id = ? AND invoiced_at IS NOT NULL
      `).run(paidAt, actorId, actorName, invoice.invoiceId);
      if (amount != null) setTrackerReceived(db, invoice, amount, { id: actorId, name: actorName });
    } else if (invoice.kind === 'week') {
      db.prepare(`
        UPDATE invoice_weeks SET paid_at = ?, paid_by = ?, paid_by_name = ?
        WHERE id = ? AND invoiced_at IS NOT NULL
      `).run(paidAt, actorId, actorName, invoice.invoiceId);
      if (amount != null) setTrackerReceived(db, invoice, amount, { id: actorId, name: actorName });
    }
  });
  run();
  const updated = findIssuedInvoice(db, invoice.kind === 'split'
    ? { splitId: invoice.splitId }
    : { customerId: invoice.customerId, projectId: invoice.projectId, weekStart: invoice.weekStart });
  return {
    idempotent: false,
    invoice: updated,
    detail: `Marked Paid on ${paidOn} (${customerInvoice.formatUsd(amount)})`
  };
}

function invoiceCounterSnapshot(db) {
  const counters = tableExists(db, 'invoice_number_counters')
    ? db.prepare('SELECT year, next_seq FROM invoice_number_counters ORDER BY year').all()
    : [];
  const project = tableExists(db, 'project_invoices')
    ? db.prepare('SELECT id, invoice_number, invoiced_at, paid_at FROM project_invoices ORDER BY id').all()
    : [];
  const splits = tableExists(db, 'split_invoices')
    ? db.prepare('SELECT id, invoice_number, invoiced_at, paid_at, voided_at FROM split_invoices ORDER BY id').all()
    : [];
  return { counters, project, splits };
}

module.exports = {
  ensureSchema,
  parseAmount,
  parsePaidOn,
  dateOnly,
  getLoadPayment,
  paymentMap,
  paymentBlockReason,
  issuedInvoiceForLoad,
  statusForLoad,
  publicStatus,
  annotateLoads,
  recordLoadPayment,
  undoLoadPayment,
  deletePaymentForLoad,
  loadsWithPerLoadPayment,
  invoicePaymentBlock,
  findIssuedInvoice,
  markIssuedInvoicePaid,
  invoicePaidSnapshot,
  invoiceCounterSnapshot
};
