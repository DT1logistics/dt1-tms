// Split invoices (12/4/2026). A project-week normally has one invoice built from every Approved
// for Settlement load in it (project_invoices). This adds extra invoices on the same project-week
// that each claim a chosen set of loads:
//   source 'tms'      a normal TMS invoice (official DT1-YYYY-NNNN number) for only the chosen loads
//   source 'external' loads already billed outside the TMS, recorded with the number and amount
//                     that were actually billed/factored (DT1-4011, or a DT1-YYYY-NNNN number
//                     that is unused and already below that year's next_seq)
// Loads claimed by a split leave the project-week's main invoice, so the main invoice becomes
// "everything that is not on a split". Additive only: two new tables. No load rows, and no
// existing project_invoices / invoice_tracker rows, are read for writing or changed here.
'use strict';

const invoiceNumber = require('./invoice-number');

const MAX_NUMBER_LENGTH = 40;
const MAX_NOTE_LENGTH = 500;

function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS split_invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      project_id INTEGER NOT NULL,
      week_start DATE NOT NULL,
      week_end DATE,
      source TEXT NOT NULL DEFAULT 'tms',
      invoice_number TEXT NOT NULL,
      invoice_year INTEGER,
      invoice_seq INTEGER,
      invoice_date DATE,
      amount REAL,
      external_note TEXT,
      include_tickets INTEGER DEFAULT 1,
      needs_resending INTEGER DEFAULT 0,
      invoiced_at DATETIME,
      invoiced_by INTEGER,
      invoiced_by_name TEXT,
      paid_at DATETIME,
      paid_by INTEGER,
      paid_by_name TEXT,
      amount_received REAL,
      received_by_name TEXT,
      received_at DATETIME,
      voided_at DATETIME,
      voided_by_name TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS split_invoice_loads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      split_id INTEGER NOT NULL,
      load_id INTEGER NOT NULL,
      released_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_split_invoice_loads_split ON split_invoice_loads(split_id);
    CREATE INDEX IF NOT EXISTS idx_split_invoices_week ON split_invoices(customer_id, project_id, week_start);
    -- A load can sit on only one live split invoice; a released split frees its loads.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_split_invoice_loads_live ON split_invoice_loads(load_id) WHERE released_at IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_split_invoices_number_live ON split_invoices(invoice_number) WHERE voided_at IS NULL;
  `);
}

function numberKey(value) {
  return String(value == null ? '' : value).replace(/\s+/g, '').toUpperCase();
}

// Clean an external invoice number typed by Logan: "DT1-4011" stays "DT1-4011".
// Official-format numbers (DT1-YYYY-NNNN) are stored in canonical form. createSplit then accepts
// them only when they are unused and already below that year's next_seq, so the TMS can never
// issue the same number later. This function does not read or write the counter.
function normalizeExternalNumber(raw) {
  const text = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (!text) throw fail('number-required', 'Enter the external invoice number.');
  if (text.length > MAX_NUMBER_LENGTH || !/^[A-Za-z0-9][A-Za-z0-9 #._\/-]*$/.test(text)) {
    throw fail('number-invalid', 'The invoice number can use letters, numbers, spaces and - _ . / # only.');
  }
  const official = invoiceNumber.parseInvoiceNumber(text);
  return official ? official.number : text;
}

// Read-only: that year's next_seq, or the same implicit start allocateInvoiceNumber would use.
// Never creates the table, never inserts a year, and never advances or consumes the counter.
function peekNextSeq(db, year) {
  try {
    const row = db.prepare('SELECT next_seq FROM invoice_number_counters WHERE year = ?').get(year);
    if (row && row.next_seq != null && Number.isFinite(Number(row.next_seq))) {
      return Number(row.next_seq);
    }
  } catch (err) {
    // invoice_number_counters may not exist in a bare test database.
  }
  return year === 2026 ? 4012 : 1;
}

// Official-format external numbers are allowed only when unused and already below next_seq.
function assertExternalOfficialNumberAllowed(db, number) {
  const official = invoiceNumber.parseInvoiceNumber(number);
  if (!official) return;
  const nextSeq = peekNextSeq(db, official.year);
  if (official.seq >= nextSeq) {
    const nextNumber = invoiceNumber.formatInvoiceNumber(official.year, nextSeq);
    throw fail(
      'number-official',
      `${official.number} is at or above the next TMS invoice number (${nextNumber}), so the TMS could issue it later. Record a DT1-YYYY-NNNN number below ${nextNumber}, or use Generate Invoice for a new TMS invoice.`
    );
  }
}

function numberInUse(db, number) {
  const key = numberKey(number);
  const sql = (table, extra) => `SELECT 1 AS hit FROM ${table} WHERE UPPER(REPLACE(invoice_number, ' ', '')) = ? ${extra || ''} LIMIT 1`;
  if (db.prepare(sql('project_invoices')).get(key)) return true;
  if (db.prepare(sql('split_invoices', 'AND voided_at IS NULL')).get(key)) return true;
  try {
    if (db.prepare(sql('invoice_tracker')).get(key)) return true;
  } catch (err) {
    // invoice_tracker.invoice_number may not exist in a bare test database.
  }
  return false;
}

function activeSplits(db) {
  return db.prepare('SELECT * FROM split_invoices WHERE voided_at IS NULL ORDER BY id').all();
}

function getSplit(db, id) {
  return db.prepare('SELECT * FROM split_invoices WHERE id = ?').get(id) || null;
}

// Map of load id -> split invoice id for every load that sits on a live split invoice.
function claimedLoads(db) {
  const map = new Map();
  db.prepare(`
    SELECT sl.load_id, sl.split_id
    FROM split_invoice_loads sl
    JOIN split_invoices s ON s.id = sl.split_id
    WHERE sl.released_at IS NULL AND s.voided_at IS NULL
  `).all().forEach((row) => map.set(row.load_id, row.split_id));
  return map;
}

function parseLoadIds(raw) {
  const list = Array.isArray(raw) ? raw : (raw == null || raw === '' ? [] : [raw]);
  const seen = new Set();
  const out = [];
  list.forEach((value) => {
    const id = parseInt(value, 10);
    if (Number.isInteger(id) && id > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  });
  return out;
}

// Create a split invoice that claims `loadIds`. The caller passes `allowedLoadIds` (the loads that
// are currently on the project-week's main invoice) so a split can never grab loads from another
// week/project, and loads already on another split are refused.
function createSplit(db, opts) {
  const o = opts || {};
  const source = o.source === 'external' ? 'external' : 'tms';
  const loadIds = parseLoadIds(o.loadIds);
  if (!loadIds.length) throw fail('no-loads', 'Select at least one load.');
  const allowed = new Set((o.allowedLoadIds || []).map(Number));
  if (!loadIds.every((id) => allowed.has(id))) {
    throw fail('bad-loads', 'Those loads are not all on this project-week invoice.');
  }
  const amount = o.amount == null ? null : round2(o.amount);
  if (amount == null || !Number.isFinite(amount) || amount < 0) throw fail('bad-amount', 'Enter the invoice amount as a number, e.g. 2602.62.');
  const note = String(o.note == null ? '' : o.note).trim().slice(0, MAX_NOTE_LENGTH);
  const clock = o.clock;
  let splitId = null;
  const run = db.transaction(() => {
    const claimed = claimedLoads(db);
    if (loadIds.some((id) => claimed.has(id))) throw fail('already-claimed', 'One of those loads is already on another invoice.');
    let number;
    let year = null;
    let seq = null;
    let invoiceDate = null;
    if (source === 'external') {
      number = normalizeExternalNumber(o.number);
      if (numberInUse(db, number)) throw fail('number-in-use', `Invoice number ${number} is already recorded.`);
      assertExternalOfficialNumberAllowed(db, number);
    } else {
      const allocated = invoiceNumber.allocateInvoiceNumber(db, { clock });
      number = allocated.number;
      year = allocated.year;
      seq = allocated.seq;
      invoiceDate = invoiceNumber.easternDate(clock);
    }
    const info = db.prepare(`
      INSERT INTO split_invoices (
        customer_id, project_id, week_start, week_end, source, invoice_number, invoice_year, invoice_seq,
        invoice_date, amount, external_note, include_tickets, invoiced_at, invoiced_by, invoiced_by_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?)
    `).run(
      o.customerId, o.projectId, o.week.start, o.week.end, source, number, year, seq,
      invoiceDate, amount, note || null, o.includeTickets === false ? 0 : 1, o.actorId || null, o.actorName || null
    );
    splitId = Number(info.lastInsertRowid);
    const link = db.prepare('INSERT INTO split_invoice_loads (split_id, load_id) VALUES (?, ?)');
    loadIds.forEach((id) => link.run(splitId, id));
  });
  run();
  return getSplit(db, splitId);
}

// Regenerate a TMS split: keep its number, refresh the recorded amount, clear "needs re-sending".
function regenerateSplit(db, splitId, opts) {
  const o = opts || {};
  const row = getSplit(db, splitId);
  if (!row || row.voided_at) throw fail('not-found', 'Invoice not found.');
  if (row.source !== 'tms') throw fail('external', 'Invoices billed outside the TMS have no TMS PDF.');
  db.prepare(`
    UPDATE split_invoices SET amount = ?, include_tickets = ?, needs_resending = 0 WHERE id = ?
  `).run(round2(o.amount), o.includeTickets === false ? 0 : 1, splitId);
  return getSplit(db, splitId);
}

// mark: 'paid' | 'unpaid' | 'release'. Release frees the loads back to the project-week invoice
// and keeps the split row (number and history) on file; a paid invoice cannot be released.
function applySplitMark(db, opts) {
  const o = opts || {};
  const row = getSplit(db, o.splitId);
  if (!row || row.voided_at) throw fail('not-found', 'Invoice not found.');
  const mark = String(o.mark || '');
  let detail = '';
  const run = db.transaction(() => {
    if (mark === 'paid') {
      db.prepare('UPDATE split_invoices SET paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP), paid_by = ?, paid_by_name = ? WHERE id = ?')
        .run(o.actorId || null, o.actorName || null, row.id);
      detail = 'Marked Paid';
    } else if (mark === 'unpaid') {
      db.prepare('UPDATE split_invoices SET paid_at = NULL, paid_by = NULL, paid_by_name = NULL WHERE id = ?').run(row.id);
      detail = 'Paid mark removed';
    } else if (mark === 'release') {
      if (row.paid_at) throw fail('paid', 'Undo Paid before releasing this invoice.');
      db.prepare('UPDATE split_invoices SET voided_at = CURRENT_TIMESTAMP, voided_by_name = ? WHERE id = ?')
        .run(o.actorName || null, row.id);
      db.prepare('UPDATE split_invoice_loads SET released_at = CURRENT_TIMESTAMP WHERE split_id = ? AND released_at IS NULL').run(row.id);
      detail = `Released ${row.invoice_number}; its loads went back to the week's invoice`;
    } else {
      throw fail('bad-mark', 'Unknown invoice mark');
    }
  });
  run();
  return { row: getSplit(db, row.id), detail };
}

function setReceived(db, opts) {
  const o = opts || {};
  const row = getSplit(db, o.splitId);
  if (!row || row.voided_at) throw fail('not-found', 'Invoice not found.');
  db.prepare('UPDATE split_invoices SET amount_received = ?, received_by_name = ?, received_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(o.amount == null ? null : round2(o.amount), o.actorName || null, row.id);
  return getSplit(db, row.id);
}

// A reopened contractor week changes the loads on TMS split invoices too: flag them for re-sending.
function flagNeedsResending(db, loadIds) {
  const ids = parseLoadIds(loadIds);
  if (!ids.length) return 0;
  const marks = ids.map(() => '?').join(',');
  const result = db.prepare(`
    UPDATE split_invoices SET needs_resending = 1
    WHERE source = 'tms' AND voided_at IS NULL AND invoiced_at IS NOT NULL
      AND id IN (SELECT split_id FROM split_invoice_loads WHERE released_at IS NULL AND load_id IN (${marks}))
  `).run(...ids);
  return result.changes;
}

module.exports = {
  ensureSchema,
  normalizeExternalNumber,
  peekNextSeq,
  numberInUse,
  activeSplits,
  getSplit,
  claimedLoads,
  parseLoadIds,
  createSplit,
  regenerateSplit,
  applySplitMark,
  setReceived,
  flagNeedsResending
};
