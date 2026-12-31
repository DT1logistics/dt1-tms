const express = require('express');
const session = require('express-session');
const path = require('path');
const fs = require('fs');
const net = require('net');
const tls = require('tls');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const fuelCalc = require('./lib/fuel-surcharge');
const loadDate = require('./lib/load-date');
const loadNumber = require('./lib/load-number');
const { loadStatusLabel, loadStatusClass, loadStatusLabelCounts, WEEK_SUMMARY_LABELS, canApproveForSettlement, isRejectedDraft, isAcceptedAsIs } = require('./lib/load-status');
const loadReview = require('./lib/load-review');
const loganWebhook = require('./lib/logan-webhook');
const quoWebhook = require('./lib/quo-webhook');
const loganApi = require('./lib/logan-api');
const equipExpenses = require('./lib/equipment-expenses');
const receiptsLib = require('./lib/receipts');
const backup = require('./lib/backup');
const dataStore = require('./lib/data-store');
const SqliteSessionStore = require('./lib/sqlite-session-store');
const equipmentPlate = require('./lib/equipment-plate');
const equipImport = require('./lib/equipment-import');
const accountSecurity = require('./lib/account-security');
const equipment = require('./lib/equipment');
const equipmentSort = require('./lib/equipment-sort');
const complianceTiles = require('./lib/compliance-tiles');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
// DATA_DIR = Render persistent disk mount (e.g. /var/data). Unset = the repo folder, as before.
const LEGACY_DATA_DIR = __dirname;
const DATA_DIR = dataStore.resolveDataDir(process.env, LEGACY_DATA_DIR);
fs.mkdirSync(DATA_DIR, { recursive: true });
const dbPath = path.join(DATA_DIR, 'dt1.db');
const SNAPSHOT_KEY = 'dt1:sqlite:snapshot:v1';
let db;

// Middleware
// Quo signs the exact request bytes. This route is registered before the JSON
// parser and before the login session, so an inbound text is verified as Quo
// sent it and does not require a cookie.
quoWebhook.mount(app);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use((req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  res.on('finish', () => {
    if (!redisSqliteSnapshotsEnabled()) return;
    persistDatabaseSnapshot().catch((err) => console.error('SQLite snapshot failed:', err.message));
  });
  next();
});
app.use(express.static(path.join(__dirname, 'public')));
app.get('/js/fuel-surcharge.js', (req, res) => res.type('application/javascript').sendFile(path.join(__dirname, 'lib', 'fuel-surcharge.js')));
app.get('/js/load-date.js', (req, res) => res.type('application/javascript').sendFile(path.join(__dirname, 'lib', 'load-date.js')));
app.get('/js/load-pay.js', (req, res) => res.type('application/javascript').sendFile(path.join(__dirname, 'lib', 'load-pay.js')));
app.get('/js/money-input.js', (req, res) => res.type('application/javascript').sendFile(path.join(__dirname, 'lib', 'money-input.js')));
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.locals.money = (n) => (Number(n) || 0).toFixed(2);
// Item 4 (11/15/2026): every money display reads "$1,234.50" (always two decimals).
const moneyInput = require('./lib/money-input');
const { SimplePdf } = require('./lib/simple-pdf');
const customerInvoice = require('./lib/customer-invoice');
const invoiceSplit = require('./lib/invoice-split');
const customerPayment = require('./lib/customer-payment');
const customerInvoicePdf = require('./lib/customer-invoice-pdf');
const formFlag = require('./lib/form-flag');
app.locals.usd = moneyInput.usd;
app.locals.invoiceBillingModeLabel = (mode) => (mode === 'flat_qty_1' ? 'Flat quantity 1 at the project default rate' : 'Actual quantity');

function daysUntil(exp) {
  return Math.ceil((new Date(exp) - new Date()) / (1000 * 60 * 60 * 24));
}

function getStatusClass(exp) {
  if (!exp) return 'red';
  const days = daysUntil(exp);
  if (days < 15) return 'red';
  if (days <= 45) return 'yellow';
  return 'green';
}

function getStatusText(exp) {
  if (!exp) return 'Missing';
  const days = daysUntil(exp);
  if (days < 0) return 'Expired';
  if (days < 15) return 'Expiring ≤14 days';
  if (days <= 45) return 'Expiring ≤45 days';
  return 'Active';
}

app.locals.getStatusClass = getStatusClass;
app.locals.getStatusText = getStatusText;

function loadOriginLabel(load) {
  if (!load) return '';
  if (load.entry_mode === 'entered') return 'Entered by Admin for Contractor';
  if (load.entry_mode === 'assigned' && load.status === 'draft') return 'Assigned by Admin (Contractor Draft)';
  if (load.status === 'submitted' || load.status === 'approved') return 'Submitted by Contractor';
  if (load.entry_mode === 'assigned') return 'Assigned by Admin (Contractor Draft)';
  return '';
}

function weekBounds(dateStr) {
  if (!dateStr) return null;
  const date = new Date(`${String(dateStr).slice(0, 10)}T00:00:00`);
  if (Number.isNaN(date.getTime())) return null;
  const monday = new Date(date);
  monday.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  const iso = (value) => {
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${value.getFullYear()}-${month}-${day}`;
  };
  const label = (value) => value.toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
  const range = `${label(monday)} - ${label(sunday)}`;
  return {
    start: iso(monday),
    end: iso(sunday),
    range,
    title: `Contractor Load Summary - Week of ${range}`
  };
}

function settlementWeekLabel(dateStr) {
  const week = weekBounds(dateStr);
  return week ? `week of ${week.range}` : '';
}

// Item 3 (11/15/2026): Total Load Pay is the flat amount the customer pays DT1 for a load
// (set on the project, copied to new loads, admin-editable). Null/blank = not set, and every
// total uses the original Qty x Rate math. When set it is the whole hauling charge: no fuel surcharge.
function parseOptionalMoney(value) {
  if (value == null) return null;
  const text = String(value).replace(/[$,\s]/g, '');
  if (text === '') return null;
  const parsed = parseFloat(text);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : null;
}

function hasTotalLoadPay(load) {
  return !!load && load.total_load_pay != null && String(load.total_load_pay).trim() !== ''
    && Number.isFinite(Number(load.total_load_pay));
}

function loadTotalAmount(load) {
  if (!load) return 0;
  if (hasTotalLoadPay(load)) {
    const driveFee = Number(load.has_drive_time) ? (Number(load.drive_time_amount) || 0) : 0;
    const selfFee = Number(load.has_self_load) ? (Number(load.self_load_amount) || 0) : 0;
    return Number(load.total_load_pay) + driveFee + selfFee;
  }
  const qty = Number(load.weight_quantity) || 0;
  const rate = Number(load.rate) || 0;
  const linehaul = qty * rate;
  const isFlat = load.driver_pay_type === 'flat';
  const base = (isFlat && linehaul === 0) ? (Number(load.driver_flat_rate) || 0) : linehaul;
  const drive = Number(load.has_drive_time) ? (Number(load.drive_time_amount) || 0) : 0;
  const self = Number(load.has_self_load) ? (Number(load.self_load_amount) || 0) : 0;
  return base + drive + self;
}

function calcDriverPay(load) {
  const qty = Number(load.weight_quantity) || 0;
  const rate = Number(load.rate) || 0;
  const percentage = Number(load.pay_percentage) || 0;
  const linehaul = qty * rate;
  const flat = load && load.driver_pay_type === 'flat';
  const base = flat ? (Number(load.driver_flat_rate) || 0) : linehaul * (percentage / 100);
  const driveFee = Number(load.has_drive_time) ? (Number(load.drive_time_amount) || 0) : 0;
  // Percentage loads pay the driver's profile percent of the stored drive-time fee.
  // Flat/daily-rate loads keep the full fee. `drive` is the amount included in driver pay.
  const drive = flat ? driveFee : roundMoney(driveFee * (percentage / 100));
  const self = Number(load.has_self_load) ? (Number(load.self_load_amount) || 0) : 0;
  const detention = Number(load.detention) ? (Number(load.detention_amount) || 0) : 0;
  const basis = flat
    ? `Flat Daily Rate: ${moneyInput.usd(base)}`
    : `${percentage}% of ${moneyInput.usd(linehaul)}`;
  return { linehaul, base, drive, self, detention, pay: base + drive + self + detention, percentage, flat, basis };
}

// Item 5 (11/15/2026): drivers see their pay only once that week's settlement is finalized for
// payroll. (Admins always see Driver Pay; their views do not use showPay.)
function payVisible(load) {
  return !!(load && load.status === 'approved' && load.settlement_status === 'approved');
}

function annotatePay(load) {
  load.payInfo = calcDriverPay(load);
  load.showPay = payVisible(load);
  return load;
}

function loadNumberSearch(q) {
  const text = loadNumber.searchPattern(q);
  if (!text) return { sql: '', params: [] };
  return { sql: " AND IFNULL(l.load_number, '') LIKE ?", params: ['%' + text + '%'] };
}

function driverWeekGroups(driverId, opts) {
  const search = loadNumberSearch(opts && opts.q);
  const loads = attachTickets(db.prepare(loadQuery + `
    WHERE l.driver_id = ? AND IFNULL(l.settlement_status, '') != 'approved'` + search.sql + `
    ORDER BY l.load_date DESC, l.id DESC
  `).all(driverId, ...search.params)).map(annotatePay);
  const weeks = new Map();
  const undated = [];
  loads.forEach((load) => {
    const week = weekBounds(load.load_date);
    if (!week) {
      undated.push(load);
      return;
    }
    if (!weeks.has(week.start)) weeks.set(week.start, { ...week, loads: [] });
    weeks.get(week.start).loads.push(load);
  });
  const summarize = (group) => {
    group.count = group.loads.length;
    group.collapsed = group.loads.length > 1;
    group.qty = group.loads.reduce((sum, load) => sum + (Number(load.weight_quantity) || 0), 0);
    group.approvedPay = group.loads.reduce((sum, load) => sum + (load.showPay ? load.payInfo.pay : 0), 0);
    const statusLabelCounts = loadStatusLabelCounts(group.loads);
    group.statusLabelCounts = statusLabelCounts;
    group.approvedCount = statusLabelCounts['Approved for Settlement'];
    group.acceptedCount = statusLabelCounts['Approved'];
    group.submittedCount = statusLabelCounts['Submitted – Pending Approval'];
    group.rejectedCount = statusLabelCounts['Draft – Rejected'];
    group.draftCount = statusLabelCounts['Draft'];
    return group;
  };
  return {
    weeks: Array.from(weeks.values()).sort((a, b) => b.start.localeCompare(a.start)).map(summarize),
    undated: undated.length ? summarize({ title: 'Undated loads', loads: undated, start: '', end: '', range: '' }) : null
  };
}

function driverAssignedDraftLoads(driverId) {
  if (!driverId) return [];
  return db.prepare(loadQuery + `
    WHERE l.driver_id = ? AND l.status = 'draft' AND l.entry_mode = 'assigned'
    ORDER BY l.load_date DESC, l.id DESC
  `).all(driverId).filter((load) => !isRejectedDraft(load));
}

function driverRejectedLoads(driverId) {
  if (!driverId) return [];
  return db.prepare(loadQuery + `
    WHERE l.driver_id = ?
      AND l.status = 'draft'
      AND IFNULL(l.settlement_status, '') != 'approved'
      AND IFNULL(l.review_decision, '') != 'accepted'
      AND (
        IFNULL(l.review_decision, '') = 'rejected'
        OR TRIM(IFNULL(l.rejection_reason, '')) != ''
        OR l.rejected_at IS NOT NULL
      )
    ORDER BY COALESCE(l.rejected_at, l.review_decision_at, l.updated_at) DESC, l.id DESC
  `).all(driverId);
}

function driverRejectedLoadCount(driverId) {
  if (!driverId) return 0;
  const row = db.prepare(`
    SELECT COUNT(*) AS n FROM loads
    WHERE driver_id = ?
      AND status = 'draft'
      AND IFNULL(settlement_status, '') != 'approved'
      AND IFNULL(review_decision, '') != 'accepted'
      AND (
        IFNULL(review_decision, '') = 'rejected'
        OR TRIM(IFNULL(rejection_reason, '')) != ''
        OR rejected_at IS NOT NULL
      )
  `).get(driverId);
  return row ? row.n : 0;
}

function ticketFileKind(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'].includes(ext)) return 'image';
  if (ext === '.pdf') return 'pdf';
  return 'file';
}

function auditStamp(value) {
  if (!value) return '';
  const text = String(value).trim();
  const iso = text.includes('T') ? text : `${text.replace(' ', 'T')}Z`;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return text;
  return date.toLocaleString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC'
  });
}

const LOGIN_ALIASES = {
  'logan.dt1@mail.grokbot.com': 'david.dt1@mail.grokbot.com'
};

function loginEmail(email) {
  const trimmed = String(email || '').trim();
  return LOGIN_ALIASES[trimmed.toLowerCase()] || trimmed;
}

function clientIp(req) {
  const forwarded = String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
  return forwarded || req.ip || 'unknown';
}

function actorName(req) {
  return (req.session.user && req.session.user.name) || 'Unknown';
}

function logAudit(req, action, entityType, entityId, detail) {
  const name = actorName(req);
  db.prepare(`
    INSERT INTO audit_log (actor_id, actor_name, action, entity_type, entity_id, detail)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(req.session.user ? req.session.user.id : null, name, action, entityType, entityId || null, detail || null);
  return name;
}

function loadAudit(loadId) {
  return db.prepare(`
    SELECT actor_name, action, detail, created_at
    FROM audit_log
    WHERE entity_type = 'load' AND entity_id = ?
    ORDER BY id DESC
  `).all(loadId);
}

app.locals.loadTotalAmount = loadTotalAmount;
app.locals.hasTotalLoadPay = hasTotalLoadPay;
// Drivers never see the customer's Total Load Pay. Their Load Total keeps the original Qty x Rate math.
function loadTotalFor(user, load) {
  if (!load) return 0;
  if (user && user.role === 'admin') return loadTotalAmount(load);
  return loadTotalAmount(Object.assign({}, load, { total_load_pay: null }));
}
app.locals.loadTotalFor = loadTotalFor;
// Fuel surcharge for a load using the fuel rate for that load's week (latest /fuel-rate row effective
// on or before the Load Date). pending=true and $0 until that week's rate is posted.
// Never part of Load Total or Driver Pay.
function loadFuelSurcharge(load, fuelRates) {
  const history = Array.isArray(fuelRates) ? fuelRates : validFuelRates();
  const result = fuelCalc.loadFuelSurchargeForDate({
    history,
    loadDate: load && load.load_date,
    rate: load && load.rate,
    tons: load.weight_quantity,
    isFlat: load.driver_pay_type === 'flat',
    flatAmount: load && load.driver_flat_rate
  });
  if (!load || Number(load.has_fuel_surcharge) !== 1 || hasTotalLoadPay(load)) {
    return { ...result, applies: false, perTon: 0, baseHauling: 0, total: 0, totalLoadPay: hasTotalLoadPay(load) };
  }
  return { ...result, applies: true };
}
app.locals.loadFuelSurcharge = loadFuelSurcharge;
app.locals.loadStatusLabel = loadStatusLabel;
app.locals.loadStatusClass = loadStatusClass;
app.locals.canApproveForSettlement = canApproveForSettlement;
app.locals.isRejectedDraft = isRejectedDraft;
app.locals.isAcceptedAsIs = isAcceptedAsIs;
app.locals.weekSummaryLabels = WEEK_SUMMARY_LABELS;
app.locals.loadOriginLabel = loadOriginLabel;
app.locals.reviewStatusLabel = loadReview.reviewStatusLabel;
app.locals.reviewStatusClass = loadReview.reviewStatusClass;
app.locals.settlementWeekLabel = settlementWeekLabel;
app.locals.formatLoadDate = loadDate.formatLoadDate;
app.locals.displayLoadNumber = loadNumber.displayLoadNumber;
app.locals.ticketFileKind = ticketFileKind;
app.locals.formatPlate = equipmentPlate.formatPlate;
app.locals.equipmentTypeLabel = equipment.equipmentTypeLabel;
app.locals.equipmentStatusLabel = equipment.equipmentStatusLabel;
app.locals.equipmentBadges = equipment.equipmentBadges;
app.locals.equipmentPowerLabel = equipment.equipmentPowerLabel;
app.locals.loadTruckLabel = equipment.loadTruckLabel;
app.locals.equipmentChoiceLabel = equipment.equipmentChoiceLabel;
app.locals.receiptTypeLabel = receiptsLib.receiptTypeLabel;
app.locals.roundMoney = roundMoney;
app.locals.lineExpenseTypeLabel = receiptsLib.lineExpenseTypeLabel;
app.locals.auditStamp = auditStamp;

app.use((req, res, next) => {
  const png = path.join(__dirname, 'public', 'logo.png');
  res.locals.logoSrc = fs.existsSync(png) ? '/logo.png' : '/logo.svg';
  next();
});

// File upload setup
const uploadDir = path.join(DATA_DIR, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname.replace(/\s+/g, '_'))
});
const upload = multer({ storage });
// Equipment expense receipts: same disk storage as load tickets/BOLs (plus a DB blob copy, like
// documents.file_blob), limited to images and PDFs.
// Spreadsheet import is parsed in memory. It is not written into DATA_DIR/uploads.
const importUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }
});
const expenseUpload = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const kind = ticketFileKind(file.originalname);
    if (kind === 'image' || kind === 'pdf') return cb(null, true);
    req.expenseFileRejected = true;
    return cb(null, false);
  }
});

// Nightly backup download: GET /admin/backup with header "X-Backup-Token: <BACKUP_TOKEN>"
// (or "Authorization: Bearer <BACKUP_TOKEN>"). 404 when BACKUP_TOKEN isn't configured, 401 on a bad token.
// Streams a .zip with a consistent SQLite snapshot (dt1.db), the uploads folder and manifest.json.
// The snapshot is a temp file in DATA_DIR (deleted afterwards) and the zip is streamed in chunks, so a
// backup never holds the database or uploads in memory. Only one backup runs at a time: a second request
// while one is in progress gets 429 with Retry-After (it used to stack up and run the server out of memory).
const BACKUP_RETRY_AFTER_SECONDS = 120;
let backupInProgress = false;
app.get('/admin/backup', async (req, res) => {
  const expected = process.env.BACKUP_TOKEN;
  res.setHeader('Cache-Control', 'no-store');
  if (!backup.backupEnabled(expected)) return res.status(404).send('Not found');
  if (!backup.tokenMatches(backup.tokenFromRequest(req), expected)) return res.status(401).send('Unauthorized');
  if (backupInProgress) {
    res.setHeader('Retry-After', String(BACKUP_RETRY_AFTER_SECONDS));
    console.log('Backup request refused: another backup is already running');
    return res.status(429).send('A backup is already running. Try again later.');
  }
  backupInProgress = true;
  const started = Date.now();
  try {
    const removed = backup.cleanupStaleSnapshots(DATA_DIR);
    if (removed) console.log(`Removed ${removed} leftover backup snapshot file(s)`);
    const { manifest, bytes } = await backup.streamBackupArchive({
      db,
      Database,
      uploadDir,
      tmpDir: DATA_DIR,
      meta: { data_dir_is_persistent: DATA_DIR !== path.resolve(LEGACY_DATA_DIR), commit: process.env.RENDER_GIT_COMMIT || null },
      out: res,
      onReady: (m) => {
        const stamp = m.created_at.slice(0, 10);
        res.status(200);
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="dt1-tms-backup-${stamp}.zip"`);
      }
    });
    // 'close' fires after a normal finish and after a disconnect, so the lock can never get stuck.
    await new Promise((resolve) => { res.once('close', resolve); res.end(); });
    console.log(`Backup served (streamed): ${bytes} bytes, ${manifest.upload_files} upload files, ${Date.now() - started} ms`);
    return undefined;
  } catch (err) {
    console.error('Backup failed:', err.message);
    if (!res.headersSent) return res.status(500).send('Backup failed');
    res.destroy(); // mid-stream failure: cut the connection so the client sees a truncated download, not a bad zip
    return undefined;
  } finally {
    backupInProgress = false;
  }
});

const sessionStore = new SqliteSessionStore(() => db, { ttlMs: 7 * 24 * 60 * 60 * 1000 });
app.use(session({
  store: sessionStore,
  secret: process.env.SESSION_SECRET || 'dt1-logistics-secret-change-in-production',
  resave: false,
  saveUninitialized: false,
  cookie: { secure: false, maxAge: 7 * 24 * 60 * 60 * 1000 }
}));
// A temporary password is only a way back in. Until it is replaced, block every other page.
// /api/logan authenticates with its own bearer token and must stay reachable.
app.use((req, res, next) => {
  const current = req.session && req.session.user;
  if (!current || !Number(current.must_change_password)) return next();
  if (req.path === '/change-password' || req.path === '/logout') return next();
  if (req.path === '/api/logan' || req.path.startsWith('/api/logan/')) return next();
  return res.redirect('/change-password');
});
app.use((req, res, next) => {
  res.locals.rejectedLoadCount = 0;
  const current = req.session && req.session.user;
  if (current && current.role === 'driver') {
    res.locals.rejectedLoadCount = driverRejectedLoadCount(current.id);
  }
  next();
});
// Ticket, BOL, and receipt files are stored in uploadDir and served only through
// checked routes (see /receipts/:id/file, /loads/:id/files/:fileId, equipment expense
// files, and the guarded /uploads/:filename handler). There is no open static mount.

function ensureColumn(table, column, definition) {
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (err) {
    // Existing databases already have the column; keep startup working.
  }
}

function composeName(firstName, middleInitial, lastName) {
  return [firstName, middleInitial, lastName].map((part) => String(part || '').trim()).filter(Boolean).join(' ');
}

function splitStoredName(name, middleInitial) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { first_name: '', last_name: '' };
  const middle = String(middleInitial || '').trim().replace(/\.$/, '');
  const rest = parts.slice(1);
  if (middle && middle.length === 1 && rest.length && rest[0].replace(/\.$/, '') === middle) {
    rest.shift();
  }
  return { first_name: parts[0], last_name: rest.join(' ') };
}

function backfillUserNames() {
  const people = db.prepare('SELECT id, name, first_name, middle_initial, last_name, app_language FROM users').all();
  const fillNames = db.prepare('UPDATE users SET first_name = ?, last_name = ?, name = ? WHERE id = ?');
  const forceEnglish = db.prepare("UPDATE users SET app_language = 'English' WHERE id = ?");
  people.forEach((person) => {
    const first = String(person.first_name || '').trim();
    const last = String(person.last_name || '').trim();
    if (!first && !last && String(person.name || '').trim()) {
      const split = splitStoredName(person.name, person.middle_initial);
      fillNames.run(split.first_name, split.last_name, composeName(split.first_name, person.middle_initial, split.last_name), person.id);
    }
    if (person.app_language !== 'English') forceEnglish.run(person.id);
  });
}

// Item 1 (11/15/2026): every load needs a Load Date. Fill ONLY empty load_date values with the
// date the load was created (America/New_York calendar day). Existing dates are never touched.
// Each filled load gets an audit_log entry so Kammy can review it. Safe to run on every startup.
function backfillLoadDates() {
  const rows = db.prepare(`
    SELECT id, ticket_number, created_at FROM loads
    WHERE load_date IS NULL OR TRIM(load_date) = ''
    ORDER BY id
  `).all();
  const fill = db.prepare(`
    UPDATE loads SET load_date = ?
    WHERE id = ? AND (load_date IS NULL OR TRIM(load_date) = '')
  `);
  const audit = db.prepare(`
    INSERT INTO audit_log (actor_id, actor_name, action, entity_type, entity_id, detail)
    VALUES (NULL, 'System', 'Load date backfilled', 'load', ?, ?)
  `);
  const filled = [];
  db.transaction(() => {
    rows.forEach((row) => {
      const date = loadDate.easternDateFromTimestamp(row.created_at)
        || loadDate.easternDateFromTimestamp(new Date().toISOString());
      if (!date) return;
      if (fill.run(date, row.id).changes) {
        audit.run(row.id, `Load date backfilled from created date: ${date} (please review)`);
        filled.push({ id: row.id, ticket_number: row.ticket_number || '', load_date: date });
      }
    });
  })();
  if (filled.length) {
    console.log(`Load date backfill: ${filled.length} load(s) filled from created date: ${filled.map((f) => `#${f.id}=${f.load_date}`).join(', ')}`);
  }
  return filled;
}

function loadDateError(values) {
  return loadDate.isValidLoadDate(values && values.load_date) ? null : 'Load Date is required';
}

function parseStoredAddress(value) {
  const text = String(value || '').trim();
  const parts = text.split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.length >= 3) {
    const region = parts[parts.length - 1].match(/^([A-Za-z]{2})(?:\s+(\d{5}(?:-\d{4})?))?$/);
    if (region) {
      return {
        address: parts.slice(0, -2).join(', '),
        city: parts[parts.length - 2],
        state: region[1].toUpperCase(),
        zip: region[2] || ''
      };
    }
  }
  return { address: text, city: '', state: '', zip: '' };
}

function normalizeState(value) {
  const state = String(value || '').trim();
  return state.length === 2 ? state.toUpperCase() : state;
}

function bodyHas(body, key) {
  return Object.prototype.hasOwnProperty.call(body || {}, key);
}

function keptText(body, key, existing) {
  if (!bodyHas(body, key)) return existing ? existing[key] : null;
  return blankToNull(body[key]);
}

function readAddressParts(body, existing) {
  const pick = (key, normalize) => {
    if (!bodyHas(body, key)) return existing ? (existing[key] || '') : '';
    const value = String(body[key] || '').trim();
    return normalize ? normalize(value) : value;
  };
  return {
    address: pick('address'),
    city: pick('city'),
    state: pick('state', normalizeState),
    zip: pick('zip')
  };
}

function backfillUserAddresses() {
  const people = db.prepare('SELECT id, address, city, state, zip FROM users').all();
  const fill = db.prepare('UPDATE users SET address = ?, city = ?, state = ?, zip = ? WHERE id = ?');
  people.forEach((person) => {
    const city = String(person.city || '').trim();
    const state = String(person.state || '').trim();
    const zip = String(person.zip || '').trim();
    if (city || state || zip || !String(person.address || '').trim()) return;
    const parsed = parseStoredAddress(person.address);
    if (!parsed.city && !parsed.state && !parsed.zip) return;
    fill.run(parsed.address, parsed.city, parsed.state, parsed.zip, person.id);
  });
}

// Initialize database tables
function initDB() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'driver')),
      name TEXT,
      first_name TEXT,
      middle_initial TEXT,
      last_name TEXT,
      phone TEXT,
      address TEXT,
      city TEXT,
      state TEXT,
      zip TEXT,
      pay_percentage REAL,
      hire_date DATE,
      dob DATE,
      profile_pic TEXT,
      status TEXT DEFAULT 'active',
      must_change_password INTEGER DEFAULT 0,
      temp_password TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      address_line1 TEXT,
      address_line2 TEXT,
      poc_name TEXT,
      poc_phone TEXT,
      poc_email TEXT,
      terms TEXT DEFAULT 'Net 30',
      status TEXT DEFAULT 'active',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      project_name TEXT NOT NULL,
      display_name TEXT NOT NULL,
      default_rate REAL NOT NULL DEFAULT 0,
      has_fuel_surcharge INTEGER DEFAULT 0,
      has_drive_time INTEGER DEFAULT 0,
      default_drive_time_amount REAL DEFAULT 0,
      default_driver_pay_type TEXT DEFAULT 'percentage',
      default_driver_flat_rate REAL DEFAULT 0,
      status TEXT DEFAULT 'active',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (customer_id) REFERENCES customers(id)
    );

    CREATE TABLE IF NOT EXISTS loads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_number TEXT,
      load_date DATE,
      driver_id INTEGER,
      truck_id INTEGER,
      project_id INTEGER,
      description TEXT,
      origin TEXT,
      destination TEXT,
      notes TEXT,
      admin_notes TEXT,
      rejection_reason TEXT,
      weight_quantity REAL,
      rate REAL DEFAULT 0,
      has_fuel_surcharge INTEGER DEFAULT 0,
      has_drive_time INTEGER DEFAULT 0,
      drive_time_amount REAL DEFAULT 0,
      has_self_load INTEGER DEFAULT 0,
      self_load_amount REAL DEFAULT 0,
      detention INTEGER DEFAULT 0,
      detention_amount REAL,
      shipper_detention INTEGER DEFAULT 0,
      shipper_detention_amount REAL,
      driver_pay_type TEXT DEFAULT 'percentage',
      driver_flat_rate REAL DEFAULT 0,
      status TEXT DEFAULT 'draft',
      submitted_by INTEGER,
      approved_by INTEGER,
      approved_by_name TEXT,
      approved_at DATETIME,
      rejected_by INTEGER,
      rejected_by_name TEXT,
      rejected_at DATETIME,
      updated_by INTEGER,
      updated_by_name TEXT,
      updated_at DATETIME,
      settlement_status TEXT,
      created_by_role TEXT,
      entry_mode TEXT,
      missing_info_note TEXT,
      review_status TEXT DEFAULT 'none',
      review_notes TEXT,
      review_set_by INTEGER,
      review_set_by_name TEXT,
      review_set_at DATETIME,
      review_decision TEXT,
      review_decision_reason TEXT,
      review_decision_by INTEGER,
      review_decision_by_name TEXT,
      review_decision_at DATETIME,
      created_via TEXT,
      load_number TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (driver_id) REFERENCES users(id),
      FOREIGN KEY (project_id) REFERENCES projects(id)
    );

    CREATE TABLE IF NOT EXISTS driver_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      driver_id INTEGER,
      doc_type TEXT CHECK(doc_type IN ('cdl', 'medical_card')),
      filename TEXT,
      original_name TEXT,
      expiration_date DATE,
      uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (driver_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      load_id INTEGER,
      filename TEXT,
      original_name TEXT,
      category TEXT,
      file_blob BLOB,
      uploaded_by INTEGER,
      uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      sharepoint_status TEXT DEFAULT 'pending',
      FOREIGN KEY (load_id) REFERENCES loads(id)
    );

    CREATE TABLE IF NOT EXISTS fuel_rates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      effective_date DATE,
      central_atlantic_rate REAL,
      base_rate REAL DEFAULT 4.00,
      surcharge_percent REAL,
      updated_by TEXT,
      updated_by_id INTEGER,
      updated_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS equipment (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT CHECK(type IN ('truck', 'trailer', 'hotshot')),
      number TEXT,
      description TEXT,
      vin TEXT,
      year TEXT,
      make TEXT,
      model TEXT,
      status TEXT DEFAULT 'active',
      inactive_reason TEXT CHECK (inactive_reason IS NULL OR inactive_reason IN ('sold', 'total_loss', 'other')),
      ownership TEXT,
      registration_expiration DATE,
      inspection_expiration DATE,
      maintenance_status TEXT DEFAULT 'active',
      plate_number TEXT,
      plate_state TEXT DEFAULT 'VA',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS compliance_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      expiration_date DATE,
      notes TEXT,
      status TEXT DEFAULT 'active',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      expense_date DATE,
      uploaded_by INTEGER,
      filename TEXT,
      original_name TEXT,
      status TEXT DEFAULT 'pending',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (uploaded_by) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS driver_settlements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      driver_id INTEGER NOT NULL,
      week_start DATE NOT NULL,
      week_end DATE NOT NULL,
      status TEXT DEFAULT 'approved',
      approved_by INTEGER,
      approved_by_name TEXT,
      approved_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(driver_id, week_start)
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id INTEGER,
      actor_name TEXT,
      action TEXT,
      entity_type TEXT,
      entity_id INTEGER,
      detail TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS receipt_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id INTEGER,
      equipment_type TEXT,
      description TEXT,
      amount REAL,
      FOREIGN KEY (receipt_id) REFERENCES receipts(id)
    );

    CREATE TABLE IF NOT EXISTS password_reset_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      email TEXT,
      status TEXT DEFAULT 'pending',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS communications_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      driver_id INTEGER,
      driver_name TEXT,
      driver_email TEXT,
      driver_phone TEXT,
      channels TEXT,
      subject TEXT,
      message_body TEXT,
      email_status TEXT,
      sms_status TEXT,
      sent_by INTEGER,
      sent_by_name TEXT,
      load_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Safe upgrades for databases created before these columns existed.
  ensureColumn('users', 'first_name', 'TEXT');
  ensureColumn('users', 'middle_initial', 'TEXT');
  ensureColumn('users', 'last_name', 'TEXT');
  ensureColumn('users', 'phone', 'TEXT');
  ensureColumn('users', 'address', 'TEXT');
  ensureColumn('users', 'city', 'TEXT');
  ensureColumn('users', 'state', 'TEXT');
  ensureColumn('users', 'zip', 'TEXT');
  ensureColumn('users', 'hire_date', 'DATE');
  ensureColumn('users', 'dob', 'DATE');
  ensureColumn('users', 'profile_pic', 'TEXT');
  ensureColumn('users', 'app_language', "TEXT DEFAULT 'English'");
  ensureColumn('users', 'temp_password', 'TEXT');

  ensureColumn('loads', 'project_id', 'INTEGER');
  ensureColumn('loads', 'rate', 'REAL DEFAULT 0');
  ensureColumn('loads', 'has_fuel_surcharge', 'INTEGER DEFAULT 0');
  ensureColumn('loads', 'has_drive_time', 'INTEGER DEFAULT 0');
  ensureColumn('loads', 'drive_time_amount', 'REAL DEFAULT 0');
  ensureColumn('loads', 'has_self_load', 'INTEGER DEFAULT 0');
  ensureColumn('loads', 'self_load_amount', 'REAL DEFAULT 0');
  ensureColumn('loads', 'detention', 'INTEGER DEFAULT 0');
  ensureColumn('loads', 'detention_amount', 'REAL');
  ensureColumn('loads', 'shipper_detention', 'INTEGER DEFAULT 0');
  ensureColumn('loads', 'shipper_detention_amount', 'REAL');
  ensureColumn('loads', 'origin', 'TEXT');
  ensureColumn('loads', 'destination', 'TEXT');
  ensureColumn('loads', 'notes', 'TEXT');
  ensureColumn('loads', 'admin_notes', 'TEXT');
  ensureColumn('loads', 'rejection_reason', 'TEXT');
  ensureColumn('loads', 'settlement_status', 'TEXT');
  ensureColumn('loads', 'approved_by_name', 'TEXT');
  ensureColumn('loads', 'rejected_by', 'INTEGER');
  ensureColumn('loads', 'rejected_by_name', 'TEXT');
  ensureColumn('loads', 'rejected_at', 'DATETIME');
  ensureColumn('loads', 'updated_by', 'INTEGER');
  ensureColumn('loads', 'updated_by_name', 'TEXT');
  ensureColumn('loads', 'updated_at', 'DATETIME');
  ensureColumn('loads', 'created_by_role', 'TEXT');
  ensureColumn('loads', 'entry_mode', 'TEXT');
  ensureColumn('loads', 'missing_info_note', 'TEXT');
  ensureColumn('loads', 'review_status', "TEXT DEFAULT 'none'");
  ensureColumn('loads', 'review_notes', 'TEXT');
  ensureColumn('loads', 'review_set_by', 'INTEGER');
  ensureColumn('loads', 'review_set_by_name', 'TEXT');
  ensureColumn('loads', 'review_set_at', 'DATETIME');
  ensureColumn('loads', 'review_decision', 'TEXT');
  ensureColumn('loads', 'review_decision_reason', 'TEXT');
  ensureColumn('loads', 'review_decision_by', 'INTEGER');
  ensureColumn('loads', 'review_decision_by_name', 'TEXT');
  ensureColumn('loads', 'review_decision_at', 'DATETIME');
  ensureColumn('loads', 'created_via', 'TEXT');
  ensureColumn('loads', 'driver_pay_type', "TEXT DEFAULT 'percentage'");
  ensureColumn('loads', 'driver_flat_rate', 'REAL DEFAULT 0');
  ensureColumn('projects', 'default_driver_pay_type', "TEXT DEFAULT 'percentage'");
  ensureColumn('projects', 'default_driver_flat_rate', 'REAL DEFAULT 0');
  // Item 3 (11/15/2026): additive, nullable. NULL = not set, so existing totals are unchanged.
  ensureColumn('projects', 'default_total_load_pay', 'REAL');
  ensureColumn('loads', 'total_load_pay', 'REAL');
  // Item 11 (11/16/2026): yearly load numbers (YYYY-NNNN) for new loads only.
  // Additive: a nullable column, a per-year sequence table, and a unique index.
  // Existing rows stay untouched (load_number remains NULL).
  loadNumber.ensureSchema(db);
  // Item 5 (11/15/2026): new tables only. Invoice Paid/Invoiced marks per customer + work week, and
  // the Invoice tracker's amount received per customer + project + work week. Loads are not changed.
  db.exec(`
    CREATE TABLE IF NOT EXISTS invoice_weeks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      week_start DATE NOT NULL,
      week_end DATE,
      invoiced_at DATETIME,
      invoiced_by INTEGER,
      invoiced_by_name TEXT,
      invoiced_amount REAL,
      paid_at DATETIME,
      paid_by INTEGER,
      paid_by_name TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(customer_id, week_start)
    );
    CREATE TABLE IF NOT EXISTS invoice_tracker (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      project_id INTEGER NOT NULL,
      week_start DATE NOT NULL,
      amount_received REAL,
      updated_by INTEGER,
      updated_by_name TEXT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(customer_id, project_id, week_start)
    );
  `);
  // Item 12 (11/16/2026): official project-week invoices. New tables/columns only.
  // Existing invoice_weeks and invoice_tracker rows are kept; load rows are not changed.
  customerInvoice.ensureSchema(db);
  // Customer payment on a load (12/30/2026): new table only. Existing loads, invoices,
  // and the invoice-number counter are not changed, and nothing is marked paid.
  customerPayment.ensureSchema(db);
  ensureColumn('documents', 'file_blob', 'BLOB');
  ensureColumn('communications_log', 'load_id', 'INTEGER');
  // Equipment Expenses / Maintenance Log (new table; existing equipment rows are untouched).
  db.exec(`
    CREATE TABLE IF NOT EXISTS equipment_expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      equipment_id INTEGER NOT NULL,
      expense_date DATE,
      category TEXT DEFAULT 'Other',
      vendor TEXT,
      description TEXT NOT NULL,
      amount REAL DEFAULT 0,
      odometer INTEGER,
      filename TEXT,
      original_name TEXT,
      file_blob BLOB,
      source_receipt_id INTEGER,
      source_receipt_line_id INTEGER,
      created_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME,
      FOREIGN KEY (equipment_id) REFERENCES equipment(id),
      FOREIGN KEY (source_receipt_id) REFERENCES receipts(id),
      FOREIGN KEY (source_receipt_line_id) REFERENCES receipt_lines(id)
    );
    CREATE INDEX IF NOT EXISTS idx_equipment_expenses_equipment ON equipment_expenses(equipment_id, expense_date);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_equipment_expenses_receipt_line ON equipment_expenses(source_receipt_line_id) WHERE source_receipt_line_id IS NOT NULL;
  `);
  // Additive only: existing receipt rows are not rewritten. NULL receipt_type displays as Expense (untyped).
  ensureColumn('receipts', 'receipt_type', "TEXT DEFAULT 'expense'");
  ensureColumn('receipts', 'flag', 'TEXT');
  ensureColumn('receipts', 'rejection_reason', 'TEXT');
  // Additive only: existing receipt_lines rows are left NULL (no backfill).
  ensureColumn('receipt_lines', 'expense_type', 'TEXT');
  ensureColumn('equipment_expenses', 'status', "TEXT DEFAULT 'active'");
  ensureColumn('equipment_expenses', 'created_via', 'TEXT');
  ensureColumn('equipment_expenses', 'voided_at', 'DATETIME');
  ensureColumn('equipment_expenses', 'voided_by', 'INTEGER');
  ensureColumn('equipment', 'vin', 'TEXT');
  ensureColumn('equipment', 'year', 'TEXT');
  ensureColumn('equipment', 'make', 'TEXT');
  ensureColumn('equipment', 'model', 'TEXT');
  ensureColumn('equipment', 'status', "TEXT DEFAULT 'active'");
  ensureColumn('fuel_rates', 'updated_by', 'TEXT');
  ensureColumn('fuel_rates', 'updated_by_id', 'INTEGER');
  ensureColumn('fuel_rates', 'updated_at', 'DATETIME');
  ensureColumn('driver_settlements', 'approved_by_name', 'TEXT');
  ensureColumn('driver_settlements', 'reopened_at', 'DATETIME');
  ensureColumn('driver_settlements', 'reopened_by', 'INTEGER');
  ensureColumn('driver_settlements', 'reopened_by_name', 'TEXT');
  ensureColumn('driver_settlements', 'reopened_reason', 'TEXT');
  ensureColumn('driver_settlements', 'prior_driver_pay', 'REAL');
  ensureColumn('equipment', 'registration_expiration', 'DATE');
  ensureColumn('equipment', 'inspection_expiration', 'DATE');
  ensureColumn('equipment', 'maintenance_status', "TEXT DEFAULT 'active'");
  equipmentPlate.ensurePlateColumns(db);
  // Adds hotshot to the type check and inactive_reason. Existing rows are copied as-is.
  equipment.ensureEquipmentSchema(db);

  const complianceCount = db.prepare('SELECT COUNT(*) AS n FROM compliance_items').get().n;
  if (!complianceCount) {
    const insertCompliance = db.prepare('INSERT INTO compliance_items (name) VALUES (?)');
    ['FMCSA', 'HVUT', 'UCR', 'IFTA', 'Insurance'].forEach((name) => insertCompliance.run(name));
  }

  accountSecurity.ensureAuthTables(db);

  // Seed admin accounts if they do not exist yet. Matching is case-insensitive.
  // Never invent a password that ships in source. An env value is used only when the
  // account has no password yet. Otherwise the password is random, unlogged, and must be changed.
  const findLogin = db.prepare('SELECT id, password FROM users WHERE LOWER(TRIM(email)) = LOWER(TRIM(?))');
  const insertAdmin = db.prepare(`
    INSERT INTO users (email, password, role, name, first_name, last_name, app_language, status, must_change_password, temp_password)
    VALUES (?, ?, 'admin', ?, ?, ?, 'English', 'active', ?, ?)
  `);
  const seedLogin = (email, name, firstName, lastName, envValue) => {
    const existing = findLogin.get(email);
    if (existing && String(existing.password || '').trim()) return;
    const material = accountSecurity.initialPassword(envValue);
    const hash = bcrypt.hashSync(material.password, 10);
    const mustChange = material.mustChange ? 1 : 0;
    const temp = material.mustChange ? accountSecurity.sealFromHash(hash) : null;
    if (!existing) insertAdmin.run(email, hash, name, firstName, lastName, mustChange, temp);
    else db.prepare('UPDATE users SET password = ?, must_change_password = ?, temp_password = ? WHERE id = ?')
      .run(hash, mustChange, temp, existing.id);
  };
  [
    ['admin@dt1logistics.com', 'Administrator', 'Administrator', ''],
    ['kammy@dt1logistics.com', 'Kammy', 'Kammy', ''],
    ['kammy.hall@gmail.com', 'Kammy Hall', 'Kammy', 'Hall']
  ].forEach(([email, name, firstName, lastName]) => seedLogin(email, name, firstName, lastName, ''));

  // Logan's login is separate from Kammy's. A later password change on /profile updates only that user.
  // LOGAN_TMS_PASSWORD is used only when this account is missing a password. It is never logged.
  seedLogin(
    'david.dt1@mail.grokbot.com',
    'Logan (Operations Manager)',
    'Logan',
    'Operations Manager',
    process.env.LOGAN_TMS_PASSWORD || ''
  );

  // One-time recovery. Remove RESET_USER_EMAIL and RESET_USER_TEMP_PASSWORD after the
  // account has signed in and chosen a new password. The same pair is not applied twice.
  const bootstrapEmail = process.env.RESET_USER_EMAIL || '';
  const bootstrap = accountSecurity.applyBootstrapReset({
    db,
    email: bootstrapEmail,
    lookupEmail: loginEmail(bootstrapEmail),
    tempPassword: process.env.RESET_USER_TEMP_PASSWORD || '',
    now: Date.now()
  });
  if (bootstrap.applied) console.log('One-time password reset applied');
  else if (bootstrap.reason === 'missing') console.log('One-time password reset skipped: no matching account');

  db.prepare('DELETE FROM fuel_rates WHERE central_atlantic_rate IS NULL OR surcharge_percent IS NULL').run();
  const validFuel = db.prepare(`
    SELECT COUNT(*) AS n FROM fuel_rates
    WHERE central_atlantic_rate IS NOT NULL AND surcharge_percent IS NOT NULL
  `).get().n;
  if (!validFuel) {
    db.prepare(`
      INSERT INTO fuel_rates (
        effective_date, central_atlantic_rate, base_rate, surcharge_percent, updated_by, updated_at
      ) VALUES ('2026-10-19', 6.508, 4.00, 25.08, 'Logan (Operations Manager)', CURRENT_TIMESTAMP)
    `).run();
  }
  // Recompute every stored Surcharge % from its diesel price with the current formula
  // ((rate - 4.00) / 10, shown as a percent): e.g. $6.508 -> 25.08%, $6.496 -> 24.96%.
  const updatePercent = db.prepare('UPDATE fuel_rates SET surcharge_percent = ? WHERE id = ?');
  db.prepare('SELECT id, central_atlantic_rate, surcharge_percent FROM fuel_rates').all().forEach((row) => {
    const percent = calculateSurchargePercent(row.central_atlantic_rate);
    if (Number(row.surcharge_percent) !== percent) updatePercent.run(percent, row.id);
  });

  db.prepare(`
    UPDATE loads
    SET approved_by_name = (SELECT name FROM users WHERE users.id = loads.approved_by)
    WHERE approved_by IS NOT NULL AND (approved_by_name IS NULL OR approved_by_name = '')
  `).run();

  db.prepare(`
    UPDATE loads
    SET destination = description
    WHERE (destination IS NULL OR TRIM(destination) = '')
      AND description IS NOT NULL AND TRIM(description) != ''
  `).run();
  db.prepare(`
    UPDATE loads
    SET admin_notes = notes
    WHERE (admin_notes IS NULL OR TRIM(admin_notes) = '')
      AND notes IS NOT NULL AND TRIM(notes) != ''
  `).run();
  // Shared Load Notes live in loads.notes; carry over any admin_notes-only text (safe for existing rows).
  db.prepare(`
    UPDATE loads
    SET notes = admin_notes
    WHERE (notes IS NULL OR TRIM(notes) = '')
      AND admin_notes IS NOT NULL AND TRIM(admin_notes) != ''
  `).run();

  backfillUserNames();
  backfillLoadDates();
  backfillUserAddresses();
  backfillDocumentBlobs();
}

function flagValue(value) {
  return value === '1' || value === 'on' || value === 'true' || value === 1 || value === true;
}

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

// Detention is a yes/no plus an optional dollar amount. Unchecked clears the amount.
function readDetention(body) {
  const on = flagValue(body && body.detention);
  if (!on) return { hasDetention: 0, detentionAmount: null, detentionError: null };
  const raw = body.detention_amount;
  if (raw == null || String(raw).trim() === '') {
    return { hasDetention: 1, detentionAmount: null, detentionError: 'Enter a detention amount of 0.00 or more.' };
  }
  const parsed = parseFloat(String(raw).replace(/,/g, ''));
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { hasDetention: 1, detentionAmount: null, detentionError: 'Detention amount must be 0.00 or more.' };
  }
  return { hasDetention: 1, detentionAmount: roundMoney(parsed), detentionError: null };
}

function recordDetentionAudit(req, loadId, existing, values) {
  const prevOn = existing && Number(existing.detention) ? 1 : 0;
  const prevAmt = prevOn && existing.detention_amount != null ? roundMoney(existing.detention_amount) : null;
  const nextOn = values.hasDetention ? 1 : 0;
  const nextAmt = nextOn && values.detentionAmount != null ? roundMoney(values.detentionAmount) : null;
  if (prevOn === nextOn && prevAmt === nextAmt) return;
  const detail = nextOn ? `Detention $${nextAmt.toFixed(2)}` : 'Detention cleared';
  logAudit(req, existing ? 'Changed detention' : 'Set detention', 'load', loadId, detail);
}

// Shipper detention is billed to the customer. It is separate from driver detention and is not driver pay.
function readShipperDetention(body) {
  const on = flagValue(body && body.shipper_detention);
  if (!on) return { hasShipperDetention: 0, shipperDetentionAmount: null, shipperDetentionError: null };
  const raw = body.shipper_detention_amount;
  if (raw == null || String(raw).trim() === '') {
    return { hasShipperDetention: 1, shipperDetentionAmount: null, shipperDetentionError: 'Enter a shipper detention amount of 0.00 or more.' };
  }
  const parsed = parseFloat(String(raw).replace(/,/g, ''));
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { hasShipperDetention: 1, shipperDetentionAmount: null, shipperDetentionError: 'Shipper detention amount must be 0.00 or more.' };
  }
  return { hasShipperDetention: 1, shipperDetentionAmount: roundMoney(parsed), shipperDetentionError: null };
}

function preservedShipperDetention(existing) {
  const on = existing && Number(existing.shipper_detention) ? 1 : 0;
  const amount = on && existing.shipper_detention_amount != null ? roundMoney(existing.shipper_detention_amount) : null;
  return { hasShipperDetention: on, shipperDetentionAmount: amount, shipperDetentionError: null };
}

function recordShipperDetentionAudit(req, loadId, existing, values) {
  const prevOn = existing && Number(existing.shipper_detention) ? 1 : 0;
  const prevAmt = prevOn && existing.shipper_detention_amount != null ? roundMoney(existing.shipper_detention_amount) : null;
  const nextOn = values.hasShipperDetention ? 1 : 0;
  const nextAmt = nextOn && values.shipperDetentionAmount != null ? roundMoney(values.shipperDetentionAmount) : null;
  if (prevOn === nextOn && prevAmt === nextAmt) return;
  const detail = nextOn ? `Shipper detention $${nextAmt.toFixed(2)}` : 'Shipper detention cleared';
  logAudit(req, existing ? 'Changed shipper detention' : 'Set shipper detention', 'load', loadId, detail);
}

function assignmentChannelSelected(body) {
  const on = (value) => value === '1' || value === 'on';
  return on(body && body.send_assign_sms) || on(body && body.send_assign_email);
}

function projectNaming(customerName, rawProjectName) {
  const customer = String(customerName || '').trim();
  let projectName = String(rawProjectName || '').trim();
  const prefix = `${customer} - `;
  if (customer && projectName.toLowerCase().startsWith(prefix.toLowerCase())) {
    projectName = projectName.slice(prefix.length).trim();
  }
  const displayName = customer ? `${customer} - ${projectName}` : projectName;
  return { projectName, displayName };
}

function refreshProjectDisplayNames(customerId) {
  const customer = db.prepare('SELECT id, name FROM customers WHERE id = ?').get(customerId);
  if (!customer) return;
  const projects = db.prepare('SELECT id, project_name FROM projects WHERE customer_id = ?').all(customerId);
  const update = db.prepare('UPDATE projects SET display_name = ? WHERE id = ?');
  for (const project of projects) {
    const { displayName } = projectNaming(customer.name, project.project_name);
    update.run(displayName, project.id);
  }
}

function readCustomer(body, existing) {
  const text = (key) => bodyHas(body, key) ? String(body[key] || '').trim() : (existing ? (existing[key] || '') : '');
  const terms = text('terms') || 'Net 30';
  let status = existing ? (existing.status || 'active') : 'active';
  if (bodyHas(body, 'status')) status = body.status === 'inactive' ? 'inactive' : 'active';
  return {
    name: text('name'),
    address_line1: text('address_line1'),
    address_line2: text('address_line2'),
    poc_name: text('poc_name'),
    poc_phone: text('poc_phone'),
    poc_email: text('poc_email'),
    terms,
    status
  };
}

function readProject(body, customer, existing) {
  const naming = projectNaming(customer.name, bodyHas(body, 'project_name') ? body.project_name : (existing ? existing.project_name : ''));
  const defaultRate = bodyHas(body, 'default_rate') && String(body.default_rate).trim() !== ''
    ? parseFloat(body.default_rate)
    : (existing ? Number(existing.default_rate) : NaN);
  const hasFuel = bodyHas(body, 'has_fuel_surcharge') || !existing
    ? (flagValue(body.has_fuel_surcharge) ? 1 : 0)
    : (Number(existing.has_fuel_surcharge) ? 1 : 0);
  const hasDrive = bodyHas(body, 'has_drive_time') || !existing
    ? (flagValue(body.has_drive_time) ? 1 : 0)
    : (Number(existing.has_drive_time) ? 1 : 0);
  let driveAmount = bodyHas(body, 'default_drive_time_amount') ? parseFloat(body.default_drive_time_amount) : (existing ? Number(existing.default_drive_time_amount) : 0);
  if (!hasDrive || !Number.isFinite(driveAmount)) driveAmount = 0;
  let error = null;
  if (!naming.projectName) error = 'Project name is required';
  else if (!Number.isFinite(defaultRate)) error = 'Default rate is required';
  return {
    projectName: naming.projectName,
    displayName: naming.displayName,
    defaultRate: Number.isFinite(defaultRate) ? defaultRate : 0,
    hasFuel,
    hasDrive,
    driveAmount,
    payType: bodyHas(body, 'default_driver_pay_type')
      ? (body.default_driver_pay_type === 'flat' ? 'flat' : 'percentage')
      : (existing && existing.default_driver_pay_type === 'flat' ? 'flat' : 'percentage'),
    flatRate: bodyHas(body, 'default_driver_flat_rate') && String(body.default_driver_flat_rate).trim() !== ''
      ? (Number.isFinite(parseFloat(body.default_driver_flat_rate)) ? parseFloat(body.default_driver_flat_rate) : 0)
      : (existing ? (Number(existing.default_driver_flat_rate) || 0) : 0),
    totalLoadPay: bodyHas(body, 'default_total_load_pay')
      ? parseOptionalMoney(body.default_total_load_pay)
      : (existing ? parseOptionalMoney(existing.default_total_load_pay) : null),
    status: bodyHas(body, 'status') ? (body.status === 'inactive' ? 'inactive' : 'active') : (existing ? (existing.status || 'active') : 'active'),
    ...customerInvoice.parseBillingFromBody(body, existing),
    error
  };
}

function activeProjects() {
  return db.prepare(`
    SELECT p.*, c.name AS customer_name
    FROM projects p
    JOIN customers c ON c.id = p.customer_id
    WHERE p.status = 'active' AND c.status = 'active'
    ORDER BY p.display_name
  `).all();
}

function loadFormData(user, load) {
  let drivers = [];
  if (user.role === 'admin') {
    drivers = db.prepare("SELECT id, name, status, pay_percentage FROM users WHERE role = 'driver' AND (status IS NULL OR status = 'active') ORDER BY name").all();
    if (load && load.driver_id && !drivers.some((driver) => String(driver.id) === String(load.driver_id))) {
      const current = db.prepare("SELECT id, name, status, pay_percentage FROM users WHERE id = ? AND role = 'driver'").get(load.driver_id);
      if (current) drivers.unshift(current);
    }
  }
  const trucks = equipment.loadPowerUnits(db, load);
  // Admin only: full fuel-rate history so the form can look up the rate for the Load Date's week.
  let fuelRates = [];
  let latestFuel = null;
  if (user.role === 'admin') {
    fuelRates = validFuelRates().map((row) => ({
      id: row.id,
      effective_date: row.effective_date,
      central_atlantic_rate: row.central_atlantic_rate,
      surcharge_percent: row.surcharge_percent
    }));
    latestFuel = fuelRates[0] || null;
  }
  return { drivers, projects: activeProjects(), trucks, latestFuel, fuelRates };
}

function submittedLoadGaps(load, hasFile) {
  const gaps = [];
  if (!load.driver_id) gaps.push('Contractor');
  if (!load.truck_id) gaps.push('Truck');
  if (!load.project_id) gaps.push('Shipper / Project');
  if (!load.load_date) gaps.push('Load Date');
  if (!String(load.ticket_number || '').trim()) gaps.push('Ticket #');
  const flatPay = load.driver_pay_type === 'flat';
  if (!flatPay && (load.weight_quantity == null || Number(load.weight_quantity) <= 0)) gaps.push('Qty/Wet Ton');
  if (!flatPay && (load.rate == null || Number(load.rate) <= 0)) gaps.push('Rate');
  if (!hasFile) gaps.push('Load Ticket/BOL file');
  return gaps;
}

app.locals.submittedLoadGaps = submittedLoadGaps;

function resolveLoadEntry(req, existing) {
  const isAdmin = req.session.user.role === 'admin';
  const action = req.body.action || 'submit';
  if (!isAdmin) {
    const editingSubmitted = !!(existing && existing.status === 'submitted');
    let auditAction = action === 'draft' ? 'Saved draft' : 'Submitted';
    let auditDetail = action === 'draft' ? 'Contractor saved a draft' : 'Submitted by Contractor';
    if (editingSubmitted && action !== 'draft') {
      auditAction = 'Edited';
      auditDetail = 'Contractor edited the submitted load (still pending approval)';
    } else if (editingSubmitted) {
      auditDetail = 'Contractor moved the submitted load back to Draft';
    }
    return {
      status: action === 'draft' ? 'draft' : 'submitted',
      entryMode: existing && existing.entry_mode ? existing.entry_mode : 'driver',
      createdByRole: existing && existing.created_by_role ? existing.created_by_role : 'driver',
      approveNow: false,
      auditAction,
      auditDetail
    };
  }
  if (action === 'save') {
    return {
      status: existing ? existing.status : 'draft',
      entryMode: existing && existing.entry_mode ? existing.entry_mode : 'entered',
      createdByRole: existing && existing.created_by_role ? existing.created_by_role : 'admin',
      approveNow: false,
      auditAction: 'Edited',
      auditDetail: 'Admin edited the load'
    };
  }
  if (action === 'draft') {
    return {
      status: 'draft',
      entryMode: 'assigned',
      createdByRole: 'admin',
      approveNow: false,
      auditAction: 'Assigned to Contractor',
      auditDetail: `Assigned to Contractor by ${actorName(req)}`
    };
  }
  if (action === 'approve') {
    return {
      status: 'approved',
      entryMode: 'entered',
      createdByRole: existing && existing.created_by_role ? existing.created_by_role : 'admin',
      approveNow: true,
      auditAction: 'Submitted and approved',
      auditDetail: `Entered by Admin for Contractor by ${actorName(req)}`
    };
  }
  return {
    status: 'submitted',
    entryMode: 'entered',
    createdByRole: existing && existing.created_by_role ? existing.created_by_role : 'admin',
    approveNow: false,
    auditAction: 'Entered for Contractor',
    auditDetail: `Entered by Admin for Contractor by ${actorName(req)}`
  };
}

const loadQuery = `
  SELECT l.*, u.name as driver_name, u.pay_percentage,
         e.number as truck_number, e.type as truck_type, e.make as truck_make, e.model as truck_model,
         p.display_name as project_display, p.project_name as project_short_name,
         p.customer_id as project_customer_id,
         c.name as customer_name, c.address_line1, c.address_line2,
         c.poc_name, c.poc_phone, c.poc_email, c.terms
  FROM loads l
  LEFT JOIN users u ON l.driver_id = u.id
  LEFT JOIN equipment e ON l.truck_id = e.id
  LEFT JOIN projects p ON l.project_id = p.id
  LEFT JOIN customers c ON c.id = p.customer_id
`;

// Newest load date first; NULL or blank dates last. Same date falls back to newer id.
const loadDateOrderSql = " ORDER BY (l.load_date IS NULL OR l.load_date = ''), l.load_date DESC, l.id DESC";

// Routes
function blankToNull(value) {
  const text = String(value || '').trim();
  return text || null;
}

function pushAlert(alerts, level, category, name, detail, href) {
  if (level === 'red' || level === 'yellow') {
    alerts.push({ level, category, name, detail, href });
  }
}

function rankLevel(level) {
  if (level === 'red') return 0;
  if (level === 'yellow') return 1;
  return 2;
}

function assessLoad(load, hasFile) {
  let level = 'green';
  const notes = [];
  const bump = (next, note) => {
    if (rankLevel(next) < rankLevel(level)) level = next;
    notes.push(note);
  };
  if (load.status === 'submitted') bump('yellow', loadStatusLabel(load.status, load.settlement_status, load));
  if (!hasFile && !load.ticket_number) bump('red', 'Missing ticket number and ticket file');
  else if (!hasFile) bump('yellow', 'Missing ticket file');
  else if (!load.ticket_number) bump('yellow', 'Missing ticket number');
  const rateMissing = load.driver_pay_type !== 'flat' && (load.rate == null || Number(load.rate) === 0);
  if (rateMissing && load.status !== 'draft') {
    bump(load.status === 'approved' ? 'red' : 'yellow', 'Rate not set');
  }
  return { level, detail: notes.length ? notes.join(' · ') : 'Active' };
}

function assessEquipment(item) {
  let level = 'green';
  const notes = [];
  const bump = (next, note) => {
    if (rankLevel(next) < rankLevel(level)) level = next;
    notes.push(note);
  };
  if (item.status === 'inactive') notes.push(equipment.equipmentStatusLabel(item));
  if (item.maintenance_status === 'out_of_service') bump('red', 'Out of service');
  else if (item.maintenance_status === 'maintenance') bump('yellow', 'In maintenance');
  if (item.registration_expiration) {
    const registrationLevel = getStatusClass(item.registration_expiration);
    if (registrationLevel === 'green') notes.push(`Registration active · ${item.registration_expiration}`);
    else bump(registrationLevel, `Registration ${getStatusText(item.registration_expiration).toLowerCase()} · ${item.registration_expiration}`);
  }
  if (item.inspection_expiration) {
    const inspectionLevel = getStatusClass(item.inspection_expiration);
    if (inspectionLevel === 'green') notes.push(`Inspection active · ${item.inspection_expiration}`);
    else bump(inspectionLevel, `Inspection ${getStatusText(item.inspection_expiration).toLowerCase()} · ${item.inspection_expiration}`);
  }
  if (!notes.length) notes.push('Active');
  return { level, detail: notes.join(' · ') };
}

function collectDriverLevels(driverId, hrefs) {
  const links = hrefs || {};
  const levels = [];
  const docs = db.prepare('SELECT * FROM driver_documents WHERE driver_id = ?').all(driverId);
  [['cdl', 'CDL License'], ['medical_card', 'Medical Card']].forEach(([kind, label]) => {
    const doc = docs.find((item) => item.doc_type === kind);
    const exp = doc ? doc.expiration_date : null;
    levels.push({
      level: getStatusClass(exp),
      name: label,
      detail: `${getStatusText(exp)}${exp ? ' · ' + exp : ''}`,
      href: links.docHref || ''
    });
  });

  if (links.documentsOnly) {
    levels.sort((a, b) => rankLevel(a.level) - rankLevel(b.level) || a.name.localeCompare(b.name));
    return levels;
  }

  // Keep this off the name `equipment`. That identifier is the ./lib/equipment module,
  // and shadowing it makes equipmentTypeLabel throw when a driver has assigned units.
  const assignedUnits = equipmentSort.sortEquipmentByNumber(db.prepare(`
    SELECT DISTINCT e.*
    FROM loads l
    JOIN equipment e ON e.id = l.truck_id
    WHERE l.driver_id = ?
  `).all(driverId));
  assignedUnits.forEach((item) => {
    const assessed = assessEquipment(item);
    const label = `${equipment.equipmentTypeLabel(item.type)} ${item.number || ''}`.trim();
    levels.push({
      level: assessed.level,
      name: label,
      detail: `Equipment · ${assessed.detail}`,
      href: links.equipHref || ''
    });
  });

  const loads = db.prepare(loadQuery + ' WHERE l.driver_id = ? ORDER BY l.load_date DESC, l.id DESC').all(driverId);
  const docMap = {};
  db.prepare('SELECT load_id, COUNT(*) AS n FROM documents GROUP BY load_id').all().forEach((row) => {
    docMap[row.load_id] = row.n;
  });
  loads.forEach((load) => {
    const assessed = assessLoad(load, (docMap[load.id] || 0) > 0);
    levels.push({
      level: assessed.level,
      name: load.ticket_number || `Load #${load.id}`,
      detail: `Load · ${assessed.detail}`,
      href: links.loadHref || ''
    });
  });

  levels.sort((a, b) => rankLevel(a.level) - rankLevel(b.level) || a.name.localeCompare(b.name));
  return levels;
}

function driverDocumentFlags(driver, docs, href) {
  return [['cdl', 'CDL License'], ['medical_card', 'Medical Card']].map(([kind, label]) => {
    const doc = (docs || []).find((item) => item.doc_type === kind);
    const exp = doc ? doc.expiration_date : null;
    return {
      level: getStatusClass(exp),
      category: 'Contractor Document',
      name: `${driver.name || driver.email} — ${label}`,
      detail: `${getStatusText(exp)}${exp ? ' · ' + exp : ''}`,
      href: href || ''
    };
  });
}

function equipmentComplianceFlags(item) {
  const label = `${equipment.equipmentTypeLabel(item.type)} ${item.number || ''}`.trim();
  const href = '/equipment';
  const flags = [];
  if (item.maintenance_status === 'out_of_service') {
    flags.push({ level: 'red', category: 'Equipment', name: label, detail: 'Out of service', href });
  } else if (item.maintenance_status === 'maintenance') {
    flags.push({ level: 'yellow', category: 'Equipment', name: label, detail: 'In maintenance', href });
  }
  // A registration or inspection date is flagged only when one is stored.
  // Missing dates are not alerts. Unit number does not change that.
  if (item.registration_expiration) {
    flags.push({
      level: getStatusClass(item.registration_expiration),
      category: 'Equipment',
      name: `${label} registration`,
      detail: `${getStatusText(item.registration_expiration)} · ${item.registration_expiration}`,
      href
    });
  }
  if (item.inspection_expiration) {
    flags.push({
      level: getStatusClass(item.inspection_expiration),
      category: 'Equipment',
      name: `${label} inspection`,
      detail: `${getStatusText(item.inspection_expiration)} · ${item.inspection_expiration}`,
      href
    });
  }
  return flags;
}

function collectAlerts(user) {
  const alerts = [];
  const drivers = user.role === 'admin'
    ? db.prepare("SELECT id, name, email FROM users WHERE role = 'driver' AND (status IS NULL OR status = 'active') ORDER BY name").all()
    : db.prepare('SELECT id, name, email FROM users WHERE id = ?').all(user.id);
  const docsFor = db.prepare('SELECT * FROM driver_documents WHERE driver_id = ?');
  drivers.forEach((driver) => {
    const docs = docsFor.all(driver.id);
    const href = user.role === 'admin' ? `/drivers/${driver.id}` : '/profile';
    driverDocumentFlags(driver, docs, href).forEach((flag) => {
      pushAlert(alerts, flag.level, flag.category, flag.name, flag.detail, flag.href);
    });
  });

  if (user.role === 'admin') {
    db.prepare(`
      SELECT r.email, u.id AS user_id, u.name, u.role
      FROM password_reset_requests r
      LEFT JOIN users u ON u.id = r.user_id
      WHERE r.status = 'pending'
      ORDER BY r.id DESC
    `).all().forEach((request) => {
      const who = request.name || request.email || 'Contractor';
      const href = request.role === 'driver' && request.user_id ? `/drivers/${request.user_id}` : '/drivers';
      pushAlert(alerts, 'red', 'Password Reset', who, 'Requested a password reset. Email could not be sent.', href);
    });
    db.prepare('SELECT * FROM compliance_items ORDER BY name').all().forEach((item) => {
      pushAlert(
        alerts,
        getStatusClass(item.expiration_date),
        'Compliance',
        item.name,
        `${getStatusText(item.expiration_date)}${item.expiration_date ? ' · ' + item.expiration_date : ''}`,
        '/compliance'
      );
    });
    equipmentSort.sortEquipment(db.prepare('SELECT * FROM equipment').all(), 'type').forEach((item) => {
      equipmentComplianceFlags(item).forEach((flag) => {
        pushAlert(alerts, flag.level, flag.category, flag.name, flag.detail, flag.href);
      });
    });
  }

  const loads = user.role === 'admin'
    ? db.prepare(loadQuery + loadDateOrderSql).all()
    : db.prepare(loadQuery + ' WHERE l.driver_id = ?' + loadDateOrderSql).all(user.id);
  const docMap = {};
  db.prepare('SELECT load_id, COUNT(*) AS n FROM documents GROUP BY load_id').all().forEach((row) => {
    docMap[row.load_id] = row.n;
  });
  loads.forEach((load) => {
    const href = `/loads/${load.id}`;
    const who = load.driver_name || 'Unassigned';
    const name = `Load #${load.id} (${who})`;
    const note = String(load.review_notes || load.missing_info_note || '').trim();
    const flagged = load.review_status === 'flagged_missing_info' || String(load.missing_info_note || '').trim();
    const acceptedAsIs = isAcceptedAsIs(load);
    if (user.role === 'admin' && flagged && !acceptedAsIs) {
      pushAlert(alerts, 'red', 'Load', name, `Missing info flag: ${note || 'Missing information'}`, href);
    }
    if (user.role === 'admin' && load.review_decision === 'rejected') {
      const why = String(load.review_decision_reason || '').trim();
      pushAlert(alerts, 'red', 'Load', name, why ? `Rejected: ${why}` : 'Rejected', href);
    }
    if (load.status === 'draft') return;
    // Accepted as-is (Approved for Settlement, or Accept): no computed missing-info alerts.
    if (acceptedAsIs) return;
    const hasFile = (docMap[load.id] || 0) > 0;
    if (user.role === 'admin' && load.status === 'submitted') {
      const gaps = submittedLoadGaps(load, hasFile);
      if (gaps.length) {
        const onlyTruck = gaps.length === 1 && gaps[0] === 'Truck';
        pushAlert(alerts, onlyTruck ? 'yellow' : 'red', 'Load', name, `Submitted load missing: ${gaps.join(', ')}`, href);
      } else {
        pushAlert(alerts, 'yellow', 'Load', name, loadStatusLabel(load.status, load.settlement_status, load), href);
      }
      return;
    }
    const title = load.ticket_number || name;
    if (!hasFile && !load.ticket_number) {
      pushAlert(alerts, 'red', 'Load', title, 'Missing ticket number and ticket file', href);
    } else if (!hasFile) {
      pushAlert(alerts, 'yellow', 'Load', title, 'Missing ticket file', href);
    } else if (!load.ticket_number) {
      pushAlert(alerts, 'yellow', 'Load', title, 'Missing ticket number', href);
    }
    const rateMissing = load.driver_pay_type !== 'flat' && (load.rate == null || Number(load.rate) === 0);
    if (rateMissing && load.status !== 'draft') {
      pushAlert(alerts, load.status === 'approved' ? 'red' : 'yellow', 'Load', title, 'Rate not set', href);
    }
  });

  alerts.sort((a, b) => {
    if (a.level !== b.level) return a.level === 'red' ? -1 : 1;
    return a.category.localeCompare(b.category) || a.name.localeCompare(b.name);
  });
  return {
    alerts,
    redCount: alerts.filter((item) => item.level === 'red').length,
    yellowCount: alerts.filter((item) => item.level === 'yellow').length
  };
}

function renderDashboard(req, res) {
  if (!req.session.user) return res.render('login');
  if (req.session.user.must_change_password) return res.redirect('/change-password');
  if (req.session.user.role === 'driver') {
    const levels = collectDriverLevels(req.session.user.id, { docHref: '/profile', documentsOnly: true });
    const grouped = driverWeekGroups(req.session.user.id);
    return res.render('dashboard', {
      user: req.session.user,
      levels,
      redCount: levels.filter((item) => item.level === 'red').length,
      yellowCount: levels.filter((item) => item.level === 'yellow').length,
      greenCount: levels.filter((item) => item.level === 'green').length,
      weekGroups: grouped.weeks,
      undatedLoads: grouped.undated,
      assignedLoads: driverAssignedDraftLoads(req.session.user.id),
      rejectedLoads: driverRejectedLoads(req.session.user.id)
    });
  }
  const attention = collectAlerts(req.session.user);
  res.render('dashboard', {
    user: req.session.user,
    ...attention,
    complianceTiles: complianceTiles.buildComplianceTiles(attention.alerts)
  });
}

app.get('/', renderDashboard);
app.get('/dashboard', renderDashboard);

app.get('/login', (req, res) => {
  if (req.session.user) return res.redirect('/');
  res.render('login');
});

app.post('/login', (req, res) => {
  const email = loginEmail(req.body.email || '');
  const password = (req.body.password || '').trim();
  const user = db.prepare('SELECT * FROM users WHERE LOWER(TRIM(email)) = LOWER(TRIM(?))').get(email);
  if (user && password && bcrypt.compareSync(password, user.password)) {
    req.session.user = {
      id: user.id,
      email: user.email,
      role: user.role,
      name: user.name,
      must_change_password: user.must_change_password
    };
    if (user.must_change_password) {
      return res.redirect('/change-password');
    }
    res.redirect('/');
  } else {
    res.render('login', { error: 'Invalid credentials' });
  }
});

app.get('/logout', (req, res) => {
  req.session.destroy(() => {
    res.redirect('/');
  });
});

// Middleware to require login and handle forced password change
function requireAuth(req, res, next) {
  if (!req.session.user) return res.redirect('/');
  if (req.session.user.must_change_password && req.path !== '/change-password') {
    return res.redirect('/change-password');
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.session.user) return res.redirect('/');
  if (req.session.user.must_change_password && req.path !== '/change-password') {
    return res.redirect('/change-password');
  }
  if (req.session.user.role !== 'admin') return res.redirect('/');
  next();
}

app.get('/change-password', requireAuth, (req, res) => {
  res.render('change-password', { user: req.session.user, error: '' });
});

app.post('/change-password', requireAuth, (req, res) => {
  const password = String(req.body.new_password || '');
  const confirm = String(req.body.confirm_password || '');
  const renderForm = (error) => res.status(400).render('change-password', { user: req.session.user, error });
  if (password.length < 6) return renderForm('Password must be at least 6 characters.');
  if (password !== confirm) return renderForm('New password and confirmation do not match.');
  applyPassword(req.session.user.id, password, false);
  forgetTempPassword(req, req.session.user.id);
  req.session.user.must_change_password = 0;
  res.redirect('/');
});

app.get('/forgot-password', (req, res) => {
  if (req.session.user) return res.redirect('/');
  res.render('forgot-password', { sent: false, error: '', message: '' });
});

app.post('/forgot-password', async (req, res) => {
  const email = loginEmail(req.body.email || '');
  const renderResult = (result) => res.render('forgot-password', {
    sent: !result.limited,
    error: result.limited ? result.message : '',
    message: result.limited ? '' : result.message
  });
  try {
    const result = await accountSecurity.requestPasswordReset({
      db,
      email,
      ip: clientIp(req),
      now: Date.now(),
      sendLink: async ({ to, name, token }) => {
        if (!smtpConfigured()) return { sent: false };
        const link = `${String(process.env.APP_URL || APP_URL).replace(/\/$/, '')}/reset-password/${token}`;
        const text = resetLinkMessage({ name }, link);
        const delivery = await deliverWelcomeEmail({
          to,
          subject: 'DT1 Logistics password reset',
          text,
          html: messageHtml(text)
        });
        return { sent: !!delivery.sent };
      }
    });
    if (result.emailFailed) {
      const detail = result.error && result.error.message ? `: ${result.error.message}` : '';
      console.error(`Password reset email failed; account unchanged${detail}`);
    }
    return renderResult(result);
  } catch (err) {
    console.error('Password reset failed:', err.message);
    return renderResult({ limited: false, message: accountSecurity.GENERIC_MESSAGE });
  }
});

app.get('/reset-password/:token', (req, res) => {
  const peek = accountSecurity.peekResetToken(db, req.params.token, Date.now());
  res.render('reset-password', {
    valid: peek.ok,
    error: peek.ok ? '' : peek.error,
    email: peek.email || '',
    token: req.params.token
  });
});

app.post('/reset-password/:token', (req, res) => {
  const password = String(req.body.new_password || '');
  const confirm = String(req.body.confirm_password || '');
  const peek = accountSecurity.peekResetToken(db, req.params.token, Date.now());
  const renderForm = (status, valid, error, email) => res.status(status).render('reset-password', {
    valid,
    error,
    email: email || '',
    token: req.params.token
  });
  if (!peek.ok) return renderForm(400, false, peek.error, '');
  if (password.length < 6) return renderForm(400, true, 'Password must be at least 6 characters.', peek.email);
  if (password !== confirm) return renderForm(400, true, 'New password and confirmation do not match.', peek.email);
  const result = accountSecurity.consumePasswordReset({
    db,
    token: req.params.token,
    password,
    now: Date.now()
  });
  if (!result.ok) return renderForm(400, false, result.error, '');
  clearPasswordRequests(result.userId);
  res.render('login', { message: 'Password updated. Sign in with your new password.' });
});

function renderUsers(req, res, status, error) {
  const users = db.prepare(`
    SELECT id, email, name, role, status, must_change_password
    FROM users
    ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, name, email
  `).all();
  let notice = null;
  if (req.session.userTempNotice) {
    notice = req.session.userTempNotice;
    delete req.session.userTempNotice;
  }
  res.status(status).render('users', {
    user: req.session.user,
    users,
    error: error || '',
    notice
  });
}

app.get('/users', requireAdmin, (req, res) => {
  renderUsers(req, res, 200, '');
});

app.post('/users/:id/temp-password', requireAdmin, (req, res) => {
  const target = db.prepare('SELECT id, email, name FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.redirect('/users');
  let password = String(req.body.temp_password || '').trim();
  if (!password) password = accountSecurity.generatePassword();
  if (password.length < 6) return renderUsers(req, res, 400, 'Password must be at least 6 characters.');
  applyPassword(target.id, password, true);
  rememberTempPassword(req, target.id, password);
  logAudit(req, 'Set temporary password', 'user', target.id, `Temporary password set for ${target.email}. Must change at next login.`);
  req.session.userTempNotice = {
    userId: target.id,
    email: target.email,
    name: target.name || target.email,
    password
  };
  res.redirect('/users');
});

function clearPasswordRequests(userId) {
  db.prepare("UPDATE password_reset_requests SET status = 'cleared' WHERE user_id = ? AND status = 'pending'").run(userId);
}

function randomPassword() {
  return accountSecurity.generatePassword();
}

function rememberTempPassword(req, userId, password) {
  if (!req.session) return;
  if (!req.session.tempPasswords) req.session.tempPasswords = {};
  req.session.tempPasswords[String(userId)] = password;
}

function recalledTempPassword(req, userId) {
  const bag = (req.session && req.session.tempPasswords) || {};
  return String(bag[String(userId)] || '');
}

function forgetTempPassword(req, userId) {
  if (!req.session || !req.session.tempPasswords) return;
  delete req.session.tempPasswords[String(userId)];
}

function passwordMatches(plain, hash) {
  if (!plain || !hash) return false;
  try {
    return bcrypt.compareSync(plain, hash);
  } catch (err) {
    return false;
  }
}

function matchingTempPassword(req, user) {
  if (!user) return '';
  const recalled = recalledTempPassword(req, user.id);
  if (recalled) {
    if (passwordMatches(recalled, user.password)) return recalled;
    forgetTempPassword(req, user.id);
  }
  const legacy = accountSecurity.revealableTempPassword(user.temp_password);
  if (!legacy) return '';
  if (!passwordMatches(legacy, user.password)) {
    db.prepare('UPDATE users SET temp_password = NULL WHERE id = ?').run(user.id);
    user.temp_password = null;
    return '';
  }
  rememberTempPassword(req, user.id, legacy);
  const sealed = accountSecurity.sealFromHash(user.password);
  db.prepare('UPDATE users SET temp_password = ? WHERE id = ?').run(sealed, user.id);
  user.temp_password = sealed;
  return legacy;
}

function applyPassword(userId, password, mustChange) {
  accountSecurity.setUserPassword(db, userId, password, mustChange, Date.now());
  clearPasswordRequests(userId);
}

function resetLinkMessage(user, link) {
  return [
    `Hi ${user.name || 'there'},`,
    'A password reset was requested for your DT1 Logistics account.',
    'Open this link to choose a new password. It expires in one hour and works only once:',
    link,
    'If you did not request this, ignore this email. Your password has not been changed.'
  ].join('\n');
}

function passwordResetMessage(user, tempPassword) {
  return [
    `Hi ${user.name || 'there'},`,
    'Your DT1 Logistics password was reset.',
    `App: ${APP_URL}`,
    `Login: ${user.email}`,
    `Temporary password: ${tempPassword}`,
    'You will be asked to choose a new password when you sign in.'
  ].join('\n');
}

function passwordShareLinks(driver, tempPassword) {
  const message = passwordResetMessage(driver, tempPassword);
  return {
    mailto: `mailto:${encodeURIComponent(driver.email || '')}?subject=${encodeURIComponent('DT1 Logistics password reset')}&body=${encodeURIComponent(message)}`,
    smsHref: smsHref(driver.phone, message)
  };
}

function complianceSummary(levels) {
  let worst = 'green';
  (levels || []).forEach((item) => {
    if (rankLevel(item.level) < rankLevel(worst)) worst = item.level;
  });
  const labels = { red: 'Needs attention', yellow: 'Expiring soon', green: 'Compliant' };
  return { level: worst, label: labels[worst] || 'Compliant' };
}

// Shippers and projects (admin). The `customers` table and `customer_id` column stay as-is.
app.get('/shippers', requireAdmin, (req, res) => {
  const customers = db.prepare('SELECT * FROM customers ORDER BY name').all();
  const projects = db.prepare('SELECT * FROM projects ORDER BY display_name').all();
  const projectsByCustomer = {};
  projects.forEach((project) => {
    if (!projectsByCustomer[project.customer_id]) projectsByCustomer[project.customer_id] = [];
    projectsByCustomer[project.customer_id].push(project);
  });
  res.render('customers', { user: req.session.user, customers, projectsByCustomer });
});

app.get('/shippers/new', requireAdmin, (req, res) => {
  res.render('customer-form', { user: req.session.user, customer: { terms: 'Net 30', status: 'active' } });
});

app.post(['/shippers', '/customers'], requireAdmin, (req, res) => {
  const customer = readCustomer(req.body);
  if (!customer.name) {
    return res.status(400).render('customer-form', { user: req.session.user, customer, error: 'Shipper name is required' });
  }
  const result = db.prepare(`
    INSERT INTO customers (name, address_line1, address_line2, poc_name, poc_phone, poc_email, terms, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(customer.name, customer.address_line1, customer.address_line2, customer.poc_name, customer.poc_phone, customer.poc_email, customer.terms, customer.status);
  res.redirect('/shippers/' + result.lastInsertRowid);
});

app.get('/shippers/:id', requireAdmin, (req, res) => {
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!customer) return res.redirect('/shippers');
  const projects = db.prepare('SELECT * FROM projects WHERE customer_id = ? ORDER BY project_name').all(customer.id);
  res.render('customer-detail', { user: req.session.user, customer, projects });
});

app.get('/shippers/:id/edit', requireAdmin, (req, res) => {
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!customer) return res.redirect('/shippers');
  res.render('customer-form', { user: req.session.user, customer });
});

app.post(['/shippers/:id', '/customers/:id'], requireAdmin, (req, res) => {
  const existing = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!existing) return res.redirect('/shippers');
  const customer = { ...readCustomer(req.body, existing), id: existing.id };
  if (!customer.name) {
    return res.status(400).render('customer-form', { user: req.session.user, customer, error: 'Shipper name is required' });
  }
  db.prepare(`
    UPDATE customers
    SET name = ?, address_line1 = ?, address_line2 = ?, poc_name = ?, poc_phone = ?, poc_email = ?, terms = ?, status = ?
    WHERE id = ?
  `).run(customer.name, customer.address_line1, customer.address_line2, customer.poc_name, customer.poc_phone, customer.poc_email, customer.terms, customer.status, existing.id);
  refreshProjectDisplayNames(existing.id);
  res.redirect('/shippers/' + existing.id);
});

app.post(['/shippers/:id/projects', '/customers/:id/projects'], requireAdmin, (req, res) => {
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!customer) return res.redirect('/shippers');
  const parsed = readProject(req.body, customer);
  const projects = db.prepare('SELECT * FROM projects WHERE customer_id = ? ORDER BY project_name').all(customer.id);
  if (parsed.error) {
    return res.status(400).render('customer-detail', {
      user: req.session.user,
      customer,
      projects,
      error: parsed.error,
      draft: req.body
    });
  }
  db.prepare(`
    INSERT INTO projects (
      customer_id, project_name, display_name, default_rate, has_fuel_surcharge,
      has_drive_time, default_drive_time_amount, default_driver_pay_type, default_driver_flat_rate,
      default_total_load_pay, status, invoice_min_qty, invoice_billing_mode
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(customer.id, parsed.projectName, parsed.displayName, parsed.defaultRate, parsed.hasFuel, parsed.hasDrive, parsed.driveAmount, parsed.payType, parsed.flatRate, parsed.totalLoadPay, parsed.status, parsed.invoice_min_qty, parsed.invoice_billing_mode);
  res.redirect('/shippers/' + customer.id);
});

// Bookmarks of the old shipper URLs. POST still uses the handlers above.
app.get(['/customers/new', '/customers/:id/edit', '/customers/:id', '/customers'], (req, res) => {
  const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  res.redirect(302, req.path.replace(/^\/customers(?=\/|$)/, '/shippers') + query);
});

app.get('/projects', requireAdmin, (req, res) => {
  const projects = db.prepare(`
    SELECT p.*, c.name as customer_name
    FROM projects p
    JOIN customers c ON c.id = p.customer_id
    ORDER BY c.name, p.project_name
  `).all();
  res.render('projects', { user: req.session.user, projects });
});

app.get('/projects/new', requireAdmin, (req, res) => {
  const customers = db.prepare("SELECT id, name FROM customers WHERE status = 'active' ORDER BY name").all();
  const project = { customer_id: req.query.customer_id || '', default_rate: '', status: 'active' };
  res.render('project-form', { user: req.session.user, project, customers });
});

app.post('/projects', requireAdmin, (req, res) => {
  const customers = db.prepare("SELECT id, name FROM customers WHERE status = 'active' ORDER BY name").all();
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.body.customer_id);
  if (!customer) {
    return res.status(400).render('project-form', {
      user: req.session.user,
      project: req.body,
      customers,
      error: 'Select a shipper'
    });
  }
  const parsed = readProject(req.body, customer);
  if (parsed.error) {
    return res.status(400).render('project-form', {
      user: req.session.user,
      project: { ...req.body, customer_id: customer.id },
      customers,
      error: parsed.error
    });
  }
  db.prepare(`
    INSERT INTO projects (
      customer_id, project_name, display_name, default_rate, has_fuel_surcharge,
      has_drive_time, default_drive_time_amount, default_driver_pay_type, default_driver_flat_rate,
      default_total_load_pay, status, invoice_min_qty, invoice_billing_mode
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(customer.id, parsed.projectName, parsed.displayName, parsed.defaultRate, parsed.hasFuel, parsed.hasDrive, parsed.driveAmount, parsed.payType, parsed.flatRate, parsed.totalLoadPay, parsed.status, parsed.invoice_min_qty, parsed.invoice_billing_mode);
  res.redirect('/shippers/' + customer.id);
});

app.get('/projects/:id/edit', requireAdmin, (req, res) => {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.id);
  if (!project) return res.redirect('/projects');
  const customers = db.prepare('SELECT id, name FROM customers ORDER BY name').all();
  res.render('project-form', { user: req.session.user, project, customers });
});

app.post('/projects/:id', requireAdmin, (req, res) => {
  const existing = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.id);
  if (!existing) return res.redirect('/projects');
  const customers = db.prepare('SELECT id, name FROM customers ORDER BY name').all();
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.body.customer_id || existing.customer_id);
  if (!customer) {
    return res.status(400).render('project-form', {
      user: req.session.user,
      project: { ...existing, ...req.body },
      customers,
      error: 'Select a shipper'
    });
  }
  const parsed = readProject(req.body, customer, existing);
  if (parsed.error) {
    return res.status(400).render('project-form', {
      user: req.session.user,
      project: { ...existing, ...req.body, id: existing.id },
      customers,
      error: parsed.error
    });
  }
  db.prepare(`
    UPDATE projects
    SET customer_id = ?, project_name = ?, display_name = ?, default_rate = ?,
        has_fuel_surcharge = ?, has_drive_time = ?, default_drive_time_amount = ?,
        default_driver_pay_type = ?, default_driver_flat_rate = ?, default_total_load_pay = ?, status = ?,
        invoice_min_qty = ?, invoice_billing_mode = ?
    WHERE id = ?
  `).run(customer.id, parsed.projectName, parsed.displayName, parsed.defaultRate, parsed.hasFuel, parsed.hasDrive, parsed.driveAmount, parsed.payType, parsed.flatRate, parsed.totalLoadPay, parsed.status, parsed.invoice_min_qty, parsed.invoice_billing_mode, existing.id);
  res.redirect('/shippers/' + customer.id);
});

// Loads routes
function ticketRows(loadId) {
  return db.prepare('SELECT id, load_id, filename, original_name, category FROM documents WHERE load_id = ? ORDER BY id').all(loadId);
}

function attachTickets(loads) {
  const files = db.prepare('SELECT id, load_id, filename, original_name FROM documents ORDER BY id').all();
  const byLoad = {};
  files.forEach((file) => {
    if (!byLoad[file.load_id]) byLoad[file.load_id] = [];
    byLoad[file.load_id].push(file);
  });
  loads.forEach((load) => {
    load.tickets = byLoad[load.id] || [];
  });
  return loads;
}

function canViewLoad(req, load) {
  if (!req.session.user || !load) return false;
  if (req.session.user.role === 'admin') return true;
  return String(load.driver_id) === String(req.session.user.id);
}

// Receipt files: admin can see every row; a driver can see only a receipt they uploaded.
// A receipt with no uploader is admin-only.
function canViewReceipt(user, receipt) {
  if (!user || !receipt) return false;
  if (user.role === 'admin') return true;
  if (receipt.uploaded_by == null || receipt.uploaded_by === '') return false;
  return String(receipt.uploaded_by) === String(user.id);
}

function fileContentType(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  const types = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.pdf': 'application/pdf',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  };
  return types[ext] || 'application/octet-stream';
}

function safeDownloadName(name) {
  return String(name || 'ticket').replace(/[\r\n"]/g, '') || 'ticket';
}

function storedTicketPath(file) {
  if (!file || !file.filename) return null;
  const root = path.resolve(uploadDir);
  const full = path.resolve(root, path.basename(file.filename));
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  return full;
}

function sendStoredUpload(req, res, file) {
  if (!file || !file.filename) return res.status(404).send('Not found');
  const name = file.original_name || file.filename;
  const download = req.query.download === '1' || ticketFileKind(name) === 'file';
  res.setHeader('Content-Type', fileContentType(name));
  res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${safeDownloadName(name)}"`);
  const full = storedTicketPath(file);
  if (full && fs.existsSync(full)) return res.sendFile(full);
  if (file.file_blob) return res.send(Buffer.isBuffer(file.file_blob) ? file.file_blob : Buffer.from(file.file_blob));
  return res.status(404).send('Not found');
}

// Old /uploads/<filename> bookmarks: map the name to its record and apply the same
// ownership checks as the official file routes. Unresolved names are 404.
app.get('/uploads/:filename', requireAuth, (req, res) => {
  const filename = path.basename(String(req.params.filename || ''));
  if (!filename || filename === '.' || filename === '..') return res.status(404).send('Not found');
  const receipt = db.prepare('SELECT * FROM receipts WHERE filename = ?').get(filename);
  if (receipt) {
    if (!canViewReceipt(req.session.user, receipt)) return res.status(404).send('Not found');
    return sendStoredUpload(req, res, receipt);
  }
  const doc = db.prepare('SELECT * FROM documents WHERE filename = ?').get(filename);
  if (doc) {
    const load = db.prepare('SELECT * FROM loads WHERE id = ?').get(doc.load_id);
    if (!canViewLoad(req, load)) return res.status(404).send('Not found');
    return sendStoredUpload(req, res, doc);
  }
  const expense = db.prepare('SELECT * FROM equipment_expenses WHERE filename = ?').get(filename);
  if (expense) {
    if (req.session.user.role !== 'admin') return res.status(404).send('Not found');
    return sendStoredUpload(req, res, expense);
  }
  const driverDoc = db.prepare('SELECT * FROM driver_documents WHERE filename = ?').get(filename);
  if (driverDoc) {
    const own = String(driverDoc.driver_id) === String(req.session.user.id);
    if (req.session.user.role !== 'admin' && !own) return res.status(404).send('Not found');
    return sendStoredUpload(req, res, driverDoc);
  }
  return res.status(404).send('Not found');
});

function removeStoredTicket(file) {
  if (!file) return;
  const full = storedTicketPath(file);
  db.prepare('DELETE FROM documents WHERE id = ?').run(file.id);
  if (full && fs.existsSync(full)) fs.unlinkSync(full);
}

function removeSelectedTickets(loadId, body) {
  const raw = body.remove_tickets;
  const ids = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  ids.forEach((id) => {
    const file = db.prepare('SELECT * FROM documents WHERE id = ? AND load_id = ?').get(id, loadId);
    if (file) removeStoredTicket(file);
  });
}

app.get('/loads', requireAuth, (req, res) => {
  const q = loadNumber.searchPattern(req.query.q);
  if (req.session.user.role === 'driver') {
    const grouped = driverWeekGroups(req.session.user.id, { q });
    return res.render('loads', {
      user: req.session.user,
      loads: [],
      weekGroups: grouped.weeks,
      undatedLoads: grouped.undated,
      assignedLoads: driverAssignedDraftLoads(req.session.user.id).filter((load) => !q || String(load.load_number || '').includes(q)),
      rejectedLoads: driverRejectedLoads(req.session.user.id).filter((load) => !q || String(load.load_number || '').includes(q)),
      deleted: req.query.deleted === '1',
      q
    });
  }
  // Item 5 (11/15/2026): once a load is Approved for Settlement it leaves the main Loads screen
  // (hidden from this view only; the record is kept) and is worked from Settlements and Invoices.
  // ?view=approved lists those loads so they stay reachable.
  const reviewFilter = req.query.review === 'flagged' ? 'flagged' : '';
  const approvedView = !reviewFilter && req.query.view === 'approved';
  const where = [approvedView ? "l.status = 'approved'" : "l.status != 'approved'"];
  const params = [];
  if (reviewFilter) where.push("IFNULL(l.review_status, '') = 'flagged_missing_info'");
  const search = loadNumberSearch(q);
  if (search.sql) {
    where.push(search.sql.replace(/^ AND /, ''));
    params.push(...search.params);
  }
  const customerPaidFilter = req.query.customer_paid === '1' || req.query.customer_paid === '0'
    ? String(req.query.customer_paid) : '';
  let loads = attachTickets(db.prepare(loadQuery + ' WHERE ' + where.join(' AND ') + loadDateOrderSql).all(...params)).map(annotatePay);
  customerPayment.annotateLoads(db, loads);
  if (customerPaidFilter === '1') loads = loads.filter((load) => load.customerPayment && load.customerPayment.paid);
  if (customerPaidFilter === '0') loads = loads.filter((load) => load.customerPayment && !load.customerPayment.paid);
  const approvedCount = db.prepare("SELECT COUNT(*) AS n FROM loads WHERE status = 'approved'").get().n;
  res.render('loads', {
    user: req.session.user,
    loads,
    weekGroups: [],
    undatedLoads: null,
    deleted: req.query.deleted === '1',
    reviewFilter,
    approvedView,
    approvedCount,
    customerPaidFilter,
    q
  });
});

// Approve for Settlement. Shared by the admin route below and the Logan API
// (POST /api/logan/loads/:id/approve-settlement, only when LOGAN_API_CAN_APPROVE=1) so both use
// the same preconditions, the same UPDATE, the PR #80 review-flag clear, and the same audit row.
// actor is { id, name }; approved_by_name and the audit row carry actor.name.
function approveLoadForSettlement(loadId, actor) {
  const load = db.prepare('SELECT * FROM loads WHERE id = ?').get(loadId);
  if (!load) return { error: 'Not found', code: 404, notFound: true };
  if (!canApproveForSettlement(load)) {
    return {
      error: 'This load cannot be approved for settlement (status: ' + loadStatusLabel(load.status, load.settlement_status, load) + ')',
      code: 409,
      blocked: true,
      load
    };
  }
  const actorId = actor.id || null;
  const auditReq = { session: { user: { id: actorId, name: actor.name, role: 'admin' } } };
  const result = db.prepare(`
    UPDATE loads
    SET status = 'approved', approved_by = ?, approved_by_name = ?, approved_at = CURRENT_TIMESTAMP,
        rejection_reason = NULL, rejected_by = NULL, rejected_by_name = NULL, rejected_at = NULL
    WHERE id = ? AND status IN ('submitted', 'draft') AND IFNULL(settlement_status, '') != 'approved'
  `).run(actorId, actor.name, load.id);
  if (!result.changes) {
    return { error: 'The load changed and could not be approved for settlement', code: 409, blocked: true, load };
  }
  clearReviewFlagOnApproval(load.id);
  logAudit(auditReq, 'Approved', 'load', load.id, loadStatusLabel('approved', null));
  return { changed: true, load: db.prepare('SELECT * FROM loads WHERE id = ?').get(load.id) };
}

app.post('/loads/:id/approve', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/loads');
  const result = approveLoadForSettlement(req.params.id, { id: req.session.user.id, name: actorName(req) });
  if (result.notFound) return res.redirect('/loads');
  res.redirect(`/loads/${req.params.id}${result.changed ? '?saved=approved' : ''}`);
});

app.post('/loads/:id/reject', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/loads');
  const reason = String(req.body.rejection_reason || '').trim();
  if (!reason) return res.redirect(`/loads/${req.params.id}?saved=need-reason`);
  const result = db.prepare(`
    UPDATE loads
    SET status = 'draft', rejection_reason = ?, approved_by = NULL, approved_by_name = NULL, approved_at = NULL,
        settlement_status = NULL, rejected_by = ?, rejected_by_name = ?, rejected_at = CURRENT_TIMESTAMP,
        review_decision = 'rejected', review_decision_reason = ?, review_decision_by = ?,
        review_decision_by_name = ?, review_decision_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status IN ('submitted', 'approved') AND IFNULL(settlement_status, '') != 'approved'
  `).run(reason || null, req.session.user.id, actorName(req), reason || null, req.session.user.id, actorName(req), req.params.id);
  if (result.changes) logAudit(req, 'Rejected', 'load', req.params.id, reason || 'Sent back to draft');
  if (!result.changes && settlementFinalized(db.prepare('SELECT settlement_status FROM loads WHERE id = ?').get(req.params.id))) {
    return res.redirect(`/loads/${req.params.id}?saved=locked`);
  }
  res.redirect(`/loads/${req.params.id}${result.changes ? '?saved=rejected' : ''}`);
});

// Item 9 (11/15/2026): a load can be deleted only while it is still on the Load screen, i.e.
// before it is Approved for Settlement (status 'approved') or Settled. Kammy approved delete as a
// PERMANENT erase (for duplicates). Every delete is written to audit_log first (who, which load,
// when, and a summary of the load); audit_log rows are never removed with the load.
function loadDeletable(load) {
  if (!load) return false;
  return load.status !== 'approved' && String(load.settlement_status || '') !== 'approved';
}
app.locals.loadDeletable = loadDeletable;

app.post('/loads/:id/delete', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/loads');
  const load = db.prepare(loadQuery + ' WHERE l.id = ?').get(req.params.id);
  if (!load) return res.redirect('/loads');
  if (!loadDeletable(load)) {
    logAudit(req, 'Delete blocked', 'load', load.id, 'Load is Approved for Settlement or Settled; it cannot be deleted');
    return res.redirect(`/loads/${load.id}?saved=delete-blocked`);
  }
  const files = ticketRows(load.id);
  const summary = [
    `Load #${load.id}`,
    `ticket ${load.ticket_number || '—'}`,
    `date ${load.load_date || '—'}`,
    `contractor ${load.driver_name || 'Unassigned'}`,
    `project ${load.project_display || '—'}`,
    `status ${loadStatusLabel(load.status, load.settlement_status, load)}`,
    `${files.length} ticket file${files.length === 1 ? '' : 's'}`
  ].join(' · ');
  const erase = db.transaction(() => {
    logAudit(req, 'Deleted load (permanent)', 'load', load.id, summary);
    db.prepare('DELETE FROM documents WHERE load_id = ?').run(load.id);
    customerPayment.deletePaymentForLoad(db, load.id);
    db.prepare('DELETE FROM loads WHERE id = ?').run(load.id);
  });
  erase();
  files.forEach((file) => {
    const full = storedTicketPath(file);
    try { if (full && fs.existsSync(full)) fs.unlinkSync(full); } catch (err) { /* file already gone */ }
  });
  console.log(`Load deleted (permanent) by ${actorName(req)} at ${new Date().toISOString()}: ${summary}`);
  res.redirect('/loads?deleted=1');
});

app.get('/loads/:id/files/:fileId', requireAuth, (req, res) => {
  const load = db.prepare('SELECT * FROM loads WHERE id = ?').get(req.params.id);
  if (!canViewLoad(req, load)) return res.status(404).send('Not found');
  const file = db.prepare('SELECT * FROM documents WHERE id = ? AND load_id = ?').get(req.params.fileId, load.id);
  if (!file) return res.status(404).send('Not found');
  return sendStoredUpload(req, res, file);
});

function findProjectById(projectId) {
  const id = parseInt(projectId, 10);
  if (!Number.isInteger(id)) return null;
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(id) || null;
}

function findActiveProject(projectId) {
  const id = parseInt(projectId, 10);
  if (!Number.isInteger(id)) return null;
  return db.prepare(`
    SELECT p.*, c.name AS customer_name
    FROM projects p
    JOIN customers c ON c.id = p.customer_id
    WHERE p.id = ? AND p.status = 'active' AND c.status = 'active'
  `).get(id) || null;
}

function isUberFreightCustomer(name) {
  return String(name || '').trim().toLowerCase() === 'uber freight';
}

// New loads only. A blank Origin becomes Sandston and a blank Destination becomes the
// project name when the shipper/customer is Uber Freight. Typed values are kept.
// Existing loads are never rewritten.
function applyUberFreightCreateDefaults(values, project, existing) {
  if (existing || !project || !isUberFreightCustomer(project.customer_name)) return values;
  if (!values.origin) values.origin = 'Sandston';
  if (!values.destination) {
    const projectName = String(project.project_name || '').trim();
    if (projectName) {
      values.destination = projectName;
      if (!values.description) values.description = projectName;
    }
  }
  return values;
}

function loadPayTypeFor(body, project, existing, isDriver) {
  if (!isDriver && bodyHas(body, 'driver_pay_type')) return body.driver_pay_type === 'flat' ? 'flat' : 'percentage';
  if (existing && existing.driver_pay_type) return existing.driver_pay_type === 'flat' ? 'flat' : 'percentage';
  if (project && project.default_driver_pay_type === 'flat') return 'flat';
  return 'percentage';
}

// Item 10: history entries for rate changes. A driver's override of the project default is logged
// when it is set or changed; an admin's revision of a submitted load's rate is logged with old -> new.
// (Edits after approval are logged field by field by recordPostApprovalEdits.)
function recordRateAudit(req, loadId, existing, values, project) {
  const newRate = roundMoney(Number(values.rate) || 0);
  const oldRate = existing ? roundMoney(Number(existing.rate) || 0) : null;
  if (existing && oldRate === newRate) return;
  if (req.session.user.role === 'driver') {
    if (!project || values.payType === 'flat') return;
    const projectRate = roundMoney(Number(project.default_rate) || 0);
    if (newRate === projectRate && (oldRate === null || oldRate === projectRate)) return;
    const detail = newRate === projectRate
      ? `Contractor set Load Rate back to the project default ${moneyInput.usd(projectRate)}`
      : `Contractor set Load Rate ${moneyInput.usd(newRate)} (project default ${moneyInput.usd(projectRate)})`;
    logAudit(req, 'Rate override', 'load', loadId, detail);
    return;
  }
  if (existing && existing.status === 'submitted') {
    logAudit(req, 'Rate revised', 'load', loadId, `Load Rate ${moneyInput.usd(oldRate)} → ${moneyInput.usd(newRate)}`);
  }
}

function buildLoadValues(req, project, existing) {
  const body = req.body || {};
  const isDriver = req.session.user.role === 'driver';
  // Item 10 (11/15/2026): the project's default rate pre-fills the Load Rate. On wet tonnage + rate
  // (percentage) loads the driver may override it; the admin may revise it at any time before the
  // settlement is finalized. The load keeps its own rate, which flows to the driver settlement and the
  // invoice; the project default is never changed by a load. Flat / daily-rate loads keep the rate
  // the admin set (drivers cannot change it).
  const keptRate = () => {
    if (existing && existing.rate != null && existing.rate !== '') return Number(existing.rate) || 0;
    return project ? (Number(project.default_rate) || 0) : 0;
  };
  const driverRateLocked = isDriver && loadPayTypeFor(body, project, existing, true) === 'flat';
  let rate;
  if (driverRateLocked || !bodyHas(body, 'rate') || String(body.rate).trim() === '') {
    rate = keptRate();
  } else {
    rate = parseFloat(String(body.rate).replace(/[$,\s]/g, ''));
    if (!Number.isFinite(rate) || rate < 0) rate = keptRate();
  }

  let hasFuel;
  if (isDriver) {
    if (existing && existing.has_fuel_surcharge != null && existing.has_fuel_surcharge !== '') {
      hasFuel = Number(existing.has_fuel_surcharge) ? 1 : 0;
    } else {
      hasFuel = project && project.has_fuel_surcharge ? 1 : 0;
    }
  } else if (!bodyHas(body, 'has_fuel_surcharge') && existing && !Object.prototype.hasOwnProperty.call(body, 'action')) {
    hasFuel = Number(existing.has_fuel_surcharge) ? 1 : 0;
  } else {
    hasFuel = flagValue(body.has_fuel_surcharge) ? 1 : 0;
  }

  const hasDrive = flagValue(body.has_drive_time) ? 1 : 0;
  const hasSelf = flagValue(body.has_self_load) ? 1 : 0;
  let driveAmount = parseFloat(body.drive_time_amount);
  if (!hasDrive) driveAmount = 0;
  else if (!Number.isFinite(driveAmount)) {
    if (existing && existing.drive_time_amount != null) driveAmount = Number(existing.drive_time_amount) || 0;
    else driveAmount = project ? (Number(project.default_drive_time_amount) || 0) : 0;
  }
  let selfAmount = parseFloat(body.self_load_amount);
  if (!hasSelf) selfAmount = 0;
  else if (!Number.isFinite(selfAmount) || selfAmount === 0) {
    if (existing && Number(existing.self_load_amount) > 0) selfAmount = Number(existing.self_load_amount);
    else selfAmount = 20;
  }
  const detention = readDetention(body);
  // Drivers and other non-admin roles cannot set shipper detention. Keep the stored value.
  const shipperDetention = req.session.user.role === 'admin'
    ? readShipperDetention(body)
    : preservedShipperDetention(existing);

  let weight = existing ? existing.weight_quantity : null;
  if (bodyHas(body, 'weight_quantity') && String(body.weight_quantity).trim() !== '') {
    const parsed = parseFloat(body.weight_quantity);
    if (Number.isFinite(parsed)) weight = parsed;
  }

  const payType = loadPayTypeFor(body, project, existing, isDriver);
  let flatRate = 0;
  if (!isDriver && bodyHas(body, 'driver_flat_rate')) {
    const parsed = parseFloat(body.driver_flat_rate);
    flatRate = Number.isFinite(parsed) ? parsed : (existing ? (Number(existing.driver_flat_rate) || 0) : 0);
  } else if (existing && existing.driver_flat_rate != null) {
    flatRate = Number(existing.driver_flat_rate) || 0;
  } else if (project && project.default_driver_flat_rate != null) {
    flatRate = Number(project.default_driver_flat_rate) || 0;
  }
  if (payType === 'flat' && (weight == null || weight === '')) weight = 1;

  // Total Load Pay (customer price). Only an admin may set it. Drivers never change it.
  // New loads start from the project's Total Load Pay; existing loads keep their stored value.
  let totalLoadPay = null;
  if (!isDriver && bodyHas(body, 'total_load_pay')) {
    totalLoadPay = parseOptionalMoney(body.total_load_pay);
  } else if (existing) {
    totalLoadPay = parseOptionalMoney(existing.total_load_pay);
  } else if (project) {
    totalLoadPay = parseOptionalMoney(project.default_total_load_pay);
  }

  const driverId = isDriver
    ? ((existing && existing.driver_id) || req.session.user.id)
    : (bodyHas(body, 'driver_id') ? (body.driver_id || null) : (existing ? existing.driver_id : null));

  let truckId = existing ? existing.truck_id : null;
  if (bodyHas(body, 'truck_id')) {
    truckId = equipment.resolveAssignedTruckId(db, body.truck_id, existing ? existing.truck_id : null);
  }

  let projectId = existing ? existing.project_id : null;
  if (bodyHas(body, 'project_id')) {
    if (project) projectId = project.id;
    else if (!(existing && String(existing.project_id) === String(body.project_id))) projectId = null;
  }

  const destinationVal = bodyHas(body, 'destination')
    ? blankToNull(body.destination)
    : (existing ? (existing.destination || existing.description || null) : null);
  const descriptionVal = bodyHas(body, 'description')
    ? blankToNull(body.description)
    : destinationVal;
  // Load Notes (restored shared field): one Notes box per load that both the Admin and the assigned
  // Driver can read. Admin may edit at any status; a Driver only reaches this while the load is a
  // Draft (editableLoad). Kept separate from rejection_reason. admin_notes is mirrored for older code.
  let notesVal = existing ? (existing.notes || existing.admin_notes || null) : null;
  if (bodyHas(body, 'notes') || (!isDriver && bodyHas(body, 'admin_notes'))) {
    const rawNotes = bodyHas(body, 'notes') ? body.notes : body.admin_notes;
    notesVal = blankToNull(rawNotes == null ? rawNotes : String(rawNotes).slice(0, 2000));
  }

  return applyUberFreightCreateDefaults({
    ticket_number: keptText(body, 'ticket_number', existing),
    load_date: keptText(body, 'load_date', existing),
    driver_id: driverId || null,
    truck_id: truckId,
    project_id: projectId,
    description: descriptionVal,
    origin: keptText(body, 'origin', existing),
    destination: destinationVal,
    notes: notesVal,
    admin_notes: notesVal,
    weight: weight == null || weight === '' ? null : weight,
    rate,
    hasFuel,
    hasDrive,
    driveAmount,
    hasSelf,
    selfAmount,
    hasDetention: detention.hasDetention,
    detentionAmount: detention.detentionAmount,
    detentionError: detention.detentionError,
    hasShipperDetention: shipperDetention.hasShipperDetention,
    shipperDetentionAmount: shipperDetention.shipperDetentionAmount,
    shipperDetentionError: shipperDetention.shipperDetentionError,
    payType,
    flatRate,
    totalLoadPay,
    status: body.action === 'draft' ? 'draft' : 'submitted'
  }, project, existing);
}

function backfillDocumentBlobs() {
  const rows = db.prepare('SELECT id, filename, file_blob FROM documents').all();
  const update = db.prepare('UPDATE documents SET file_blob = ? WHERE id = ?');
  rows.forEach((row) => {
    if (row.file_blob) return;
    const full = storedTicketPath(row);
    if (full && fs.existsSync(full)) update.run(fs.readFileSync(full), row.id);
  });
}

function saveTicketFiles(loadId, files, userId) {
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return;
  const insertDoc = db.prepare(`
    INSERT INTO documents (load_id, filename, original_name, category, uploaded_by, file_blob)
    VALUES (?, ?, ?, 'load_document', ?, ?)
  `);
  list.forEach((file) => {
    if (!file || !file.filename) return;
    const full = path.join(uploadDir, path.basename(file.filename));
    const bytes = fs.existsSync(full) ? fs.readFileSync(full) : null;
    insertDoc.run(loadId, file.filename, file.originalname, userId, bytes);
  });
}

// Item 6 (11/15/2026) editing and locking rules:
// - Draft or Submitted: the assigned driver (and the admin) may edit, up until admin approval.
// - Approved for Settlement: admin only; every change is written to the load history.
// - Settled (the driver's weekly settlement is finalized): locked. No edits, no reject, no delete.
function settlementFinalized(load) {
  return !!load && String(load.settlement_status || '') === 'approved';
}
app.locals.settlementFinalized = settlementFinalized;

function loadEditableBy(user, load) {
  if (!user || !load) return false;
  if (settlementFinalized(load)) return false;
  if (user.role === 'admin') return true;
  if (load.status !== 'draft' && load.status !== 'submitted') return false;
  return String(load.driver_id) === String(user.id);
}
app.locals.loadEditableBy = loadEditableBy;

function finalizedSettlementFor(driverId, loadDate) {
  const week = weekBounds(loadDate);
  if (!driverId || !week) return null;
  return db.prepare(`
    SELECT * FROM driver_settlements WHERE driver_id = ? AND week_start = ? AND status = 'approved'
  `).get(driverId, week.start) || null;
}

function editableLoad(req, id) {
  const load = db.prepare('SELECT * FROM loads WHERE id = ?').get(id);
  if (!load) return null;
  return loadEditableBy(req.session.user, load) ? load : null;
}

// Item 6: one history entry per admin save after approval, listing every changed field (old -> new).
const POST_APPROVAL_FIELDS = [
  ['ticket_number', 'ticket_number', 'Ticket #', 'text'],
  ['load_date', 'load_date', 'Load Date', 'text'],
  ['driver_id', 'driver_id', 'Contractor', 'driver'],
  ['truck_id', 'truck_id', 'Truck', 'truck'],
  ['project_id', 'project_id', 'Project', 'project'],
  ['origin', 'origin', 'Origin', 'text'],
  ['destination', 'destination', 'Destination', 'text'],
  ['notes', 'notes', 'Notes', 'text'],
  ['weight_quantity', 'weight', 'Qty/Wet Ton', 'number'],
  ['rate', 'rate', 'Load Rate', 'money'],
  ['has_fuel_surcharge', 'hasFuel', 'Fuel Surcharge', 'flag'],
  ['has_drive_time', 'hasDrive', 'Drive Time', 'flag'],
  ['drive_time_amount', 'driveAmount', 'Drive Time amount', 'money'],
  ['has_self_load', 'hasSelf', 'Self Load', 'flag'],
  ['self_load_amount', 'selfAmount', 'Self Load amount', 'money'],
  ['detention', 'hasDetention', 'Detention', 'flag'],
  ['detention_amount', 'detentionAmount', 'Detention amount', 'money'],
  ['shipper_detention', 'hasShipperDetention', 'Shipper detention', 'flag'],
  ['shipper_detention_amount', 'shipperDetentionAmount', 'Shipper detention amount', 'money'],
  ['driver_pay_type', 'payType', 'Contractor Pay Basis', 'text'],
  ['driver_flat_rate', 'flatRate', 'Contractor Flat / Daily Rate', 'money'],
  ['total_load_pay', 'totalLoadPay', 'Total Load Pay', 'optmoney']
];

function describeEditValue(kind, value) {
  if (kind === 'flag') return Number(value) ? 'Yes' : 'No';
  if (kind === 'money') return moneyInput.usd(Number(value) || 0);
  if (kind === 'optmoney') return value == null || value === '' ? 'not set' : moneyInput.usd(Number(value) || 0);
  if (value == null || String(value).trim() === '') return '—';
  if (kind === 'driver') {
    const row = db.prepare('SELECT name FROM users WHERE id = ?').get(value);
    return row ? row.name : `#${value}`;
  }
  if (kind === 'project') {
    const row = db.prepare('SELECT display_name FROM projects WHERE id = ?').get(value);
    return row ? row.display_name : `#${value}`;
  }
  if (kind === 'truck') {
    const row = db.prepare('SELECT number FROM equipment WHERE id = ?').get(value);
    return row ? row.number : `#${value}`;
  }
  return String(value);
}

function sameEditValue(kind, a, b) {
  if (kind === 'flag') return (Number(a) ? 1 : 0) === (Number(b) ? 1 : 0);
  if (kind === 'money') return roundMoney(Number(a) || 0) === roundMoney(Number(b) || 0);
  if (kind === 'optmoney') {
    const blankA = a == null || a === '';
    const blankB = b == null || b === '';
    if (blankA || blankB) return blankA === blankB;
    return roundMoney(Number(a)) === roundMoney(Number(b));
  }
  if (kind === 'number') {
    const blankA = a == null || a === '';
    const blankB = b == null || b === '';
    if (blankA || blankB) return blankA === blankB;
    return Number(a) === Number(b);
  }
  const textA = a == null ? '' : String(a).trim();
  const textB = b == null ? '' : String(b).trim();
  return textA === textB;
}

function postApprovalChanges(existing, values) {
  const changes = [];
  POST_APPROVAL_FIELDS.forEach(([column, key, label, kind]) => {
    const before = existing[column];
    const after = values[key];
    if (sameEditValue(kind, before, after)) return;
    changes.push(`${label}: ${describeEditValue(kind, before)} → ${describeEditValue(kind, after)}`);
  });
  return changes;
}

function renderLoadForm(req, res, status, load, error) {
  const form = loadFormData(req.session.user, load);
  const tickets = load && load.id ? ticketRows(load.id) : [];
  return res.status(status).render('load-form', {
    user: req.session.user,
    load,
    tickets,
    error,
    ...form
  });
}

app.get('/loads/new', requireAuth, (req, res) => {
  const form = loadFormData(req.session.user);
  res.render('load-form', { user: req.session.user, load: {}, tickets: [], ...form });
});

app.get('/loads/:id/edit', requireAuth, (req, res) => {
  const existing = editableLoad(req, req.params.id);
  if (!existing) {
    const found = db.prepare('SELECT * FROM loads WHERE id = ?').get(req.params.id);
    if (found && canViewLoad(req, found)) return res.redirect(`/loads/${found.id}${settlementFinalized(found) ? '?saved=locked' : ''}`);
    return res.redirect('/loads');
  }
  const load = db.prepare(loadQuery + ' WHERE l.id = ?').get(existing.id);
  const form = loadFormData(req.session.user, load);
  res.render('load-form', { user: req.session.user, load, tickets: ticketRows(existing.id), ...form });
});

function previewCitesOtherLoad(load, customMessage) {
  const cites = String(customMessage || '').match(/#(\d+)/g) || [];
  return cites.some((token) => token.slice(1) !== String(load.id));
}

function buildAssignedLoadSms(load, customMessage) {
  const loadLink = `${APP_URL}/loads/${load.id}/edit`;
  const trimmedCustom = String(customMessage || '').trim();
  const defaultGeneric = `DT1 Logistics has assigned you a new Load. Open the DT1 TMS app to review, complete, and submit your load ticket: ${APP_URL}/loads`;
  if (trimmedCustom && trimmedCustom !== defaultGeneric) {
    return trimmedCustom
      .replace('DT1 Logistics has assigned you a new Load (for ', `DT1 Logistics has assigned you a new Load (#${load.id} for `)
      .replace('DT1 Logistics has assigned you a new Load (', `DT1 Logistics has assigned you a new Load (#${load.id} — `)
      .replace(`(#${load.id} — #`, '(#')
      .replace(`${APP_URL}/loads`, loadLink);
  }
  const parts = [`#${load.id}`];
  const shownLoadDate = loadDate.formatLoadDate(load.load_date);
  if (shownLoadDate) parts[0] += ` for ${shownLoadDate}`;
  if (load.project_display) parts.push(load.project_display);
  const truckLabel = equipment.loadTruckLabel(load);
  if (truckLabel) parts.push(truckLabel);
  const destText = load.destination || load.description || '';
  if (load.origin && destText) {
    parts.push(`${load.origin} -> ${destText}`);
  } else if (destText) {
    parts.push(`Destination: ${destText}`);
  } else if (load.origin) {
    parts.push(`Origin: ${load.origin}`);
  }
  const detailText = parts.length ? ` (${parts.join(' — ')})` : '';
  return `DT1 Logistics has assigned you a new Load${detailText}. Open the DT1 TMS app to review, complete, and submit your load ticket: ${loadLink}`;
}

async function notifyAssignedLoadDriver(req, loadId) {
  const load = db.prepare(loadQuery + ' WHERE l.id = ?').get(loadId);
  if (!load || !load.driver_id) return null;
  // Unchecked boxes are omitted from the form body. Do not log, text, email, or flash.
  if (!assignmentChannelSelected(req.body)) return null;
  const driver = db.prepare('SELECT * FROM users WHERE id = ?').get(load.driver_id);
  if (!driver) return null;

  const sendSms = req.body.send_assign_sms === '1' || req.body.send_assign_sms === 'on';
  const sendEmail = req.body.send_assign_email === '1' || req.body.send_assign_email === 'on';
  if (!sendSms && !sendEmail) return null;

  const postedPreview = req.body ? req.body.assign_sms_message : '';
  const customMessage = previewCitesOtherLoad(load, postedPreview) ? '' : postedPreview;
  const rawText = buildAssignedLoadSms(load, customMessage);
  const smsText = personalizeMessage(rawText, driver);
  const subject = 'DT1 Logistics has assigned you a new Load';

  let smsStatus = 'Not selected';
  if (sendSms) {
    const smsRes = await deliverWelcomeSms({ smsText, phone: driver.phone }, driver.phone);
    smsStatus = smsRes.smsStatus || (smsRes.smsSent ? 'Sent' : 'Ready — tap Open Text Message below');
    if (smsStatus === 'Not configured') {
      smsStatus = driver.phone ? 'Logged (Tap Open Text Message below to send from phone)' : 'No phone number on file';
    }
  }

  let emailStatus = 'Not selected';
  if (sendEmail) {
    if (!driver.email) {
      emailStatus = 'No email on file';
    } else {
      try {
        const emailRes = await deliverWelcomeEmail({
          to: driver.email,
          subject,
          text: smsText,
          html: messageHtml(smsText)
        });
        emailStatus = emailRes.sent ? 'Sent' : (emailRes.smtpError ? 'Could not send' : 'Not configured');
      } catch (err) {
        console.error('Assigned load email failed:', err.message);
        emailStatus = 'Could not send';
      }
    }
  }

  const channels = sendSms && sendEmail ? 'Email + Text (Assigned Load)' : (sendSms ? 'Text (Assigned Load)' : (sendEmail ? 'Email (Assigned Load)' : 'Assigned Load'));
  if (sendSms || sendEmail) {
    db.prepare(`
      INSERT INTO communications_log (
        driver_id, driver_name, driver_email, driver_phone, channels, subject, message_body,
        email_status, sms_status, sent_by, sent_by_name, load_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      driver.id,
      driver.name || 'Unnamed',
      driver.email || '',
      driver.phone || '',
      channels,
      subject,
      smsText,
      emailStatus,
      smsStatus,
      req.session.user ? req.session.user.id : null,
      actorName(req),
      load.id
    );
    logAudit(req, 'Sent load assignment notification', 'load', load.id, `To ${driver.name || driver.email}: "DT1 Logistics has assigned you a new Load" (${smsStatus})`);
  }

  return {
    loadId: load.id,
    driverId: driver.id,
    driverName: driver.name || driver.email,
    driverPhone: driver.phone || '',
    driverEmail: driver.email || '',
    smsText,
    smsStatus,
    emailStatus,
    smsHref: sendSms ? smsHref(driver.phone, smsText) : '',
    mailto: sendEmail
      ? `mailto:${encodeURIComponent(driver.email || '')}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(smsText)}`
      : ''
  };
}

function assignmentNoticeForLoad(load) {
  if (!load || load.id == null) return null;
  // Scope to this load. The driver's newest assignment text often belongs to a different load.
  const row = db.prepare(`
    SELECT * FROM communications_log
    WHERE load_id = ?
      AND subject = 'DT1 Logistics has assigned you a new Load'
    ORDER BY id DESC
    LIMIT 1
  `).get(load.id);
  if (!row) return null;
  const smsOn = row.sms_status && row.sms_status !== 'Not selected';
  const emailOn = row.email_status && row.email_status !== 'Not selected';
  if (!smsOn && !emailOn) return null;
  const smsText = row.message_body || '';
  const subject = row.subject || 'DT1 Logistics has assigned you a new Load';
  return {
    loadId: load.id,
    driverId: row.driver_id,
    driverName: row.driver_name || load.driver_name || '',
    driverPhone: row.driver_phone || '',
    driverEmail: row.driver_email || '',
    smsText,
    smsStatus: row.sms_status || 'Not selected',
    emailStatus: row.email_status || 'Not selected',
    smsHref: smsOn ? smsHref(row.driver_phone, smsText) : '',
    mailto: emailOn
      ? `mailto:${encodeURIComponent(row.driver_email || '')}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(smsText)}`
      : ''
  };
}

app.get('/loads/:id', requireAuth, (req, res) => {
  const existing = db.prepare('SELECT * FROM loads WHERE id = ?').get(req.params.id);
  if (!canViewLoad(req, existing)) return res.redirect('/loads');
  const load = annotatePay(db.prepare(loadQuery + ' WHERE l.id = ?').get(existing.id));
  const form = loadFormData(req.session.user, load);
  if (load.project_id && !form.projects.some((project) => String(project.id) === String(load.project_id))) {
    const current = db.prepare('SELECT * FROM projects WHERE id = ?').get(load.project_id);
    if (current) form.projects = [current].concat(form.projects);
  }
  // Drop a leftover flash. It can name this load while still carrying another load's text,
  // and a query string is not a source for the message.
  if (req.session && req.session.assignedLoadNotice) delete req.session.assignedLoadNotice;
  const assignedLoadNotice = req.session.user.role === 'admin' ? assignmentNoticeForLoad(load) : null;
  const audit = loadAudit(load.id).filter((entry) => {
    if (req.session.user.role === 'admin') return true;
    const text = `${entry.action || ''} ${entry.detail || ''}`;
    return !/shipper detention/i.test(text) && !/customer payment/i.test(text);
  });
  const customerPay = req.session.user.role === 'admin' ? customerPayment.statusForLoad(db, load) : null;
  res.render('load-review', {
    user: req.session.user,
    load,
    tickets: ticketRows(load.id),
    audit,
    saved: req.query.saved || '',
    error: req.query.error || '',
    assignedLoadNotice,
    customerPayment: customerPay,
    ...form
  });
});

function customerPaymentActor(req) {
  return { id: req.session.user.id, name: actorName(req) };
}

function loadForPayment(req) {
  const load = db.prepare(loadQuery + ' WHERE l.id = ?').get(req.params.id);
  return load || null;
}

app.post('/loads/:id/customer-payment', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/loads');
  const load = loadForPayment(req);
  if (!load) return res.redirect('/loads');
  const actor = customerPaymentActor(req);
  try {
    const result = customerPayment.recordLoadPayment(db, {
      load,
      paidOn: req.body.paid_on,
      amount: req.body.amount_received,
      actorId: actor.id,
      actorName: actor.name,
      allowCorrect: true
    });
    if (result.idempotent) return res.redirect(`/loads/${load.id}?saved=customer-paid`);
    const detail = result.corrected
      ? `Customer payment corrected to ${customerInvoice.formatUsd(result.row.amount_received)} on ${result.row.paid_on} (was ${customerInvoice.formatUsd(result.previous.amount_received)} on ${result.previous.paid_on})`
      : `Customer payment recorded: ${customerInvoice.formatUsd(result.row.amount_received)} on ${result.row.paid_on}`;
    logAudit(req, result.corrected ? 'Corrected customer payment' : 'Recorded customer payment', 'load', load.id, detail);
    return res.redirect(`/loads/${load.id}?saved=${result.corrected ? 'customer-payment-corrected' : 'customer-paid'}`);
  } catch (err) {
    return res.redirect(`/loads/${load.id}?error=${encodeURIComponent(err.code || 'customer-payment')}`);
  }
});

app.post('/loads/:id/customer-payment/undo', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/loads');
  const load = loadForPayment(req);
  if (!load) return res.redirect('/loads');
  try {
    const previous = customerPayment.undoLoadPayment(db, load.id);
    logAudit(req, 'Undid customer payment', 'load', load.id,
      `Customer payment undone: ${customerInvoice.formatUsd(previous.amount_received)} on ${previous.paid_on}`);
    return res.redirect(`/loads/${load.id}?saved=customer-payment-undone`);
  } catch (err) {
    return res.redirect(`/loads/${load.id}?error=${encodeURIComponent(err.code || 'customer-payment')}`);
  }
});

function loadFormErrorView(req, existing) {
  const action = req.body.action || 'submit';
  let entryMode = existing ? existing.entry_mode : '';
  if (action === 'draft' && req.session.user.role === 'admin') entryMode = 'assigned';
  else if (action === 'submit' || action === 'approve') entryMode = req.session.user.role === 'admin' ? 'entered' : (existing && existing.entry_mode ? existing.entry_mode : 'driver');
  return Object.assign({}, existing || {}, req.body, {
    id: existing ? existing.id : undefined,
    status: existing ? existing.status : undefined,
    entry_mode: entryMode
  });
}

function stampLoadApproval(loadId, req, entry) {
  if (!entry.approveNow) return;
  db.prepare(`
    UPDATE loads
    SET approved_by = ?, approved_by_name = ?, approved_at = CURRENT_TIMESTAMP, rejection_reason = NULL
    WHERE id = ?
  `).run(req.session.user.id, actorName(req), loadId);
  clearReviewFlagOnApproval(loadId);
}

function publicBaseUrl() {
  const raw = process.env.APP_BASE_URL || process.env.RENDER_EXTERNAL_URL || APP_URL;
  return String(raw || 'https://dt1-tms.onrender.com').replace(/\/+$/, '');
}

function scheduleLoadCreatedWebhook(loadId, actor) {
  try {
    const load = db.prepare('SELECT id, ticket_number, load_number, origin, destination, description FROM loads WHERE id = ?').get(loadId);
    if (!load) return;
    const job = loganWebhook.notifyLoadCreated(process.env, load, {
      createdBy: actor.name,
      createdVia: actor.via === 'api' ? 'api' : 'ui',
      baseUrl: publicBaseUrl()
    });
    if (job && typeof job.catch === 'function') job.catch(() => {});
  } catch (err) {
    console.error(`Logan webhook failed for load ${loadId}: ${err && err.message ? err.message : 'error'}`);
  }
}

function insertNewLoad(values, entry, actor) {
  const id = db.transaction(() => {
    const assigned = loadNumber.allocateLoadNumber(db);
    const result = db.prepare(`
      INSERT INTO loads (
        ticket_number, load_date, driver_id, truck_id, project_id, description, origin, destination, notes, admin_notes, weight_quantity,
        rate, has_fuel_surcharge, has_drive_time, drive_time_amount, has_self_load, self_load_amount,
        detention, detention_amount, shipper_detention, shipper_detention_amount,
        driver_pay_type, driver_flat_rate, total_load_pay,
        status, submitted_by, created_by_role, entry_mode,
        review_status, review_set_by, review_set_by_name, review_set_at, created_via, load_number
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'needs_review', ?, ?, CURRENT_TIMESTAMP, ?, ?)
    `).run(
      values.ticket_number,
      values.load_date,
      values.driver_id,
      values.truck_id,
      values.project_id,
      values.description,
      values.origin,
      values.destination,
      values.notes,
      values.admin_notes,
      values.weight,
      values.rate,
      values.hasFuel,
      values.hasDrive,
      values.driveAmount,
      values.hasSelf,
      values.selfAmount,
      values.hasDetention,
      values.detentionAmount,
      values.hasShipperDetention,
      values.shipperDetentionAmount,
      values.payType,
      values.flatRate,
      values.totalLoadPay,
      entry.status,
      actor.id || null,
      entry.createdByRole,
      entry.entryMode,
      actor.id || null,
      actor.name,
      actor.via === 'api' ? 'api' : 'ui',
      assigned
    );
    return Number(result.lastInsertRowid);
  })();
  scheduleLoadCreatedWebhook(id, actor);
  return id;
}

function findLoadByKey(key) {
  const text = String(key || '').trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const byId = db.prepare(loadQuery + ' WHERE l.id = ?').get(Number(text));
    if (byId) return byId;
  }
  const byNumber = db.prepare(loadQuery + ' WHERE l.load_number = ?').get(text);
  if (byNumber) return byNumber;
  return db.prepare(loadQuery + ' WHERE l.ticket_number = ? ORDER BY l.id DESC').get(text) || null;
}

// Approved for Settlement (12/14/2026): approving a load accepts it as-is, whatever is missing.
// Clear the stored review flag (review_status) and its reasons. Only the review columns
// change; no other load data is touched. Accept (review_decision 'accepted') clears the
// same columns in decideLoadReview. Existing rows are not rewritten at startup;
// see scripts/clear-flags-on-approved.sql for the one-time cleanup.
function clearReviewFlagOnApproval(loadId) {
  return db.prepare(`
    UPDATE loads
    SET review_status = 'cleared', review_notes = NULL, missing_info_note = NULL
    WHERE id = ? AND status = 'approved'
      AND (IFNULL(review_status, '') != 'cleared' OR review_notes IS NOT NULL OR missing_info_note IS NOT NULL)
  `).run(loadId);
}

function applyLoadReview(loadId, input) {
  const load = db.prepare('SELECT * FROM loads WHERE id = ?').get(loadId);
  if (!load) return { error: 'Not found', code: 404 };
  if (!loadReview.REVIEW_STATUSES.includes(input.status)) return { error: 'Invalid review_status', code: 400 };
  // Accepted as-is: Approved for Settlement, or Accept. Those loads cannot be flagged again.
  // Sent back, or otherwise no longer accepted and not approved, they can be flagged as normal.
  if (isAcceptedAsIs(load) && (input.status === 'needs_review' || input.status === 'flagged_missing_info')) {
    return { error: 'This load is accepted as-is and is not flagged for review', code: 409, approved: true };
  }
  const notes = input.notes == null ? null : (String(input.notes).trim().slice(0, 4000) || null);
  const missing = input.status === 'flagged_missing_info' ? (notes || 'Missing information') : null;
  db.prepare(`
    UPDATE loads
    SET review_status = ?, review_notes = ?, review_set_by = ?, review_set_by_name = ?, review_set_at = CURRENT_TIMESTAMP,
        missing_info_note = ?
    WHERE id = ?
  `).run(input.status, notes, input.actorId || null, input.actorName, missing, load.id);
  const auditReq = { session: { user: { id: input.actorId || null, name: input.actorName, role: 'admin' } } };
  const action = input.status === 'flagged_missing_info'
    ? 'Flagged missing info'
    : (input.status === 'cleared' ? 'Cleared load review flag' : 'Updated load review');
  logAudit(auditReq, action, 'load', load.id, notes || input.status);
  return { load: db.prepare('SELECT * FROM loads WHERE id = ?').get(load.id) };
}

function decideLoadReview(loadId, input) {
  const load = db.prepare('SELECT * FROM loads WHERE id = ?').get(loadId);
  if (!load) return { error: 'Not found', code: 404 };
  const decision = input.decision === 'accepted' || input.decision === 'rejected' ? input.decision : '';
  if (!decision) return { error: 'Invalid decision', code: 400 };
  const reason = String(input.reason || '').trim().slice(0, 2000);
  if (decision === 'rejected' && settlementFinalized(load)) return { error: 'Settlement finalized; the load is locked', code: 409 };
  if (decision === 'rejected' && !reason) return { error: 'A rejection reason is required', code: 400 };
  const auditReq = { session: { user: { id: input.actorId || null, name: input.actorName, role: 'admin' } } };
  // Item 8 (11/15/2026): the separate "Reject to Draft" box was removed from the Review Load page,
  // so "Reject load" now also does what it did: a Submitted or Approved load goes back to the
  // driver as Draft with the reason, and its approval/settlement mark is cleared.
  const sendBack = decision === 'rejected' && (load.status === 'submitted' || load.status === 'approved');
  db.transaction(() => {
    db.prepare(`
      UPDATE loads
      SET review_decision = ?, review_decision_reason = ?, review_decision_by = ?,
          review_decision_by_name = ?, review_decision_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(decision, reason || null, input.actorId || null, input.actorName, load.id);
    // Accept means Kammy takes the load as-is. Clear the stored flag and its reasons.
    // Status is unchanged here; Approved for Settlement still clears through clearReviewFlagOnApproval.
    if (decision === 'accepted') {
      db.prepare(`
        UPDATE loads
        SET review_status = 'cleared', review_notes = NULL, missing_info_note = NULL
        WHERE id = ?
      `).run(load.id);
    }
    if (decision === 'rejected' && !sendBack) {
      db.prepare(`
        UPDATE loads
        SET rejection_reason = ?, rejected_by = ?, rejected_by_name = ?, rejected_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'draft'
      `).run(reason, input.actorId || null, input.actorName, load.id);
    }
    if (sendBack) {
      db.prepare(`
        UPDATE loads
        SET status = 'draft', rejection_reason = ?, approved_by = NULL, approved_by_name = NULL, approved_at = NULL,
            settlement_status = NULL, rejected_by = ?, rejected_by_name = ?, rejected_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status IN ('submitted', 'approved') AND IFNULL(settlement_status, '') != 'approved'
      `).run(reason || null, input.actorId || null, input.actorName, load.id);
    }
  })();
  logAudit(auditReq, decision === 'rejected' ? 'Rejected load' : 'Accepted load', 'load', load.id, reason || null);
  if (sendBack) logAudit(auditReq, 'Rejected', 'load', load.id, `Sent back to draft: ${reason}`);
  return { load: db.prepare('SELECT * FROM loads WHERE id = ?').get(load.id), sentBack: sendBack };
}


// Going forward only: if an accepted load is reassigned or otherwise saved back
// to draft, drop the leftover Accept mark so the label is Draft again. Existing
// rows are not rewritten until one of those actions runs.
function clearStaleAcceptedReview(loadId) {
  db.prepare(`
    UPDATE loads
    SET review_decision = NULL,
        review_decision_reason = NULL,
        review_decision_by = NULL,
        review_decision_by_name = NULL,
        review_decision_at = NULL
    WHERE id = ? AND status = 'draft' AND review_decision = 'accepted'
  `).run(loadId);
}

// Going forward only: resubmit leaves the rejected section by clearing the current
// review_decision. rejection_reason / rejected_at / rejected_by stay as history.
function clearRejectedReviewOnResubmit(loadId) {
  db.prepare(`
    UPDATE loads
    SET review_decision = NULL,
        review_decision_reason = NULL,
        review_decision_by = NULL,
        review_decision_by_name = NULL,
        review_decision_at = NULL
    WHERE id = ? AND status IN ('submitted', 'approved') AND review_decision = 'rejected'
  `).run(loadId);
}

app.post('/loads', requireAuth, upload.array('tickets', 10), async (req, res) => {
  const isAdmin = req.session.user.role === 'admin';
  const entry = resolveLoadEntry(req, null);
  const project = findActiveProject(req.body.project_id);
  const values = buildLoadValues(req, project);
  values.status = entry.status;
  if (loadDateError(values)) {
    return renderLoadForm(req, res, 400, loadFormErrorView(req), loadDateError(values));
  }
  if (values.detentionError || values.shipperDetentionError) {
    return renderLoadForm(req, res, 400, loadFormErrorView(req), values.detentionError || values.shipperDetentionError);
  }
  if (isAdmin && !values.driver_id) {
    return renderLoadForm(req, res, 400, loadFormErrorView(req), 'Select a contractor');
  }
  if (!project && req.body.action !== 'draft') {
    return renderLoadForm(req, res, 400, loadFormErrorView(req), 'Select an active project');
  }
  const loadId = insertNewLoad(values, entry, { id: req.session.user.id, name: actorName(req), via: 'ui' });
  stampLoadApproval(loadId, req, entry);
  saveTicketFiles(loadId, req.files, req.session.user.id);
  logAudit(req, entry.auditAction, 'load', loadId, entry.auditDetail);
  recordDetentionAudit(req, loadId, null, values);
  recordShipperDetentionAudit(req, loadId, null, values);
  recordRateAudit(req, loadId, null, values, project);
  if (isAdmin && entry.entryMode === 'assigned' && values.driver_id) {
    if (assignmentChannelSelected(req.body)) await notifyAssignedLoadDriver(req, loadId);
    return res.redirect(`/loads/${loadId}?saved=assigned`);
  }
  res.redirect(isAdmin ? `/loads/${loadId}` : '/loads');
});

app.post('/loads/:id', requireAuth, upload.array('tickets', 10), async (req, res) => {
  const existing = editableLoad(req, req.params.id);
  if (!existing) {
    const found = db.prepare('SELECT * FROM loads WHERE id = ?').get(req.params.id);
    if (found && canViewLoad(req, found)) {
      if (settlementFinalized(found) && req.session.user.role === 'admin') {
        logAudit(req, 'Edit blocked', 'load', found.id, 'Weekly settlement is finalized; the load is locked');
      }
      return res.redirect(`/loads/${found.id}${settlementFinalized(found) ? '?saved=locked' : ''}`);
    }
    return res.redirect('/loads');
  }
  const isAdmin = req.session.user.role === 'admin';
  const entry = resolveLoadEntry(req, existing);
  const project = findActiveProject(req.body.project_id);
  if (isAdmin && req.body.action !== 'save' && !buildLoadValues(req, project, existing).driver_id) {
    return renderLoadForm(req, res, 400, loadFormErrorView(req, existing), 'Select a contractor');
  }
  if (!project && req.body.action !== 'draft' && !(isAdmin && req.body.action === 'save')) {
    return renderLoadForm(req, res, 400, loadFormErrorView(req, existing), 'Select an active project');
  }
  const values = buildLoadValues(req, project, existing);
  if (loadDateError(values)) {
    return renderLoadForm(req, res, 400, loadFormErrorView(req, existing), loadDateError(values));
  }
  if (values.detentionError || values.shipperDetentionError) {
    return renderLoadForm(req, res, 400, loadFormErrorView(req, existing), values.detentionError || values.shipperDetentionError);
  }
  const afterApproval = existing.status === 'approved';
  if (afterApproval && entry.status === 'approved') {
    const finalized = finalizedSettlementFor(values.driver_id, values.load_date);
    const movesWeek = String(values.driver_id) !== String(existing.driver_id)
      || (weekBounds(values.load_date) || {}).start !== (weekBounds(existing.load_date) || {}).start;
    if (finalized && movesWeek) {
      return renderLoadForm(req, res, 400, loadFormErrorView(req, existing),
        `That contractor's settlement for the week of ${weekBounds(values.load_date).range} is already finalized. Pick another contractor or Load Date.`);
    }
  }
  const editChanges = afterApproval && isAdmin ? postApprovalChanges(existing, values) : [];
  const rejectionReason = existing.rejection_reason || null;
  const saved = db.prepare(`
    UPDATE loads
    SET ticket_number = ?, load_date = ?, driver_id = ?, truck_id = ?, project_id = ?, description = ?,
        origin = ?, destination = ?, notes = ?, admin_notes = ?,
        weight_quantity = ?, rate = ?, has_fuel_surcharge = ?, has_drive_time = ?, drive_time_amount = ?,
        has_self_load = ?, self_load_amount = ?, detention = ?, detention_amount = ?,
        shipper_detention = ?, shipper_detention_amount = ?,
        driver_pay_type = ?, driver_flat_rate = ?, total_load_pay = ?, status = ?, rejection_reason = ?,
        created_by_role = ?, entry_mode = ?,
        updated_by = ?, updated_by_name = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND IFNULL(settlement_status, '') != 'approved' ${isAdmin ? '' : "AND status IN ('draft', 'submitted')"}
  `).run(
    values.ticket_number,
    values.load_date,
    values.driver_id,
    values.truck_id,
    values.project_id,
    values.description,
    values.origin,
    values.destination,
    values.notes,
    values.admin_notes,
    values.weight,
    values.rate,
    values.hasFuel,
    values.hasDrive,
    values.driveAmount,
    values.hasSelf,
    values.selfAmount,
    values.hasDetention,
    values.detentionAmount,
    values.hasShipperDetention,
    values.shipperDetentionAmount,
    values.payType,
    values.flatRate,
    values.totalLoadPay,
    entry.status,
    rejectionReason,
    entry.createdByRole,
    entry.entryMode,
    req.session.user.id,
    actorName(req),
    existing.id
  );
  if (!saved.changes) {
    // Approved or finalized between opening the form and saving: nothing was changed.
    return res.redirect(isAdmin ? `/loads/${existing.id}?saved=locked` : `/loads/${existing.id}`);
  }
  stampLoadApproval(existing.id, req, entry);
  // An admin edit that leaves the load Approved for Settlement keeps its review flag cleared.
  if (isAdmin && entry.status === 'approved') clearReviewFlagOnApproval(existing.id);
  if (entry.status === 'draft') clearStaleAcceptedReview(existing.id);
  if (entry.status === 'submitted' || entry.status === 'approved') clearRejectedReviewOnResubmit(existing.id);
  // Standing rule: ticket files are not removed once a load is Approved for Settlement.
  if (!afterApproval) removeSelectedTickets(existing.id, req.body);
  saveTicketFiles(existing.id, req.files, req.session.user.id);
  if (afterApproval && isAdmin) {
    const added = (Array.isArray(req.files) ? req.files : []).filter((file) => file && file.filename);
    if (added.length) editChanges.push(`Added ${added.length} ticket file${added.length === 1 ? '' : 's'}`);
    logAudit(req, 'Edited after approval', 'load', existing.id,
      editChanges.length ? editChanges.join('; ') : 'Saved with no field changes');
    const oldWeek = weekBounds(existing.load_date);
    const newWeek = weekBounds(values.load_date);
    const reopenedMatch = (oldWeek && existingDriverSettlement(existing.driver_id, oldWeek.start)?.status === 'reopened')
      || (newWeek && existingDriverSettlement(values.driver_id, newWeek.start)?.status === 'reopened');
    if (reopenedMatch) {
      const oldProj = existing.project_id ? findProjectById(existing.project_id) : null;
      const newProj = values.project_id ? findProjectById(values.project_id) : null;
      if (oldWeek && oldProj) markInvoicesNeedingResend([{ project_customer_id: oldProj.customer_id, project_id: oldProj.id }], oldWeek);
      if (newWeek && newProj) markInvoicesNeedingResend([{ project_customer_id: newProj.customer_id, project_id: newProj.id }], newWeek);
    }
  } else {
    logAudit(req, entry.auditAction, 'load', existing.id, entry.auditDetail);
  }
  recordDetentionAudit(req, existing.id, existing, values);
  recordShipperDetentionAudit(req, existing.id, existing, values);
  recordRateAudit(req, existing.id, existing, values, project || findProjectById(values.project_id));
  if (isAdmin && entry.entryMode === 'assigned' && entry.status === 'draft' && values.driver_id && assignmentChannelSelected(req.body)) {
    await notifyAssignedLoadDriver(req, existing.id);
    return res.redirect(`/loads/${existing.id}?saved=assigned`);
  }
  res.redirect(isAdmin ? `/loads/${existing.id}?saved=edited` : '/loads');
});

app.post('/loads/:id/missing-info', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/loads');
  const load = db.prepare('SELECT * FROM loads WHERE id = ?').get(req.params.id);
  if (!load) return res.redirect('/loads');
  const note = String(req.body.missing_info_note || '').trim();
  applyLoadReview(load.id, {
    status: note ? 'flagged_missing_info' : 'cleared',
    notes: note,
    actorId: req.session.user.id,
    actorName: actorName(req)
  });
  res.redirect(`/loads/${load.id}?saved=flag`);
});

app.post('/loads/:id/review', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/loads');
  const load = db.prepare('SELECT * FROM loads WHERE id = ?').get(req.params.id);
  if (!load) return res.redirect('/loads');
  const clearing = req.body.review_action === 'clear';
  const notes = Object.prototype.hasOwnProperty.call(req.body, 'review_notes')
    ? String(req.body.review_notes || '')
    : String(load.review_notes || '');
  applyLoadReview(load.id, {
    status: clearing ? 'cleared' : (load.review_status || 'none'),
    notes,
    actorId: req.session.user.id,
    actorName: actorName(req)
  });
  res.redirect(`/loads/${load.id}?saved=${clearing ? 'cleared' : 'review'}`);
});

app.post('/loads/:id/review-decision', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/loads');
  const result = decideLoadReview(req.params.id, {
    decision: req.body.decision,
    reason: req.body.reason || req.body.rejection_reason,
    actorId: req.session.user.id,
    actorName: actorName(req)
  });
  if (result.error) {
    if (result.code === 404) return res.redirect('/loads');
    if (result.code === 409) return res.redirect(`/loads/${req.params.id}?saved=locked`);
    return res.redirect(`/loads/${req.params.id}?saved=need-reason`);
  }
  const saved = req.body.decision === 'rejected' ? 'review-rejected' : 'accepted';
  res.redirect(`/loads/${req.params.id}?saved=${saved}`);
});

// Admin: Drivers management
app.get('/drivers', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  const complianceFilter = req.query.compliance === 'attention' ? 'attention' : '';
  let drivers = db.prepare("SELECT id, name, first_name, last_name, email, phone, pay_percentage, status, profile_pic FROM users WHERE role = 'driver' ORDER BY name").all();
  if (complianceFilter) {
    const docsFor = db.prepare('SELECT * FROM driver_documents WHERE driver_id = ?');
    drivers = drivers.filter((driver) => {
      if ((driver.status || 'active') === 'inactive') return false;
      return driverDocumentFlags(driver, docsFor.all(driver.id)).some((flag) => flag.level === 'red' || flag.level === 'yellow');
    });
  }
  drivers.forEach((driver) => {
    const levels = collectDriverLevels(driver.id, { documentsOnly: true });
    driver.compliance = complianceSummary(levels);
  });
  res.render('drivers', { user: req.session.user, drivers, notifications: notificationStatus(), complianceFilter });
});

app.get('/drivers/new', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  res.render('driver-form', { user: req.session.user });
});

const APP_URL = 'https://dt1-tms.onrender.com';

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function buildWelcomeEmail({ name, email, tempPassword, phone }) {
  const subject = 'Welcome to DT1 Logistics';
  const text = [
    `Hi ${name},`,
    '',
    'Welcome to DT1 Logistics. Your contractor account is ready.',
    '',
    `App: ${APP_URL}`,
    `Login email: ${email}`,
    `Temporary password: ${tempPassword}`,
    '',
    "You'll be prompted to set your own password the first time you sign in.",
    '',
    'Save the DT1 Logistics App to Your Phone (One-Tap Access)',
    '',
    'iPhone (Safari):',
    `1. Open ${APP_URL} in Safari.`,
    '2. Tap the Share icon (the square with an arrow pointing up at the bottom of the screen).',
    '3. Scroll down and tap Add to Home Screen, then tap Add.',
    '4. Now the DT1 Logistics app icon is on your phone screen—just tap the app anytime to open it!',
    '',
    'iPhone (Chrome):',
    `1. Open ${APP_URL} in Chrome.`,
    '2. Tap the Share icon (the square with an arrow pointing up in the top-right address bar).',
    '3. Scroll down and tap Add to Home Screen, then tap Add.',
    '4. Now the DT1 Logistics app icon is on your phone screen—just tap the app anytime to open it!',
    '',
    'Android (Chrome):',
    `1. Open ${APP_URL} in Chrome.`,
    '2. Tap the three-dot menu (⋮) in the top-right corner.',
    '3. Tap Add to Home screen (or Install app), then tap Add.',
    '4. Now the DT1 Logistics app icon is on your phone screen—just tap the app anytime to open it!',
    '',
    '— DT1 Logistics'
  ].join('\n');
  const safeName = escapeHtml(name);
  const safeEmail = escapeHtml(email);
  const safePassword = escapeHtml(tempPassword);
  const html = `
    <p>Hi ${safeName},</p>
    <p>Welcome to DT1 Logistics. Your contractor account is ready.</p>
    <p><strong>App:</strong> <a href="${APP_URL}">${APP_URL}</a><br>
    <strong>Login email:</strong> ${safeEmail}<br>
    <strong>Temporary password:</strong> ${safePassword}</p>
    <p>You'll be prompted to set your own password the first time you sign in.</p>
    <h2>Save the DT1 Logistics App to Your Phone (One-Tap Access)</h2>
    <p><strong>iPhone (Safari):</strong></p>
    <ol>
      <li>Open <a href="${APP_URL}">${APP_URL}</a> in <strong>Safari</strong>.</li>
      <li>Tap the <strong>Share</strong> icon (the square with an arrow pointing up at the bottom of the screen).</li>
      <li>Scroll down and tap <strong>Add to Home Screen</strong>, then tap <strong>Add</strong>.</li>
      <li>Now the <strong>DT1 Logistics</strong> app icon is on your phone screen—just tap the app anytime to open it!</li>
    </ol>
    <p><strong>iPhone (Chrome):</strong></p>
    <ol>
      <li>Open <a href="${APP_URL}">${APP_URL}</a> in <strong>Chrome</strong>.</li>
      <li>Tap the <strong>Share</strong> icon (the square with an arrow pointing up in the top-right address bar).</li>
      <li>Scroll down and tap <strong>Add to Home Screen</strong>, then tap <strong>Add</strong>.</li>
      <li>Now the <strong>DT1 Logistics</strong> app icon is on your phone screen—just tap the app anytime to open it!</li>
    </ol>
    <p><strong>Android (Chrome):</strong></p>
    <ol>
      <li>Open <a href="${APP_URL}">${APP_URL}</a> in <strong>Chrome</strong>.</li>
      <li>Tap the <strong>three-dot menu (⋮)</strong> in the top-right corner.</li>
      <li>Tap <strong>Add to Home screen</strong> (or <strong>Install app</strong>), then tap <strong>Add</strong>.</li>
      <li>Now the <strong>DT1 Logistics</strong> app icon is on your phone screen—just tap the app anytime to open it!</li>
    </ol>
    <p>— DT1 Logistics</p>
  `;
  const mailto = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`;
  const smsText = buildWelcomeSms({ name, email, tempPassword });
  return {
    subject,
    text,
    html,
    mailto,
    to: email,
    phone: phone || '',
    copyText: `Subject: ${subject}\n\n${text}`,
    smsText,
    smsHref: smsHref(phone, smsText)
  };
}

function buildWelcomeSms({ name, email, tempPassword }) {
  return [
    `Hi ${name}, welcome to DT1 Logistics.`,
    `App: ${APP_URL}`,
    `Login: ${email}`,
    `Temp password: ${tempPassword}`,
    `iPhone (Safari): Open ${APP_URL} in Safari -> tap the Share icon (square with arrow pointing up at the bottom) -> scroll down and tap Add to Home Screen -> tap Add.`,
    `iPhone (Chrome): Open ${APP_URL} in Chrome -> tap the Share icon (square with arrow pointing up in the top-right address bar) -> scroll down and tap Add to Home Screen -> tap Add.`,
    `Android (Chrome): Open ${APP_URL} in Chrome -> tap the three-dot menu (⋮) in the top-right corner -> tap Add to Home screen (or Install app) -> tap Add.`
  ].join('\n');
}

function smsAddress(phone) {
  const raw = String(phone || '').trim();
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (raw.startsWith('+') && digits.length >= 8) return `+${digits}`;
  return '';
}

function smsHref(phone, body) {
  const address = smsAddress(phone);
  const encoded = encodeURIComponent(body || '');
  return address ? `sms:${address}?&body=${encoded}` : `sms:?&body=${encoded}`;
}

function smtpConfigured() {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

function twilioConfigured() {
  return Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER);
}

function smsGatewayDomain() {
  return String(process.env.SMS_GATEWAY_DOMAIN || '').trim().replace(/^@/, '');
}

function notificationStatus() {
  const gateway = smsGatewayDomain();
  return {
    email: smtpConfigured(),
    sms: twilioConfigured() || Boolean(gateway && smtpConfigured()),
    twilio: twilioConfigured(),
    gateway: Boolean(gateway && smtpConfigured())
  };
}

// SMTP transport with short timeouts. nodemailer's defaults wait up to 2 minutes
// for a connection, which hung (and then crashed) load assignment when the SMTP
// server could not be reached (Render Free blocks outbound SMTP ports 465/587).
function createMailTransport() {
  const nodemailer = require('nodemailer');
  const port = Number(process.env.SMTP_PORT || 587);
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: process.env.SMTP_SECURE === 'true' || port === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    connectionTimeout: Number(process.env.SMTP_CONNECTION_TIMEOUT_MS || 5000),
    greetingTimeout: 5000,
    socketTimeout: 10000
  });
}

async function deliverWelcomeEmail(welcome) {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass) return { sent: false, smtpConfigured: false, smtpError: false };
  const transporter = createMailTransport();
  await transporter.sendMail({
    from: process.env.SMTP_FROM || user,
    to: welcome.to,
    subject: welcome.subject,
    text: welcome.text,
    html: welcome.html
  });
  return { sent: true, smtpConfigured: true, smtpError: false };
}

function gatewayPhone(phone) {
  const digits = smsAddress(phone).replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) return digits.slice(1);
  return digits;
}

async function deliverSmsGateway(phone, body) {
  const domain = smsGatewayDomain();
  if (!domain || !smtpConfigured()) return { attempted: false, sent: false };
  const local = gatewayPhone(phone);
  if (!local) return { attempted: true, sent: false };
  const transporter = createMailTransport();
  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: `${local}@${domain}`,
    subject: 'DT1 Logistics',
    text: body
  });
  return { attempted: true, sent: true };
}

async function deliverWelcomeSms(welcome, phone) {
  const body = welcome && welcome.smsText ? welcome.smsText : '';
  const target = phone || (welcome && welcome.phone) || '';
  const twilioOn = twilioConfigured();
  const gatewayOn = Boolean(smsGatewayDomain() && smtpConfigured());
  if (!twilioOn && !gatewayOn) {
    return { smsSent: false, smsConfigured: false, smsError: false, smsStatus: 'Not configured' };
  }
  const to = smsAddress(target);
  if (!to) {
    return { smsSent: false, smsConfigured: true, smsError: true, smsStatus: 'No phone number on file' };
  }
  let twilioSent = false;
  let gatewaySent = false;
  let failed = false;
  if (twilioOn) {
    try {
      const sid = process.env.TWILIO_ACCOUNT_SID;
      const token = process.env.TWILIO_AUTH_TOKEN;
      const params = new URLSearchParams({ To: to, From: process.env.TWILIO_FROM_NUMBER, Body: body });
      const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: params.toString()
      });
      if (!response.ok) {
        const text = await response.text();
        console.error('Welcome SMS failed:', response.status, text.slice(0, 300));
        failed = true;
      } else {
        twilioSent = true;
      }
    } catch (err) {
      console.error('Welcome SMS failed:', err.message);
      failed = true;
    }
  }
  if (gatewayOn) {
    try {
      const gateway = await deliverSmsGateway(target, body);
      gatewaySent = gateway.sent;
      if (gateway.attempted && !gateway.sent) failed = true;
    } catch (err) {
      console.error('Welcome SMS gateway failed:', err.message);
      failed = true;
    }
  }
  const smsSent = twilioSent || gatewaySent;
  let smsStatus = 'Not sent';
  if (twilioSent && gatewaySent) smsStatus = 'Sent via Twilio and email gateway';
  else if (twilioSent) smsStatus = 'Sent via Twilio';
  else if (gatewaySent) smsStatus = 'Sent via email gateway';
  else if (failed) smsStatus = 'Could not send';
  return { smsSent, smsConfigured: true, smsError: !smsSent, smsStatus };
}

async function deliverWelcome(welcome, phone, channel) {
  const mode = channel === 'email' || channel === 'sms' ? channel : 'both';
  const result = {
    sent: false,
    smtpConfigured: notificationStatus().email,
    smtpError: false,
    emailAttempted: mode !== 'sms',
    smsSent: false,
    smsConfigured: notificationStatus().sms,
    smsError: false,
    smsStatus: 'Not sent',
    smsAttempted: mode !== 'email'
  };
  if (result.emailAttempted) {
    try {
      Object.assign(result, await deliverWelcomeEmail(welcome), { emailAttempted: true });
    } catch (err) {
      console.error('Welcome email failed:', err.message);
      result.sent = false;
      result.smtpConfigured = true;
      result.smtpError = true;
    }
  }
  if (result.smsAttempted) {
    try {
      Object.assign(result, await deliverWelcomeSms(welcome, phone), { smsAttempted: true });
    } catch (err) {
      console.error('Welcome SMS failed:', err.message);
      result.smsSent = false;
      result.smsConfigured = true;
      result.smsError = true;
      result.smsAttempted = true;
    }
  }
  return result;
}

const COMM_PRESETS = [
  'DT1 Logistics — Dispatch / Schedule Update',
  'DT1 Logistics — Load Ticket / Paperwork Reminder',
  'DT1 Logistics — Weather / Site Update',
  'DT1 Logistics — Compliance / Document Reminder'
];

function personalizeMessage(template, driver) {
  const name = String(driver.name || '').trim() || [driver.first_name, driver.last_name].filter(Boolean).join(' ') || driver.email || 'Contractor';
  const first = String(driver.first_name || '').trim() || name.split(/\s+/)[0] || name;
  return String(template || '')
    .replace(/\{\{\s*first_name\s*\}\}/gi, first)
    .replace(/\{\{\s*name\s*\}\}/gi, name);
}

function messageHtml(body) {
  const html = escapeHtml(body).replace(/\r\n/g, '\n').replace(/\n/g, '<br>');
  return `<p>${html}</p><p>— DT1 Logistics</p>`;
}

function decorateComm(row) {
  const email = row.driver_email || '';
  const body = row.message_body || '';
  const subject = row.subject || '';
  return Object.assign({}, row, {
    mailto: `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`,
    smsHref: smsHref(row.driver_phone, body),
    preview: body.length > 140 ? `${body.slice(0, 140)}…` : body
  });
}

function renderCommunications(req, res, extras) {
  const extra = extras || {};
  const drivers = db.prepare(`
    SELECT id, name, first_name, last_name, email, phone, status
    FROM users WHERE role = 'driver' ORDER BY name
  `).all();
  const activeDrivers = drivers.filter((driver) => (driver.status || 'active') !== 'inactive');
  const inactiveDrivers = drivers.filter((driver) => driver.status === 'inactive');
  const selectedIds = Array.isArray(extra.selectedIds) ? extra.selectedIds.map((id) => String(id)) : [];
  if (!extra.selectedIds && req.query.driver_id) selectedIds.push(String(req.query.driver_id));
  const selectedInactive = inactiveDrivers.some((driver) => selectedIds.includes(String(driver.id)));
  const log = db.prepare('SELECT * FROM communications_log ORDER BY id DESC LIMIT 40').all().map(decorateComm);
  const results = extra.results || req.session.commResults || [];
  if (req.session.commResults) delete req.session.commResults;
  res.status(extra.statusCode || 200).render('communications', {
    user: req.session.user,
    activeDrivers,
    inactiveDrivers,
    selectedIds,
    showInactive: Boolean(extra.showInactive || selectedInactive),
    notifications: notificationStatus(),
    presets: COMM_PRESETS,
    subject: extra.subject != null ? extra.subject : 'DT1 Logistics — Dispatch / Operations Update',
    message: extra.message || '',
    sendEmail: extra.sendEmail != null ? extra.sendEmail : true,
    sendSms: extra.sendSms != null ? extra.sendSms : true,
    error: extra.error || '',
    log,
    results
  });
}

app.get('/communications', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  renderCommunications(req, res);
});

app.post('/communications/send', requireAuth, async (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  const sendEmail = req.body.send_email === '1' || req.body.send_email === 'on';
  const sendSms = req.body.send_sms === '1' || req.body.send_sms === 'on';
  const subject = String(req.body.subject || '').trim();
  const message = String(req.body.message || '').trim();
  const rawIds = Array.isArray(req.body.driver_ids) ? req.body.driver_ids : (req.body.driver_ids ? [req.body.driver_ids] : []);
  const selectedIds = rawIds.map((id) => parseInt(id, 10)).filter((id) => Number.isInteger(id));
  const showInactive = req.body.show_inactive === '1' || req.body.show_inactive === 'on';
  const formState = { selectedIds, subject, message, sendEmail, sendSms, showInactive };
  if (!sendEmail && !sendSms) {
    return renderCommunications(req, res, Object.assign({ statusCode: 400, error: 'Choose Email, Text, or both.' }, formState));
  }
  if (!message) {
    return renderCommunications(req, res, Object.assign({ statusCode: 400, error: 'Enter a message.' }, formState));
  }
  if (sendEmail && !subject) {
    return renderCommunications(req, res, Object.assign({ statusCode: 400, error: 'Enter a subject for the email.' }, formState));
  }
  if (!selectedIds.length) {
    return renderCommunications(req, res, Object.assign({ statusCode: 400, error: 'Select at least one contractor.' }, formState));
  }
  const placeholders = selectedIds.map(() => '?').join(',');
  const found = db.prepare(`SELECT * FROM users WHERE role = 'driver' AND id IN (${placeholders})`).all(...selectedIds);
  const byId = new Map(found.map((driver) => [driver.id, driver]));
  const drivers = selectedIds.map((id) => byId.get(id)).filter(Boolean);
  if (!drivers.length) {
    return renderCommunications(req, res, Object.assign({ statusCode: 400, error: 'Select at least one contractor.' }, formState));
  }
  const channels = sendEmail && sendSms ? 'Email + Text' : (sendEmail ? 'Email' : 'Text');
  const insert = db.prepare(`
    INSERT INTO communications_log (
      driver_id, driver_name, driver_email, driver_phone, channels, subject, message_body,
      email_status, sms_status, sent_by, sent_by_name
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const results = [];
  for (const driver of drivers) {
    const body = personalizeMessage(message, driver);
    const personalSubject = personalizeMessage(subject, driver);
    let emailStatus = 'Not sent';
    let smsStatus = 'Not sent';
    if (sendEmail) {
      const welcome = {
        to: driver.email,
        subject: personalSubject,
        text: `${body}\n\n— DT1 Logistics`,
        html: messageHtml(body)
      };
      try {
        const delivery = await deliverWelcomeEmail(welcome);
        if (delivery.sent) emailStatus = 'Sent';
        else if (delivery.smtpError) emailStatus = 'Could not send';
        else emailStatus = 'Not configured';
      } catch (err) {
        console.error('Driver email failed:', err.message);
        emailStatus = 'Could not send';
      }
    }
    if (sendSms) {
      try {
        const delivery = await deliverWelcomeSms({ smsText: body, phone: driver.phone }, driver.phone);
        smsStatus = delivery.smsStatus || (delivery.smsSent ? 'Sent' : 'Not configured');
      } catch (err) {
        console.error('Driver SMS failed:', err.message);
        smsStatus = 'Could not send';
      }
    }
    const saved = insert.run(
      driver.id,
      driver.name || driver.email,
      driver.email || '',
      driver.phone || '',
      channels,
      personalSubject,
      body,
      emailStatus,
      smsStatus,
      req.session.user.id,
      actorName(req)
    );
    logAudit(req, 'Sent message', 'communication', saved.lastInsertRowid, `${channels} to ${driver.name || driver.email}`);
    results.push(decorateComm({
      id: saved.lastInsertRowid,
      driver_id: driver.id,
      driver_name: driver.name || driver.email,
      driver_email: driver.email || '',
      driver_phone: driver.phone || '',
      channels,
      subject: personalSubject,
      message_body: body,
      email_status: emailStatus,
      sms_status: smsStatus,
      sent_by_name: actorName(req)
    }));
  }
  req.session.commResults = results;
  res.redirect('/communications?sent=1');
});

function ensureDriverTempPassword(driver, req) {
  const existing = matchingTempPassword(req, driver);
  if (existing) return { tempPassword: existing, generatedNewPassword: false };
  const tempPassword = accountSecurity.generatePassword();
  applyPassword(driver.id, tempPassword, true);
  rememberTempPassword(req, driver.id, tempPassword);
  driver.must_change_password = 1;
  driver.temp_password = accountSecurity.sealFromHash(
    db.prepare('SELECT password FROM users WHERE id = ?').get(driver.id).password
  );
  return { tempPassword, generatedNewPassword: true };
}

app.post('/drivers', requireAuth, async (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  const firstName = String(req.body.first_name || '').trim();
  const middleInitial = String(req.body.middle_initial || '').trim().slice(0, 1);
  const lastName = String(req.body.last_name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const phone = String(req.body.phone || '').trim();
  const place = readAddressParts(req.body);
  const fullName = composeName(firstName, middleInitial, lastName);
  const sendWelcomeEmail = req.body.send_welcome_email === '1' || req.body.send_welcome_email === 'on';
  const tempPassword = accountSecurity.generatePassword();
  const hash = bcrypt.hashSync(tempPassword, 10);
  try {
    const result = db.prepare(`
      INSERT INTO users (email, password, role, name, first_name, middle_initial, last_name, phone, address, city, state, zip, pay_percentage, hire_date, dob, app_language, must_change_password, temp_password)
      VALUES (?, ?, 'driver', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'English', 1, ?)
    `).run(email, hash, fullName, firstName, middleInitial, lastName, phone, place.address, place.city, place.state, place.zip, req.body.pay_percentage || null, req.body.hire_date, req.body.dob, accountSecurity.sealFromHash(hash));
    rememberTempPassword(req, result.lastInsertRowid, tempPassword);
    const welcome = buildWelcomeEmail({ name: fullName, email, tempPassword, phone });
    const delivery = sendWelcomeEmail
      ? await deliverWelcome(welcome, phone, 'email')
      : {
          sent: false,
          smtpConfigured: notificationStatus().email,
          smtpError: false,
          emailAttempted: false,
          smsSent: false,
          smsConfigured: notificationStatus().sms,
          smsError: false,
          smsStatus: 'Not sent',
          smsAttempted: false
        };
    res.render('driver-created', {
      user: req.session.user,
      email,
      tempPassword,
      name: fullName,
      driverId: result.lastInsertRowid,
      welcome: Object.assign({}, welcome, delivery, { generatedNewPassword: false })
    });
  } catch (e) {
    res.render('driver-form', { user: req.session.user, error: 'Email already exists or invalid data' });
  }
});

app.post('/drivers/:id/send-welcome', requireAuth, async (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  const driver = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'driver'").get(req.params.id);
  if (!driver) return res.redirect('/drivers');
  const issued = ensureDriverTempPassword(driver, req);
  const welcome = buildWelcomeEmail({ name: driver.name, email: driver.email, tempPassword: issued.tempPassword, phone: driver.phone });
  const channel = req.body.channel === 'email' || req.body.channel === 'sms' ? req.body.channel : 'both';
  const delivery = await deliverWelcome(welcome, driver.phone, channel);
  res.render('welcome-sent', {
    user: req.session.user,
    driver,
    welcome: Object.assign({}, welcome, delivery, { generatedNewPassword: issued.generatedNewPassword })
  });
});

app.post('/drivers/:id/upload', requireAuth, upload.single('file'), (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  const { doc_type, expiration_date } = req.body;
  if (req.file && doc_type) {
    db.prepare('DELETE FROM driver_documents WHERE driver_id = ? AND doc_type = ?').run(req.params.id, doc_type);
    db.prepare(`
      INSERT INTO driver_documents (driver_id, doc_type, filename, original_name, expiration_date)
      VALUES (?, ?, ?, ?, ?)
    `).run(req.params.id, doc_type, req.file.filename, req.file.originalname, expiration_date || null);
  }
  res.redirect(`/drivers/${req.params.id}`);
});

function renderDriverEditor(req, res, driver, status, extras) {
  const docs = db.prepare('SELECT * FROM driver_documents WHERE driver_id = ?').all(driver.id);
  const levels = collectDriverLevels(driver.id, { docHref: '', loadHref: '/loads', equipHref: '/equipment' });
  const resetRequest = db.prepare(`
    SELECT * FROM password_reset_requests WHERE user_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1
  `).get(driver.id);
  let resetNotice = extras && extras.resetNotice;
  if (!resetNotice && req.session.resetNotice && String(req.session.resetNotice.driverId) === String(driver.id)) {
    resetNotice = req.session.resetNotice;
    delete req.session.resetNotice;
  }
  if (resetNotice && resetNotice.password) rememberTempPassword(req, driver.id, resetNotice.password);
  let passwordSent = extras && extras.passwordSent;
  if (!passwordSent && req.session.passwordSent && String(req.session.passwordSent.driverId) === String(driver.id)) {
    passwordSent = req.session.passwordSent;
    delete req.session.passwordSent;
  }
  const sharePassword = (resetNotice && resetNotice.password) || matchingTempPassword(req, driver);
  const shareLinks = sharePassword ? passwordShareLinks(driver, sharePassword) : null;
  res.status(status).render('driver-profile', Object.assign({
    user: req.session.user,
    driver,
    docs,
    levels,
    saved: false,
    error: '',
    resetRequest: resetRequest || null,
    resetNotice: resetNotice || null,
    passwordSent: passwordSent || null,
    shareLinks
  }, extras, {
    resetRequest: resetRequest || null,
    resetNotice: resetNotice || null,
    passwordSent: passwordSent || null,
    shareLinks
  }));
}

app.get('/drivers/:id', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  const driver = db.prepare('SELECT * FROM users WHERE id = ? AND role = ?').get(req.params.id, 'driver');
  if (!driver) return res.redirect('/drivers');
  renderDriverEditor(req, res, driver, 200, { saved: req.query.saved === '1' });
});

app.post('/drivers/:id/reset-password', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  const driver = db.prepare('SELECT * FROM users WHERE id = ? AND role = ?').get(req.params.id, 'driver');
  if (!driver) return res.redirect('/drivers');
  const mode = req.body.mode === 'set' ? 'set' : 'temp';
  let password = mode === 'set' ? String(req.body.new_password || '') : String(req.body.temp_password || '').trim();
  if (mode === 'temp' && !password) password = randomPassword();
  if (password.length < 6) {
    return renderDriverEditor(req, res, driver, 400, { error: 'Password must be at least 6 characters.' });
  }
  const mustChange = mode === 'temp' || req.body.must_change === '1' || req.body.must_change === 'on';
  applyPassword(driver.id, password, mustChange);
  if (mustChange) rememberTempPassword(req, driver.id, password);
  else forgetTempPassword(req, driver.id);
  logAudit(req, 'Reset password', 'user', driver.id, mustChange ? 'Temporary password set. Must change at next login.' : 'Password set directly');
  req.session.resetNotice = { driverId: driver.id, password, mustChange };
  res.redirect(`/drivers/${driver.id}#reset-password`);
});

app.post('/drivers/:id/send-password', requireAuth, async (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  const driver = db.prepare('SELECT * FROM users WHERE id = ? AND role = ?').get(req.params.id, 'driver');
  if (!driver) return res.redirect('/drivers');
  const tempPassword = matchingTempPassword(req, driver);
  if (!tempPassword) {
    return renderDriverEditor(req, res, driver, 400, { error: 'Generate a temporary password before sending it. A stored one is hashed and cannot be displayed.' });
  }
  const channel = req.body.channel === 'email' || req.body.channel === 'sms' ? req.body.channel : 'both';
  const message = [
    `Hi ${driver.name || 'there'},`,
    'Your DT1 Logistics password was reset.',
    `App: ${APP_URL}`,
    `Login: ${driver.email}`,
    `Temporary password: ${tempPassword}`,
    driver.must_change_password ? 'You will be asked to choose a new password when you sign in.' : 'You can sign in with this password.'
  ].join('\n');
  const welcome = {
    to: driver.email,
    subject: 'DT1 Logistics password reset',
    text: message,
    html: messageHtml(message),
    smsText: message
  };
  const delivery = await deliverWelcome(welcome, driver.phone, channel);
  req.session.passwordSent = {
    driverId: driver.id,
    emailStatus: !delivery.emailAttempted ? 'Not sent' : (delivery.sent ? 'Sent' : (delivery.smtpError ? 'Could not send' : 'Not configured')),
    smsStatus: !delivery.smsAttempted ? 'Not sent' : (delivery.smsStatus || 'Not sent')
  };
  logAudit(req, 'Sent password reset', 'user', driver.id, channel);
  res.redirect(`/drivers/${driver.id}#reset-password`);
});

app.post('/drivers/:id/status', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  const driver = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'driver'").get(req.params.id);
  if (!driver) return res.redirect('/drivers');
  const status = req.body.status === 'inactive' ? 'inactive' : 'active';
  db.prepare('UPDATE users SET status = ? WHERE id = ?').run(status, driver.id);
  res.redirect(req.body.return_to === 'profile' ? `/drivers/${driver.id}?saved=1` : '/drivers');
});

app.post('/drivers/:id', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  const driver = db.prepare('SELECT * FROM users WHERE id = ? AND role = ?').get(req.params.id, 'driver');
  if (!driver) return res.redirect('/drivers');
  const firstName = bodyHas(req.body, 'first_name') ? String(req.body.first_name || '').trim() : String(driver.first_name || '').trim();
  const middleInitial = bodyHas(req.body, 'middle_initial') ? String(req.body.middle_initial || '').trim().slice(0, 1) : String(driver.middle_initial || '').trim().slice(0, 1);
  const lastName = bodyHas(req.body, 'last_name') ? String(req.body.last_name || '').trim() : String(driver.last_name || '').trim();
  const email = bodyHas(req.body, 'email') ? String(req.body.email || '').trim().toLowerCase() : driver.email;
  const phone = bodyHas(req.body, 'phone') ? String(req.body.phone || '').trim() : String(driver.phone || '').trim();
  const place = readAddressParts(req.body, driver);
  const payPercentage = bodyHas(req.body, 'pay_percentage') && String(req.body.pay_percentage).trim() !== ''
    ? parseFloat(req.body.pay_percentage)
    : driver.pay_percentage;
  const draft = Object.assign({}, driver, {
    first_name: firstName,
    middle_initial: middleInitial,
    last_name: lastName,
    name: composeName(firstName, middleInitial, lastName),
    email,
    phone,
    address: place.address,
    city: place.city,
    state: place.state,
    zip: place.zip,
    pay_percentage: Number.isFinite(payPercentage) ? payPercentage : driver.pay_percentage,
    hire_date: bodyHas(req.body, 'hire_date') ? blankToNull(req.body.hire_date) : driver.hire_date,
    dob: bodyHas(req.body, 'dob') ? blankToNull(req.body.dob) : driver.dob,
    status: bodyHas(req.body, 'status') ? (req.body.status === 'inactive' ? 'inactive' : 'active') : (driver.status || 'active')
  });
  if (!firstName || !lastName || !email.includes('@')) {
    return renderDriverEditor(req, res, draft, 400, { error: 'Enter a first name, last name, and valid login email.' });
  }
  const duplicate = db.prepare('SELECT id FROM users WHERE lower(email) = ? AND id != ?').get(email, driver.id);
  if (duplicate) return renderDriverEditor(req, res, draft, 400, { error: 'That email is already in use.' });
  db.prepare(`
    UPDATE users
    SET name = ?, first_name = ?, middle_initial = ?, last_name = ?, email = ?, phone = ?,
        address = ?, city = ?, state = ?, zip = ?,
        pay_percentage = ?, hire_date = ?, dob = ?, status = ?, app_language = 'English'
    WHERE id = ?
  `).run(
    draft.name,
    firstName,
    middleInitial,
    lastName,
    email,
    phone,
    place.address,
    place.city,
    place.state,
    place.zip,
    Number.isFinite(Number(payPercentage)) ? Number(payPercentage) : driver.pay_percentage,
    draft.hire_date,
    draft.dob,
    draft.status,
    driver.id
  );
  res.redirect(`/drivers/${driver.id}?saved=1`);
});

// Receipts
app.get('/receipts', requireAuth, (req, res) => {
  const isAdmin = req.session.user.role === 'admin';
  const receiptSql = `
    SELECT r.*, u.name as uploader_name
    FROM receipts r
    LEFT JOIN users u ON r.uploaded_by = u.id
    ${isAdmin ? '' : 'WHERE r.uploaded_by = ?'}
    ORDER BY r.created_at DESC
  `;
  const receipts = isAdmin
    ? db.prepare(receiptSql).all()
    : db.prepare(receiptSql).all(req.session.user.id);
  let equipmentList = [];
  const receiptIds = receipts.map((r) => r.id);
  const byReceipt = {};
  if (receiptIds.length) {
    const placeholders = receiptIds.map(() => '?').join(', ');
    const lines = db.prepare(`
      SELECT rl.*, e.equipment_id AS logged_equipment_id, eq.number AS logged_equipment_number, eq.type AS logged_equipment_type
      FROM receipt_lines rl
      LEFT JOIN equipment_expenses e ON e.source_receipt_line_id = rl.id AND IFNULL(e.status, 'active') != 'voided'
      LEFT JOIN equipment eq ON eq.id = e.equipment_id
      WHERE rl.receipt_id IN (${placeholders})
      ORDER BY rl.id
    `).all(...receiptIds);
    lines.forEach((line) => { (byReceipt[line.receipt_id] = byReceipt[line.receipt_id] || []).push(line); });
  }
  if (isAdmin) {
    equipmentList = equipmentSort.sortEquipment(db.prepare(`
      SELECT id, type, number, status, maintenance_status, inactive_reason
      FROM equipment
    `).all(), 'truck-hotshot-trailer');
  }
  receipts.forEach((r) => {
    r.lines = byReceipt[r.id] || [];
    r.lines.forEach((line) => {
      line.is_general = receiptsLib.isGeneralReceiptTag(line.equipment_type);
      if (!isAdmin) {
        line.suggested_equipment_id = null;
        return;
      }
      const match = equipmentList.find((eq) => equipExpenses.receiptTagMatches(line.equipment_type, eq.number));
      line.suggested_equipment_id = line.is_general || !match ? null : match.id;
    });
  });
  const weeklySummary = isAdmin ? receiptsLib.buildWeeklyReceiptSummary(receipts) : [];
  res.render('receipts', {
    user: req.session.user,
    receipts,
    equipmentList,
    categories: equipExpenses.CATEGORIES,
    weeklySummary,
    logError: isAdmin ? String(req.query.log_error || '') : '',
    receiptNotice: isAdmin ? String(req.query.notice || '') : ''
  });
});

function activeEquipmentUnits() {
  return equipmentSort.sortEquipment(db.prepare(`
    SELECT id, type, number, description, status, maintenance_status, inactive_reason FROM equipment
    WHERE status IS NULL OR status = 'active'
  `).all(), 'truck-hotshot-trailer');
}

function equipmentUnitTag(eq) {
  const kind = equipment.equipmentTypeLabel(eq.type);
  const number = String(eq.number || '').trim();
  if (!number) return kind;
  return `${kind} ${number.startsWith('#') ? number : '#' + number}`;
}

const GENERAL_RECEIPT_TAG = receiptsLib.GENERAL_RECEIPT_TAG;
const isGeneralReceiptTag = receiptsLib.isGeneralReceiptTag;

function receiptLinesFromBody(body) {
  if (Array.isArray(body.lines)) return body.lines.filter(Boolean);
  const lines = [];
  Object.keys(body || {}).forEach((key) => {
    const match = /^lines\[(\d+)\]\[([A-Za-z0-9_]+)\]$/.exec(key);
    if (!match) return;
    const idx = Number(match[1]);
    lines[idx] = lines[idx] || {};
    lines[idx][match[2]] = body[key];
  });
  return lines.filter(Boolean);
}

function receiptLineEquipmentText(line) {
  const picked = String(line.equipment_id || '').trim();
  if (picked === 'general') return GENERAL_RECEIPT_TAG;
  if (picked && picked !== 'other') {
    const id = parseInt(picked, 10);
    if (Number.isInteger(id)) {
      const eq = db.prepare(`
        SELECT id, type, number FROM equipment
        WHERE id = ? AND (status IS NULL OR status = 'active')
      `).get(id);
      if (eq) return equipmentUnitTag(eq);
    }
  }
  return String(line.equipment || '').trim();
}

function normalizeReceiptLines(body) {
  const lines = [];
  const errors = [];
  receiptLinesFromBody(body).forEach((line, index) => {
    const description = String(line.description || '').trim();
    const amountText = String(line.amount == null ? '' : line.amount).trim();
    const equipmentId = String(line.equipment_id || '').trim();
    const equipmentText = String(line.equipment || '').trim();
    const expenseTypeRaw = String(line.expense_type || '').trim();
    if (!description && !amountText && !equipmentId && !equipmentText && !expenseTypeRaw) return;
    const label = `Line ${index + 1}`;
    if (!description) errors.push(`${label} needs a description.`);
    const amount = parseFloat(amountText);
    if (!amountText || !Number.isFinite(amount)) errors.push(`${label} needs an amount.`);
    const typed = receiptsLib.parseLineExpenseType(expenseTypeRaw, { required: true });
    if (typed.error) errors.push(`${label} ${typed.error}`);
    lines.push(Object.assign({}, line, { description, amount, expense_type: typed.value || null }));
  });
  if (!lines.length && !errors.length) errors.push('Add at least one receipt line with a description.');
  return { lines, errors };
}

app.get('/receipts/new', requireAuth, (req, res) => {
  res.render('receipt-form', { user: req.session.user, equipmentUnits: activeEquipmentUnits(), error: '' });
});

app.post('/receipts', requireAuth, upload.single('receipt_file'), (req, res) => {
  const parsed = normalizeReceiptLines(req.body);
  const typed = receiptsLib.parseUploadedReceiptType(req.body.receipt_type);
  if (typed.error) parsed.errors.push(typed.error);
  if (parsed.errors.length) {
    discardUpload(req.file);
    return res.status(400).render('receipt-form', {
      user: req.session.user,
      equipmentUnits: activeEquipmentUnits(),
      error: parsed.errors.join(' ')
    });
  }
  const { expense_date } = req.body;
  const result = db.prepare(`
    INSERT INTO receipts (expense_date, uploaded_by, filename, original_name, status, receipt_type)
    VALUES (?, ?, ?, ?, 'pending', ?)
  `).run(expense_date, req.session.user.id, req.file ? req.file.filename : null, req.file ? req.file.originalname : null, typed.value);
  const receiptId = result.lastInsertRowid;
  const insertLine = db.prepare(`
    INSERT INTO receipt_lines (receipt_id, equipment_type, description, amount, expense_type)
    VALUES (?, ?, ?, ?, ?)
  `);
  parsed.lines.forEach((line) => {
    insertLine.run(receiptId, receiptLineEquipmentText(line), line.description, line.amount, line.expense_type || null);
  });
  res.redirect('/receipts');
});

app.get('/receipts/:id/file', requireAuth, (req, res) => {
  const receipt = db.prepare('SELECT * FROM receipts WHERE id = ?').get(req.params.id);
  if (!canViewReceipt(req.session.user, receipt)) return res.status(404).send('Not found');
  return sendStoredUpload(req, res, receipt);
});

app.get('/receipts/:id', requireAuth, (req, res) => {
  const receipt = db.prepare('SELECT * FROM receipts WHERE id = ?').get(req.params.id);
  if (!canViewReceipt(req.session.user, receipt)) return res.status(404).send('Not found');
  res.redirect('/receipts');
});

function receiptEquipmentList() {
  return equipmentSort.sortEquipment(db.prepare(`
    SELECT id, type, number, status, maintenance_status, inactive_reason
    FROM equipment
  `).all(), 'truck-hotshot-trailer');
}

function approveReceiptToEquipment(req, receipt) {
  if (receipt.status === 'approved') return { ok: true, already: true };
  if (receipt.status !== 'pending') return { error: 'Only pending receipts can be approved.' };
  const lines = db.prepare('SELECT * FROM receipt_lines WHERE receipt_id = ? ORDER BY id').all(receipt.id);
  const equipmentList = receiptEquipmentList();
  const problems = [];
  const toPost = [];
  lines.forEach((line, index) => {
    const match = receiptsLib.matchReceiptLineToEquipment(line, equipmentList);
    if (match.kind === 'general') return;
    if (match.kind !== 'matched') {
      const tag = String(line.equipment_type || '').trim() || 'no unit tag';
      problems.push(`Line ${index + 1} (${tag}): ${match.reason}`);
      return;
    }
    toPost.push({ line, equipment: match.equipment });
  });
  if (problems.length) {
    const flag = problems.join(' ');
    db.prepare('UPDATE receipts SET flag = ? WHERE id = ?').run(flag, receipt.id);
    return {
      error: 'This receipt could not be approved because one or more unit lines could not be matched to equipment. ' + flag,
      flagged: true
    };
  }

  const existingForLine = db.prepare('SELECT * FROM equipment_expenses WHERE source_receipt_line_id = ?');
  const unvoid = db.prepare(`
    UPDATE equipment_expenses
    SET status = 'active', equipment_id = ?, expense_date = ?, category = ?, description = ?, amount = ?,
        filename = ?, original_name = ?, file_blob = ?, source_receipt_id = ?, created_via = 'receipt_approval',
        voided_at = NULL, voided_by = NULL, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);
  const insert = db.prepare(`
    INSERT INTO equipment_expenses (
      equipment_id, expense_date, category, vendor, description, amount, odometer,
      filename, original_name, file_blob, source_receipt_id, source_receipt_line_id,
      created_by, status, created_via
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'receipt_approval')
  `);

  db.transaction(() => {
    toPost.forEach(({ line, equipment }) => {
      const existing = existingForLine.get(line.id);
      const fileName = line.filename || receipt.filename || null;
      const originalName = line.original_name || receipt.original_name || null;
      const blob = fileName ? storedFileBytes(fileName) : null;
      const description = String(line.description || '').trim() || receiptsLib.receiptTypeLabel(receipt.receipt_type);
      const amount = Number(line.amount) || 0;
      const expenseDate = receipt.expense_date;
      const category = receiptsLib.expenseCategoryForLine(line, receipt);
      if (existing && receiptsLib.isActiveExpense(existing)) return;
      if (existing) {
        unvoid.run(equipment.id, expenseDate, category, description, amount, fileName, originalName, blob, receipt.id, existing.id);
        return;
      }
      insert.run(
        equipment.id, expenseDate, category, null, description, amount, null,
        fileName, originalName, blob, receipt.id, line.id, req.session.user.id
      );
    });
    db.prepare(`UPDATE receipts SET status = 'approved', flag = NULL WHERE id = ?`).run(receipt.id);
  })();
  // Placeholder: copy to SharePoint would happen here
  return { ok: true };
}

function voidApprovalExpenses(req, receipt) {
  if (receipt.status !== 'approved') return { error: 'Only approved receipts can be undone.' };
  db.transaction(() => {
    db.prepare(`
      UPDATE equipment_expenses
      SET status = 'voided', voided_at = CURRENT_TIMESTAMP, voided_by = ?, updated_at = CURRENT_TIMESTAMP
      WHERE source_receipt_id = ? AND created_via = 'receipt_approval' AND IFNULL(status, 'active') != 'voided'
    `).run(req.session.user.id, receipt.id);
    db.prepare(`UPDATE receipts SET status = 'pending', flag = NULL WHERE id = ?`).run(receipt.id);
  })();
  return { ok: true };
}

app.post('/receipts/:id/approve', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.status(404).send('Not found');
  const receipt = db.prepare('SELECT * FROM receipts WHERE id = ?').get(req.params.id);
  if (!receipt) return res.redirect('/receipts');
  const result = approveReceiptToEquipment(req, receipt);
  if (result.error) return res.redirect(`/receipts?log_error=${encodeURIComponent(result.error)}`);
  logAudit(req, 'receipt_approved', 'receipt', receipt.id, result.already ? 'Already approved' : `Approved as ${receiptsLib.receiptTypeLabel(receipt.receipt_type)}`);
  res.redirect('/receipts?notice=' + encodeURIComponent(result.already ? 'Receipt was already approved.' : 'Receipt approved and posted to equipment.'));
});

app.post('/receipts/:id/reject', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.status(404).send('Not found');
  const receipt = db.prepare('SELECT * FROM receipts WHERE id = ?').get(req.params.id);
  if (!receipt) return res.redirect('/receipts');
  if (receipt.status !== 'pending') {
    return res.redirect('/receipts?log_error=' + encodeURIComponent('Only pending receipts can be rejected.'));
  }
  const reason = String(req.body.rejection_reason || '').trim().slice(0, 2000) || null;
  db.prepare(`UPDATE receipts SET status = 'rejected', rejection_reason = ?, flag = NULL WHERE id = ?`).run(reason, receipt.id);
  logAudit(req, 'receipt_rejected', 'receipt', receipt.id, reason || 'Rejected');
  res.redirect('/receipts?notice=' + encodeURIComponent('Receipt rejected.'));
});

app.post('/receipts/:id/undo', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.status(404).send('Not found');
  const receipt = db.prepare('SELECT * FROM receipts WHERE id = ?').get(req.params.id);
  if (!receipt) return res.redirect('/receipts');
  const result = voidApprovalExpenses(req, receipt);
  if (result.error) return res.redirect(`/receipts?log_error=${encodeURIComponent(result.error)}`);
  logAudit(req, 'receipt_approval_undone', 'receipt', receipt.id, 'Approval undone; auto-created expenses voided');
  res.redirect('/receipts?notice=' + encodeURIComponent('Approval undone. Auto-created equipment expenses were voided.'));
});

// Compliance
app.get('/compliance', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  const items = db.prepare('SELECT * FROM compliance_items ORDER BY name').all();
  res.render('compliance', { user: req.session.user, items });
});

app.post('/compliance', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  const name = String(req.body.name || '').trim();
  if (!name) return res.redirect('/compliance');
  db.prepare(`
    INSERT INTO compliance_items (name, expiration_date, notes)
    VALUES (?, ?, ?)
  `).run(name, blankToNull(req.body.expiration_date), blankToNull(req.body.notes));
  res.redirect('/compliance');
});

app.post('/compliance/:id', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  const existing = db.prepare('SELECT * FROM compliance_items WHERE id = ?').get(req.params.id);
  if (!existing) return res.redirect('/compliance');
  db.prepare(`
    UPDATE compliance_items
    SET name = ?, expiration_date = ?, notes = ?
    WHERE id = ?
  `).run(
    bodyHas(req.body, 'name') ? (String(req.body.name || '').trim() || existing.name) : existing.name,
    bodyHas(req.body, 'expiration_date') ? blankToNull(req.body.expiration_date) : existing.expiration_date,
    bodyHas(req.body, 'notes') ? blankToNull(req.body.notes) : existing.notes,
    req.params.id
  );
  res.redirect('/compliance');
});

function wantsJson(req) {
  const type = String(req.get('content-type') || '');
  if (type.includes('application/json')) return true;
  const accept = String(req.get('accept') || '');
  return accept.includes('application/json') && !accept.includes('text/html');
}

function readEquipment(body, existing) {
  const maintenance = bodyHas(body, 'maintenance_status') && ['active', 'maintenance', 'out_of_service'].includes(body.maintenance_status)
    ? body.maintenance_status
    : (existing ? (existing.maintenance_status || 'active') : 'active');
  const type = bodyHas(body, 'type')
    ? (equipment.EQUIPMENT_TYPES.includes(body.type) ? body.type : (existing && equipment.EQUIPMENT_TYPES.includes(existing.type) ? existing.type : 'truck'))
    : (existing ? existing.type : 'truck');
  const status = bodyHas(body, 'status')
    ? (body.status === 'inactive' ? 'inactive' : 'active')
    : (existing ? (existing.status || 'active') : 'active');
  const inactiveReason = status === 'inactive'
    ? equipment.normalizeInactiveReason(bodyHas(body, 'inactive_reason') ? body.inactive_reason : (existing ? existing.inactive_reason : ''))
    : null;
  const kept = (key) => (bodyHas(body, key) ? String(body[key] || '').trim() : (existing ? (existing[key] || '') : ''));
  const plateNumber = bodyHas(body, 'plate_number')
    ? equipmentPlate.normalizePlateNumber(body.plate_number)
    : (existing ? existing.plate_number || null : null);
  const plateState = equipmentPlate.normalizePlateState(
    bodyHas(body, 'plate_state') ? body.plate_state : (existing ? existing.plate_state : '')
  );
  return {
    type,
    number: kept('number'),
    description: kept('description'),
    vin: kept('vin'),
    year: kept('year'),
    make: kept('make'),
    model: kept('model'),
    status,
    inactive_reason: inactiveReason,
    ownership: kept('ownership'),
    registration_expiration: bodyHas(body, 'registration_expiration') ? blankToNull(body.registration_expiration) : (existing ? existing.registration_expiration : null),
    inspection_expiration: bodyHas(body, 'inspection_expiration') ? blankToNull(body.inspection_expiration) : (existing ? existing.inspection_expiration : null),
    maintenance_status: maintenance,
    plate_number: plateNumber,
    plate_state: plateState.value,
    error: plateState.error
  };
}

function equipmentFormView(req, res, status, equipment, error) {
  return res.status(status).render('equipment-form', {
    user: req.session.user,
    equipment: equipment || {},
    states: equipmentPlate.US_STATES,
    error: error || ''
  });
}

// Equipment
app.get('/equipment', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return wantsJson(req) ? res.status(403).json({ error: 'Admin only' }) : res.redirect('/');
  const q = String(req.query.q || '').trim().toLowerCase().replace(/\s+/g, '');
  const complianceFilter = req.query.compliance === 'attention' ? 'attention' : '';
  const matchesQuery = (item) => {
    if (!q) return true;
    const hay = [item.number, item.vin, item.plate_number, item.plate_state, equipmentPlate.formatPlate(item)]
      .filter(Boolean).join(' ').toLowerCase().replace(/\s+/g, '');
    return hay.includes(q);
  };
  const matchesAttention = (item) => {
    if (!complianceFilter) return true;
    return equipmentComplianceFlags(item).some((flag) => flag.level === 'red' || flag.level === 'yellow');
  };
  const trucks = equipmentSort.sortEquipmentByNumber(db.prepare("SELECT * FROM equipment WHERE type = 'truck'").all().filter((item) => matchesQuery(item) && matchesAttention(item)));
  const hotshots = equipmentSort.sortEquipmentByNumber(db.prepare("SELECT * FROM equipment WHERE type = 'hotshot'").all().filter((item) => matchesQuery(item) && matchesAttention(item)));
  const trailers = equipmentSort.sortEquipmentByNumber(db.prepare("SELECT * FROM equipment WHERE type = 'trailer'").all().filter((item) => matchesQuery(item) && matchesAttention(item)));
  if (wantsJson(req)) return res.json({ trucks, hotshots, trailers });
  const expenseYear = expenseReportYear(req);
  const expenseTotals = equipExpenses.totalsByEquipment(
    db.prepare("SELECT equipment_id, expense_date, amount FROM equipment_expenses WHERE IFNULL(status, 'active') != 'voided'").all(), expenseYear);
  res.render('equipment', {
    user: req.session.user,
    trucks,
    hotshots,
    trailers,
    expenseTotals,
    expenseYear,
    q: req.query.q || '',
    complianceFilter
  });
});

function equipmentRowsForImport() {
  return db.prepare('SELECT * FROM equipment').all();
}

function renderImportPreview(req, res, annotated, extra) {
  const pending = req.session.equipmentImport || {};
  const status = extra && extra.status ? extra.status : 200;
  res.status(status).render('equipment-import-preview', {
    user: req.session.user,
    rows: annotated,
    summary: equipImport.summarize(annotated),
    filename: pending.filename || '',
    token: pending.token || '',
    skippedSheets: pending.skippedSheets || [],
    unrecognizedSheets: pending.unrecognizedSheets || [],
    ignoredHeaders: pending.ignoredHeaders || [],
    sheetWarnings: pending.sheetWarnings || [],
    error: extra && extra.error ? extra.error : ''
  });
}

app.get('/equipment/import', requireAdmin, (req, res) => {
  delete req.session.equipmentImport;
  res.render('equipment-import', {
    user: req.session.user,
    error: '',
    notice: ''
  });
});

app.get('/equipment/import/template.csv', requireAdmin, (req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="equipment-import-template.csv"');
  res.send(`\uFEFF${equipImport.templateCsv()}`);
});

function importFileMiddleware(req, res, next) {
  importUpload.single('file')(req, res, (err) => {
    if (!err) return next();
    const message = err.code === 'LIMIT_FILE_SIZE' ? 'File is too large (max 5 MB).' : 'Upload failed. Please try again.';
    return res.status(400).render('equipment-import', { user: req.session.user, error: message, notice: '' });
  });
}

app.post('/equipment/import/preview', requireAdmin, importFileMiddleware, (req, res) => {
  if (!req.file || !req.file.buffer) {
    return res.status(400).render('equipment-import', { user: req.session.user, error: 'Choose a CSV or Excel file.', notice: '' });
  }
  const parsed = equipImport.parseUpload(req.file.buffer, req.file.originalname || '');
  if (!parsed.ok) {
    return res.status(400).render('equipment-import', { user: req.session.user, error: parsed.error, notice: '' });
  }
  const annotated = equipImport.annotateExisting(parsed.rows, equipmentRowsForImport());
  req.session.equipmentImport = {
    token: crypto.randomBytes(16).toString('hex'),
    filename: path.basename(String(req.file.originalname || 'upload')).slice(0, 180),
    rows: parsed.rows,
    skippedSheets: parsed.skippedSheets,
    unrecognizedSheets: parsed.unrecognizedSheets,
    ignoredHeaders: parsed.ignoredHeaders,
    sheetWarnings: parsed.sheetWarnings,
    stamp: equipImport.matchStamp(annotated)
  };
  return renderImportPreview(req, res, annotated);
});

app.post('/equipment/import/commit', requireAdmin, (req, res) => {
  const pending = req.session.equipmentImport;
  if (!pending || pending.token !== String(req.body.token || '')) {
    return res.status(400).render('equipment-import', {
      user: req.session.user,
      error: 'That preview expired. Upload the file again.',
      notice: ''
    });
  }
  const annotated = equipImport.annotateExisting(pending.rows, equipmentRowsForImport());
  const stamp = equipImport.matchStamp(annotated);
  if (stamp !== pending.stamp) {
    pending.stamp = stamp;
    return renderImportPreview(req, res, annotated, {
      status: 409,
      error: 'Equipment changed after this preview was built. Review the matches, then confirm again.'
    });
  }
  const decisions = annotated.map((_, index) => req.body['row_' + index]);
  const ops = equipImport.operationsFromDecisions(annotated, decisions);
  if (!ops.length) {
    delete req.session.equipmentImport;
    return res.render('equipment-import', {
      user: req.session.user,
      error: '',
      notice: 'Nothing was imported. Rows with errors are skipped, and no other rows were selected.'
    });
  }
  try {
    const result = equipImport.applyImport(db, {
      operations: ops,
      actor: { id: req.session.user.id, name: actorName(req) },
      filename: pending.filename,
      skipped: annotated.length - ops.length
    });
    delete req.session.equipmentImport;
    const created = result.created.length;
    const updated = result.updated.length;
    return res.render('equipment-import', {
      user: req.session.user,
      error: '',
      notice: `Imported ${created} ${created === 1 ? 'unit' : 'units'} and updated ${updated}.`
    });
  } catch (err) {
    console.error('Equipment import failed:', err.message);
    return res.status(500).render('equipment-import', {
      user: req.session.user,
      error: 'Import failed and nothing was saved. Upload the file and preview it again.',
      notice: ''
    });
  }
});

app.get('/equipment/new', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  return equipmentFormView(req, res, 200, { plate_state: 'VA' }, '');
});

app.get('/equipment/:id/edit', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  const equipment = db.prepare('SELECT * FROM equipment WHERE id = ?').get(req.params.id);
  if (!equipment) return wantsJson(req) ? res.status(404).json({ error: 'Not found' }) : res.redirect('/equipment');
  if (wantsJson(req)) return res.json(equipment);
  return equipmentFormView(req, res, 200, equipment, '');
});

app.post('/equipment', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return wantsJson(req) ? res.status(403).json({ error: 'Admin only' }) : res.redirect('/');
  const item = readEquipment(req.body);
  if (item.error) {
    if (wantsJson(req)) return res.status(400).json({ error: item.error });
    return equipmentFormView(req, res, 400, { ...req.body, plate_state: req.body.plate_state || 'VA' }, item.error);
  }
  const result = db.prepare(`
    INSERT INTO equipment (
      type, number, description, vin, year, make, model, status, inactive_reason, ownership, registration_expiration, inspection_expiration, maintenance_status,
      plate_number, plate_state
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(item.type, item.number, item.description, item.vin, item.year, item.make, item.model, item.status, item.inactive_reason, item.ownership, item.registration_expiration, item.inspection_expiration, item.maintenance_status, item.plate_number, item.plate_state);
  const created = db.prepare('SELECT * FROM equipment WHERE id = ?').get(result.lastInsertRowid);
  if (wantsJson(req)) return res.status(201).json(created);
  res.redirect('/equipment');
});

app.post('/equipment/:id', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return wantsJson(req) ? res.status(403).json({ error: 'Admin only' }) : res.redirect('/');
  const existing = db.prepare('SELECT * FROM equipment WHERE id = ?').get(req.params.id);
  if (!existing) return wantsJson(req) ? res.status(404).json({ error: 'Not found' }) : res.redirect('/equipment');
  const item = readEquipment(req.body, existing);
  if (item.error) {
    if (wantsJson(req)) return res.status(400).json({ error: item.error });
    return equipmentFormView(req, res, 400, { ...existing, ...req.body, id: existing.id }, item.error);
  }
  db.prepare(`
    UPDATE equipment
    SET type = ?, number = ?, description = ?, vin = ?, year = ?, make = ?, model = ?, status = ?, inactive_reason = ?,
        ownership = ?, registration_expiration = ?, inspection_expiration = ?, maintenance_status = ?,
        plate_number = ?, plate_state = ?
    WHERE id = ?
  `).run(item.type, item.number, item.description, item.vin, item.year, item.make, item.model, item.status, item.inactive_reason, item.ownership, item.registration_expiration, item.inspection_expiration, item.maintenance_status, item.plate_number, item.plate_state, req.params.id);
  const updated = db.prepare('SELECT * FROM equipment WHERE id = ?').get(req.params.id);
  if (wantsJson(req)) return res.json(updated);
  res.redirect('/equipment');
});

// Equipment Expenses / Maintenance Log (Admin only)
function expenseReportYear(req) {
  const y = parseInt(req && req.query ? req.query.year : '', 10);
  return Number.isInteger(y) && y >= 2000 && y <= 2100 ? y : new Date().getFullYear();
}

function equipmentExpenseRows(equipmentId) {
  return db.prepare(`
    SELECT e.id, e.equipment_id, e.expense_date, e.category, e.vendor, e.description, e.amount, e.odometer,
           e.filename, e.original_name, e.source_receipt_id, e.source_receipt_line_id, e.created_at, e.updated_at,
           u.name AS created_by_name
    FROM equipment_expenses e
    LEFT JOIN users u ON u.id = e.created_by
    WHERE e.equipment_id = ? AND IFNULL(e.status, 'active') != 'voided'
    ORDER BY e.expense_date DESC, e.id DESC
  `).all(equipmentId);
}

// Receipt lines not yet logged to any equipment; lines whose Truck/Trailer
// tag matches this unit's number are flagged so they are listed first.
function receiptLineCandidates(equipment) {
  const rows = db.prepare(`
    SELECT rl.id AS line_id, rl.receipt_id, rl.equipment_type AS tag, rl.description, rl.amount,
           r.expense_date, r.filename, r.original_name, r.status, u.name AS uploader_name
    FROM receipt_lines rl
    JOIN receipts r ON r.id = rl.receipt_id
    LEFT JOIN users u ON u.id = r.uploaded_by
    WHERE NOT EXISTS (SELECT 1 FROM equipment_expenses e WHERE e.source_receipt_line_id = rl.id AND IFNULL(e.status, 'active') != 'voided')
    ORDER BY r.expense_date DESC, rl.id DESC
  `).all();
  const loggable = rows.filter((row) => !isGeneralReceiptTag(row.tag));
  loggable.forEach((row) => { row.matches = equipment ? equipExpenses.receiptTagMatches(row.tag, equipment.number) : false; });
  return { matched: loggable.filter((r) => r.matches), other: loggable.filter((r) => !r.matches) };
}

function storedFileBytes(filename) {
  const full = storedTicketPath({ filename });
  return full && fs.existsSync(full) ? fs.readFileSync(full) : null;
}

// Only remove the disk file when nothing else (a receipt, a load ticket or another expense) uses it.
function releaseExpenseFile(expense) {
  if (!expense || !expense.filename) return;
  const name = expense.filename;
  const inUse = db.prepare('SELECT 1 FROM receipts WHERE filename = ? LIMIT 1').get(name)
    || db.prepare('SELECT 1 FROM documents WHERE filename = ? LIMIT 1').get(name)
    || db.prepare('SELECT 1 FROM equipment_expenses WHERE filename = ? AND id != ? LIMIT 1').get(name, expense.id);
  if (inUse) return;
  const full = storedTicketPath({ filename: name });
  if (full && fs.existsSync(full)) fs.unlinkSync(full);
}

function discardUpload(file) {
  if (!file || !file.filename) return;
  const full = storedTicketPath({ filename: file.filename });
  if (full && fs.existsSync(full)) fs.unlinkSync(full);
}

function expenseFileMiddleware(req, res, next) {
  expenseUpload.single('receipt_file')(req, res, (err) => {
    if (err) req.expenseUploadError = err.code === 'LIMIT_FILE_SIZE' ? 'Receipt file is too large (max 25 MB).' : 'Receipt upload failed — please try again.';
    next();
  });
}

function fileProblems(req) {
  const out = [];
  if (req.expenseFileRejected) out.push('Receipt must be an image or PDF.');
  if (req.expenseUploadError) out.push(req.expenseUploadError);
  return out;
}

function adminEquipment(req, res) {
  if (req.session.user.role !== 'admin') { res.redirect('/'); return null; }
  const equipment = db.prepare('SELECT * FROM equipment WHERE id = ?').get(req.params.id);
  if (!equipment) { res.redirect('/equipment'); return null; }
  return equipment;
}

function renderEquipmentDetail(req, res, equipment, opts = {}) {
  const year = expenseReportYear(req);
  const expenses = equipmentExpenseRows(equipment.id);
  const editId = opts.editId != null ? String(opts.editId) : (req.query.edit ? String(req.query.edit) : '');
  const editing = editId ? expenses.find((e) => String(e.id) === editId) || null : null;
  res.status(opts.status || 200).render('equipment-detail', {
    user: req.session.user,
    equipment,
    year,
    summary: equipExpenses.summarize(expenses, year),
    categories: equipExpenses.CATEGORIES,
    editing,
    draft: opts.draft || null,
    errors: opts.errors || [],
    saved: req.query.saved || '',
    candidates: receiptLineCandidates(equipment),
    today: new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
  });
}

app.get('/equipment/:id', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return wantsJson(req) ? res.status(403).json({ error: 'Admin only' }) : res.redirect('/');
  const equipment = db.prepare('SELECT * FROM equipment WHERE id = ?').get(req.params.id);
  if (!equipment) return wantsJson(req) ? res.status(404).json({ error: 'Not found' }) : res.redirect('/equipment');
  if (wantsJson(req)) return res.json(equipment);
  renderEquipmentDetail(req, res, equipment);
});

app.post('/equipment/:id/expenses', requireAuth, expenseFileMiddleware, (req, res) => {
  const equipment = adminEquipment(req, res);
  if (!equipment) return discardUpload(req.file);
  const parsed = equipExpenses.parseExpenseInput(req.body);
  parsed.errors.push(...fileProblems(req));
  if (parsed.errors.length) {
    discardUpload(req.file);
    return renderEquipmentDetail(req, res, equipment, { status: 400, errors: parsed.errors, draft: req.body });
  }
  const v = parsed.value;
  const result = db.prepare(`
    INSERT INTO equipment_expenses (equipment_id, expense_date, category, vendor, description, amount, odometer, filename, original_name, file_blob, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(equipment.id, v.expense_date, v.category, v.vendor, v.description, v.amount, v.odometer,
    req.file ? req.file.filename : null, req.file ? req.file.originalname : null,
    req.file ? storedFileBytes(req.file.filename) : null, req.session.user.id);
  logAudit(req, 'expense_created', 'equipment', equipment.id, `Expense #${result.lastInsertRowid}: ${v.category} $${v.amount.toFixed(2)} — ${v.description}`);
  res.redirect(`/equipment/${equipment.id}?saved=added#expenses`);
});

app.post('/equipment/:id/expenses/:expenseId', requireAuth, expenseFileMiddleware, (req, res) => {
  const equipment = adminEquipment(req, res);
  if (!equipment) return discardUpload(req.file);
  const existing = db.prepare('SELECT * FROM equipment_expenses WHERE id = ? AND equipment_id = ?').get(req.params.expenseId, equipment.id);
  if (!existing) { discardUpload(req.file); return res.redirect(`/equipment/${equipment.id}#expenses`); }
  const parsed = equipExpenses.parseExpenseInput(req.body);
  parsed.errors.push(...fileProblems(req));
  if (parsed.errors.length) {
    discardUpload(req.file);
    return renderEquipmentDetail(req, res, equipment, { status: 400, errors: parsed.errors, draft: req.body, editId: existing.id });
  }
  const v = parsed.value;
  let file = { filename: existing.filename, original_name: existing.original_name, file_blob: existing.file_blob };
  const replacing = !!req.file;
  const removing = !replacing && req.body.remove_file === '1';
  if (replacing) file = { filename: req.file.filename, original_name: req.file.originalname, file_blob: storedFileBytes(req.file.filename) };
  if (removing) file = { filename: null, original_name: null, file_blob: null };
  db.prepare(`
    UPDATE equipment_expenses
    SET expense_date = ?, category = ?, vendor = ?, description = ?, amount = ?, odometer = ?,
        filename = ?, original_name = ?, file_blob = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(v.expense_date, v.category, v.vendor, v.description, v.amount, v.odometer, file.filename, file.original_name, file.file_blob, existing.id);
  if ((replacing || removing) && existing.filename && existing.filename !== file.filename) releaseExpenseFile(existing);
  logAudit(req, 'expense_updated', 'equipment', equipment.id, `Expense #${existing.id}: ${v.category} $${v.amount.toFixed(2)} — ${v.description}`);
  res.redirect(`/equipment/${equipment.id}?saved=updated#expenses`);
});

app.post('/equipment/:id/expenses/:expenseId/delete', requireAuth, (req, res) => {
  const equipment = adminEquipment(req, res);
  if (!equipment) return;
  const existing = db.prepare('SELECT * FROM equipment_expenses WHERE id = ? AND equipment_id = ?').get(req.params.expenseId, equipment.id);
  if (existing) {
    db.prepare('DELETE FROM equipment_expenses WHERE id = ?').run(existing.id);
    releaseExpenseFile(existing);
    logAudit(req, 'expense_deleted', 'equipment', equipment.id, `Expense #${existing.id}: ${existing.category} $${Number(existing.amount || 0).toFixed(2)} — ${existing.description}`);
  }
  res.redirect(`/equipment/${equipment.id}?saved=deleted#expenses`);
});

app.get('/equipment/:id/expenses/:expenseId/file', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.status(404).send('Not found');
  const file = db.prepare('SELECT * FROM equipment_expenses WHERE id = ? AND equipment_id = ?').get(req.params.expenseId, req.params.id);
  if (!file || !file.filename) return res.status(404).send('Not found');
  return sendStoredUpload(req, res, file);
});

// "Log to Equipment": create a line item from an existing Receipts line, reusing its file.
function logReceiptLineToEquipment(req, lineId, equipment) {
  const line = db.prepare(`
    SELECT rl.*, r.expense_date AS receipt_date, r.filename, r.original_name
    FROM receipt_lines rl JOIN receipts r ON r.id = rl.receipt_id
    WHERE rl.id = ?
  `).get(lineId);
  if (!line) return { error: 'That receipt line no longer exists.' };
  if (isGeneralReceiptTag(line.equipment_type)) return { error: 'General shop and business expenses are not logged to a truck or trailer.' };
  const already = db.prepare('SELECT * FROM equipment_expenses WHERE source_receipt_line_id = ?').get(line.id);
  if (already && receiptsLib.isActiveExpense(already)) {
    return { error: 'That receipt line is already logged to equipment.', equipmentId: already.equipment_id };
  }
  const parsed = equipExpenses.parseExpenseInput({
    expense_date: req.body.expense_date || line.receipt_date,
    category: req.body.category,
    vendor: req.body.vendor,
    description: String(req.body.description || '').trim() || line.description,
    amount: String(req.body.amount == null ? '' : req.body.amount).trim() !== '' ? req.body.amount : line.amount,
    odometer: req.body.odometer
  });
  if (parsed.errors.length) return { error: parsed.errors.join(' ') };
  const v = parsed.value;
  const fileName = line.filename || null;
  const originalName = line.original_name || null;
  const blob = fileName ? storedFileBytes(fileName) : null;
  let expenseId;
  if (already) {
    db.prepare(`
      UPDATE equipment_expenses
      SET equipment_id = ?, expense_date = ?, category = ?, vendor = ?, description = ?, amount = ?, odometer = ?,
          filename = ?, original_name = ?, file_blob = ?, source_receipt_id = ?, status = 'active',
          voided_at = NULL, voided_by = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(equipment.id, v.expense_date, v.category, v.vendor, v.description, v.amount, v.odometer,
      fileName, originalName, blob, line.receipt_id, already.id);
    expenseId = already.id;
  } else {
    const result = db.prepare(`
      INSERT INTO equipment_expenses (equipment_id, expense_date, category, vendor, description, amount, odometer, filename, original_name, file_blob, source_receipt_id, source_receipt_line_id, created_by, status, created_via)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'manual')
    `).run(equipment.id, v.expense_date, v.category, v.vendor, v.description, v.amount, v.odometer,
      fileName, originalName, blob, line.receipt_id, line.id, req.session.user.id);
    expenseId = result.lastInsertRowid;
  }
  logAudit(req, 'expense_logged_from_receipt', 'equipment', equipment.id, `Expense #${expenseId} from receipt #${line.receipt_id} line #${line.id}: ${v.category} $${v.amount.toFixed(2)}`);
  return { ok: true };
}

app.post('/equipment/:id/expenses-from-receipt', requireAuth, (req, res) => {
  const equipment = adminEquipment(req, res);
  if (!equipment) return;
  const out = logReceiptLineToEquipment(req, req.body.receipt_line_id, equipment);
  if (out.error) return renderEquipmentDetail(req, res, equipment, { status: 400, errors: [out.error] });
  res.redirect(`/equipment/${equipment.id}?saved=logged#expenses`);
});

app.post('/receipts/lines/:lineId/log-equipment', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/receipts');
  const equipment = db.prepare('SELECT * FROM equipment WHERE id = ?').get(req.body.equipment_id);
  if (!equipment) return res.redirect('/receipts?log_error=' + encodeURIComponent('Choose a truck or trailer.'));
  const out = logReceiptLineToEquipment(req, req.params.lineId, equipment);
  if (out.error) return res.redirect('/receipts?log_error=' + encodeURIComponent(out.error));
  res.redirect(`/equipment/${equipment.id}?saved=logged#expenses`);
});

// Fuel rate
// Fuel Surcharge % = (Weekly Diesel Rate - 4.00) / 10, shown as a percent ($6.485 -> 24.85%).
function calculateSurchargePercent(currentRate) {
  return fuelCalc.fscPercent(currentRate);
}

function fuelRateValue(body) {
  const raw = body && String(body.central_atlantic_rate || '').trim() !== ''
    ? body.central_atlantic_rate
    : (body ? body.rate : '');
  const rate = parseFloat(raw);
  return Number.isFinite(rate) ? rate : null;
}

function validFuelRates() {
  return db.prepare(`
    SELECT * FROM fuel_rates
    WHERE central_atlantic_rate IS NOT NULL AND surcharge_percent IS NOT NULL
    ORDER BY effective_date DESC, id DESC
  `).all().map((row) => ({ ...row, surcharge_percent: calculateSurchargePercent(row.central_atlantic_rate) }));
}

app.get('/fuel-rate', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  const history = validFuelRates();
  res.render('fuel-rate', {
    user: req.session.user,
    latest: history[0] || null,
    history,
    error: req.query.error === 'rate' ? 'Enter a valid Central Atlantic diesel rate.' : ''
  });
});

app.post('/fuel-rate', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/');
  const rate = fuelRateValue(req.body);
  if (rate == null) return res.redirect('/fuel-rate?error=rate');
  const percent = calculateSurchargePercent(rate);
  const effectiveDate = String(req.body.effective_date || '').trim() || new Date().toISOString().slice(0, 10);
  const name = actorName(req);
  const result = db.prepare(`
    INSERT INTO fuel_rates (
      effective_date, central_atlantic_rate, base_rate, surcharge_percent, updated_by, updated_by_id, updated_at
    ) VALUES (?, ?, 4.00, ?, ?, ?, CURRENT_TIMESTAMP)
  `).run(effectiveDate, rate, percent, name, req.session.user.id);
  logAudit(req, 'Updated fuel rate', 'fuel_rate', result.lastInsertRowid, `$${rate.toFixed(3)} effective ${effectiveDate}`);
  res.redirect('/fuel-rate');
});

// The Fuel log page was removed in favor of Receipts. Keep the URL from 404ing.
// Do not touch fuel_rates or /fuel-rate (admin diesel-rate entry and FSC still use those).
app.get('/fuel', requireAuth, (req, res) => {
  res.redirect('/receipts');
});
app.post('/fuel', requireAuth, (req, res) => {
  res.redirect('/receipts');
});

// Profile
function profileLevels(profile) {
  if (!profile || profile.role !== 'driver') return [];
  return collectDriverLevels(profile.id, { docHref: '', loadHref: '/loads' });
}

app.get('/profile', requireAuth, (req, res) => {
  const profile = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user.id);
  res.render('profile', {
    user: req.session.user,
    profile,
    levels: profileLevels(profile),
    saved: req.query.saved || ''
  });
});

app.post('/profile/password', requireAuth, (req, res) => {
  const profile = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user.id);
  const password = String(req.body.new_password || '');
  const confirm = String(req.body.confirm_password || '');
  const renderForm = (status, error) => res.status(status).render('profile', {
    user: req.session.user,
    profile,
    levels: profileLevels(profile),
    saved: '',
    error
  });
  if (password.length < 6) return renderForm(400, 'Password must be at least 6 characters.');
  if (password !== confirm) return renderForm(400, 'New password and confirmation do not match.');
  applyPassword(profile.id, password, false);
  forgetTempPassword(req, profile.id);
  req.session.user.must_change_password = 0;
  res.redirect('/profile?saved=password');
});

app.post('/profile', requireAuth, (req, res) => {
  const current = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user.id);
  const isDriver = current.role === 'driver';
  const firstName = bodyHas(req.body, 'first_name') ? String(req.body.first_name || '').trim() : String(current.first_name || '').trim();
  const lastName = bodyHas(req.body, 'last_name') ? String(req.body.last_name || '').trim() : String(current.last_name || '').trim();
  const phone = bodyHas(req.body, 'phone') ? String(req.body.phone || '').trim() : String(current.phone || '').trim();
  const place = readAddressParts(req.body, current);
  const email = isDriver ? current.email : (bodyHas(req.body, 'email') ? String(req.body.email || '').trim().toLowerCase() : current.email);
  const name = composeName(firstName, current.middle_initial, lastName);
  const draft = Object.assign({}, current, {
    first_name: firstName,
    last_name: lastName,
    name,
    email,
    phone,
    address: place.address,
    city: place.city,
    state: place.state,
    zip: place.zip,
    app_language: 'English'
  });
  const renderForm = (status, error) => res.status(status).render('profile', {
    user: req.session.user,
    profile: draft,
    levels: profileLevels(current),
    saved: false,
    error
  });
  if (!firstName || !lastName) {
    return renderForm(400, 'Enter your first and last name.');
  }
  if (!isDriver && !email.includes('@')) {
    return renderForm(400, 'Enter a valid email.');
  }
  if (!isDriver) {
    const duplicate = db.prepare('SELECT id FROM users WHERE lower(email) = ? AND id != ?').get(email, current.id);
    if (duplicate) return renderForm(400, 'That email is already in use.');
  }
  db.prepare(`
    UPDATE users
    SET name = ?, first_name = ?, last_name = ?, email = ?, phone = ?, address = ?, city = ?, state = ?, zip = ?, app_language = 'English'
    WHERE id = ?
  `).run(name, firstName, lastName, email, phone, place.address, place.city, place.state, place.zip, current.id);
  req.session.user.name = name;
  req.session.user.email = email;
  res.redirect('/profile?saved=1');
});

function pendingSettlementWeeks() {
  const loads = db.prepare(loadQuery + `
    WHERE l.status = 'approved' AND IFNULL(l.settlement_status, '') != 'approved'
    ORDER BY l.load_date, l.id
  `).all();
  const groups = new Map();
  loads.forEach((load) => {
    const week = weekBounds(load.load_date) || { start: '', end: '', range: 'Undated', title: 'Undated loads' };
    const key = `${load.driver_id || 0}:${week.start}`;
    if (!groups.has(key)) {
      groups.set(key, {
        driverId: load.driver_id,
        driver: load.driver_name || 'Unassigned',
        percentage: load.pay_percentage,
        week,
        loads: [],
        total: 0
      });
    }
    const group = groups.get(key);
    const payInfo = calcDriverPay(load);
    group.loads.push(Object.assign({}, load, { payInfo }));
    group.total += payInfo.pay;
  });
  const reopenedRows = db.prepare(`
    SELECT s.*, u.name AS driver_name, u.pay_percentage
    FROM driver_settlements s
    JOIN users u ON u.id = s.driver_id
    WHERE s.status = 'reopened'
    ORDER BY s.week_start DESC, u.name
  `).all();
  reopenedRows.forEach((row) => {
    const key = `${row.driver_id}:${row.week_start}`;
    if (!groups.has(key)) {
      const week = weekBounds(row.week_start) || { start: row.week_start, end: row.week_end, range: `${row.week_start} - ${row.week_end}` };
      groups.set(key, {
        driverId: row.driver_id,
        driver: row.driver_name || 'Contractor',
        percentage: row.pay_percentage,
        week,
        loads: [],
        total: 0
      });
    }
    groups.get(key).reopenedSettlement = row;
  });
  return Array.from(groups.values()).map((group) => {
    group.qty = group.loads.reduce((sum, load) => sum + (Number(load.weight_quantity) || 0), 0);
    group.status = 'pending';
    return group;
  });
}

function approvedSettlementWeeks(driverId) {
  const rows = driverId
    ? db.prepare(`
        SELECT s.*, u.name AS driver_name, u.pay_percentage
        FROM driver_settlements s
        JOIN users u ON u.id = s.driver_id
        WHERE s.driver_id = ? AND s.status = 'approved'
        ORDER BY s.week_start DESC
      `).all(driverId)
    : db.prepare(`
        SELECT s.*, u.name AS driver_name, u.pay_percentage
        FROM driver_settlements s
        JOIN users u ON u.id = s.driver_id
        WHERE s.status = 'approved'
        ORDER BY s.week_start DESC, u.name
      `).all();
  return rows.map((row) => {
    const loads = db.prepare(loadQuery + `
      WHERE l.driver_id = ? AND l.settlement_status = 'approved'
        AND l.load_date >= ? AND l.load_date <= ?
      ORDER BY l.load_date, l.id
    `).all(row.driver_id, row.week_start, row.week_end).map((load) => Object.assign({}, load, { payInfo: calcDriverPay(load) }));
    const week = weekBounds(row.week_start);
    return {
      ...row,
      range: week ? week.range : `${row.week_start} - ${row.week_end}`,
      loads,
      qty: loads.reduce((sum, load) => sum + (Number(load.weight_quantity) || 0), 0),
      total: loads.reduce((sum, load) => sum + load.payInfo.pay, 0),
      base: loads.reduce((sum, load) => sum + load.payInfo.base, 0),
      drive: loads.reduce((sum, load) => sum + load.payInfo.drive, 0),
      self: loads.reduce((sum, load) => sum + load.payInfo.self, 0),
      detention: loads.reduce((sum, load) => sum + load.payInfo.detention, 0)
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Item 5 (11/15/2026): separate Settlements and Invoices screens.
// "Approve for Settlement" moves a load off the main Loads screen. It then appears on Settlements
// under driver + Monday-Sunday work week (by Load Date) and on Invoices under customer + work week.
// The admin finalizes a driver's weekly settlement (locked afterwards, item 6). Drivers see only
// their own pay, and only for finalized weeks. PDFs for each weekly settlement and invoice.
// ---------------------------------------------------------------------------------------------
function invoiceLineFor(load, fuelRates) {
  // Item 12: billed qty/rate follow the project's invoice settings (min qty, flat qty 1).
  // Fuel surcharge uses the same weekly diesel math already shown on this screen.
  const amounts = customerInvoice.invoiceLineAmounts(load, fuelRates);
  return Object.assign({}, load, amounts);
}

function emptyInvoiceTotals() {
  return { hauling: 0, fscBase: 0, fuelSurcharge: 0, travelTime: 0, selfLoad: 0, shipperDetention: 0, driverPay: 0, total: 0, fscPercents: [], fscPendingCount: 0 };
}

function addInvoiceLine(totals, line) {
  totals.hauling += line.hauling;
  if (line.fscApplies) {
    totals.fscBase += line.fscBase;
    totals.fuelSurcharge += line.lineFsc;
    if (line.fscPending) totals.fscPendingCount += 1;
    else if (!totals.fscPercents.includes(line.fscPercent)) totals.fscPercents.push(line.fscPercent);
  }
  totals.travelTime += line.travelTime;
  totals.selfLoad += line.selfLoad;
  totals.shipperDetention += line.shipperDetention;
  totals.driverPay += line.payInfo ? line.payInfo.pay : 0;
}

function finishInvoiceTotals(totals) {
  totals.fuelSurcharge = fuelCalc.round(totals.fuelSurcharge, 2);
  totals.shipperDetention = fuelCalc.round(totals.shipperDetention, 2);
  totals.total = roundMoney(totals.hauling + totals.fuelSurcharge + totals.travelTime + totals.selfLoad + totals.shipperDetention);
  return totals;
}

// Item 12 (11/16/2026): Approved for Settlement and Settled loads, grouped by
// project + Monday-Sunday work week (by Load Date). One official invoice per
// project-week. Amounts are computed from the loads, so admin edits flow through.
// Legacy invoice_weeks marks (customer + week, from item 5) are inherited when a
// project-week has no project_invoices row yet; those rows are never deleted.
function projectBillingMap() {
  const map = new Map();
  // Keep project id as the map key only. Merging row.id (or project_name) onto a
  // load would overwrite load.id, and ticket lookup / invoice line links would
  // use the project id instead of the load id.
  db.prepare('SELECT id, default_rate AS project_default_rate, invoice_min_qty, invoice_billing_mode FROM projects').all()
    .forEach((row) => {
      map.set(row.id, {
        project_default_rate: row.project_default_rate,
        invoice_min_qty: row.invoice_min_qty,
        invoice_billing_mode: row.invoice_billing_mode
      });
    });
  return map;
}

function customerInvoiceWeeks(filter) {
  const f = filter || {};
  const fuelRates = validFuelRates();
  const billing = projectBillingMap();
  const loads = db.prepare(loadQuery + " WHERE l.status = 'approved' ORDER BY l.load_date, p.project_name, l.id").all().map(annotatePay);
  const invoices = new Map();
  // Split invoices (12/4/2026): loads claimed by a live split invoice are grouped under that
  // split instead of the project-week's main invoice. With no splits this changes nothing.
  const claimed = invoiceSplit.claimedLoads(db);
  const splitRows = new Map(invoiceSplit.activeSplits(db).map((row) => [row.id, row]));
  loads.forEach((load) => {
    const billedLoad = Object.assign({}, load, billing.get(load.project_id) || {});
    const splitRow = splitRows.get(claimed.get(load.id)) || null;
    const customerId = splitRow ? Number(splitRow.customer_id) : (Number(billedLoad.project_customer_id) || 0);
    const projectId = splitRow ? Number(splitRow.project_id) : (Number(billedLoad.project_id) || 0);
    const week = splitRow
      ? (weekBounds(splitRow.week_start) || { start: splitRow.week_start, end: splitRow.week_end, range: 'Undated' })
      : (weekBounds(billedLoad.load_date) || { start: '', end: '', range: 'Undated' });
    if (f.splitId != null && Number(f.splitId) !== (splitRow ? splitRow.id : -1)) return;
    if (f.customerId != null && Number(f.customerId) !== customerId) return;
    if (f.projectId != null && Number(f.projectId) !== projectId) return;
    if (f.weekStart != null && String(f.weekStart) !== week.start) return;
    const key = splitRow ? `split:${splitRow.id}` : `${customerId}:${projectId}:${week.start}`;
    if (!invoices.has(key)) {
      invoices.set(key, {
        key,
        splitId: splitRow ? splitRow.id : null,
        splitRow,
        source: splitRow ? splitRow.source : 'main',
        customerId,
        projectId,
        customer_name: billedLoad.customer_name || 'No shipper',
        address_line1: billedLoad.address_line1 || '',
        address_line2: billedLoad.address_line2 || '',
        poc_name: billedLoad.poc_name || '',
        poc_phone: billedLoad.poc_phone || '',
        poc_email: billedLoad.poc_email || '',
        terms: billedLoad.terms || '',
        project_name: billedLoad.project_name || billedLoad.project_short_name || 'Unassigned',
        display_name: billedLoad.project_display || 'Unassigned',
        invoice_min_qty: billedLoad.invoice_min_qty,
        invoice_billing_mode: billedLoad.invoice_billing_mode || 'actual',
        week,
        loads: [],
        projects: [],
        totals: emptyInvoiceTotals(),
        loadCount: 0
      });
    }
    const invoice = invoices.get(key);
    const line = invoiceLineFor(billedLoad, fuelRates);
    invoice.loads.push(line);
    addInvoiceLine(invoice.totals, line);
    invoice.loadCount += 1;
  });
  const projectMarks = db.prepare('SELECT * FROM project_invoices WHERE customer_id = ? AND project_id = ? AND week_start = ?');
  const weekMarks = db.prepare('SELECT * FROM invoice_weeks WHERE customer_id = ? AND week_start = ?');
  const received = db.prepare('SELECT * FROM invoice_tracker WHERE customer_id = ? AND project_id = ? AND week_start = ?');
  return Array.from(invoices.values()).map((invoice) => {
    finishInvoiceTotals(invoice.totals);
    if (invoice.splitRow) {
      const split = invoice.splitRow;
      invoice.mark = {
        invoiced_at: split.invoiced_at, invoiced_by_name: split.invoiced_by_name, invoiced_amount: split.amount,
        paid_at: split.paid_at, paid_by_name: split.paid_by_name
      };
      invoice.legacyWeekMark = false;
      invoice.status = customerInvoice.statusFromMark(invoice.mark);
      invoice.external = split.source === 'external';
      invoice.externalNote = split.external_note || '';
      // External invoices keep the amount that was actually billed; only TMS splits flag a changed total.
      invoice.changedSinceInvoiced = !invoice.external && split.amount != null
        && roundMoney(split.amount) !== roundMoney(invoice.totals.total);
      invoice.needsResending = !invoice.external && Number(split.needs_resending) === 1;
      invoice.number = split.invoice_number;
      invoice.invoiceDate = split.invoice_date || '';
      invoice.includeTickets = Number(split.include_tickets) !== 0;
      invoice.amountReceived = split.amount_received != null ? Number(split.amount_received) : null;
      invoice.amountInvoicedRecorded = split.amount != null ? Number(split.amount) : null;
      invoice.receivedBy = split.received_by_name || '';
      invoice.receivedAt = split.received_at || '';
      invoice.trackerInvoiceNumber = split.invoice_number;
      invoice.projects = [{
        projectId: invoice.projectId, display_name: invoice.display_name, project_name: invoice.project_name,
        loads: invoice.loads, totals: invoice.totals, amountReceived: invoice.amountReceived,
        amountInvoiced: invoice.amountInvoicedRecorded, receivedBy: invoice.receivedBy, receivedAt: invoice.receivedAt
      }];
      invoice.received = invoice.amountReceived || 0;
      return invoice;
    }
    const projectMark = invoice.week.start ? (projectMarks.get(invoice.customerId, invoice.projectId, invoice.week.start) || null) : null;
    const weekMark = invoice.week.start ? (weekMarks.get(invoice.customerId, invoice.week.start) || null) : null;
    invoice.mark = projectMark || weekMark || null;
    invoice.legacyWeekMark = !!(!projectMark && weekMark);
    invoice.status = customerInvoice.statusFromMark(invoice.mark);
    invoice.changedSinceInvoiced = !!(invoice.mark && invoice.mark.invoiced_at && invoice.mark.invoiced_amount != null
      && roundMoney(invoice.mark.invoiced_amount) !== roundMoney(invoice.totals.total));
    invoice.needsResending = !!(projectMark && Number(projectMark.needs_resending) === 1 && projectMark.invoiced_at);
    invoice.number = (projectMark && projectMark.invoice_number) || '';
    invoice.invoiceDate = (projectMark && projectMark.invoice_date) || '';
    invoice.includeTickets = projectMark ? Number(projectMark.include_tickets) !== 0 : true;
    const row = invoice.week.start ? received.get(invoice.customerId, invoice.projectId, invoice.week.start) : null;
    invoice.amountReceived = row && row.amount_received != null ? Number(row.amount_received) : null;
    invoice.amountInvoicedRecorded = row && row.amount_invoiced != null ? Number(row.amount_invoiced) : (invoice.mark && invoice.mark.invoiced_amount != null ? Number(invoice.mark.invoiced_amount) : null);
    invoice.receivedBy = row ? row.updated_by_name : '';
    invoice.receivedAt = row ? row.updated_at : '';
    invoice.trackerInvoiceNumber = (row && row.invoice_number) || invoice.number;
    // Keep a one-item projects array so older tracker templates/tests can still iterate it.
    invoice.projects = [{
      projectId: invoice.projectId,
      display_name: invoice.display_name,
      project_name: invoice.project_name,
      loads: invoice.loads,
      totals: invoice.totals,
      amountReceived: invoice.amountReceived,
      amountInvoiced: invoice.amountInvoicedRecorded,
      receivedBy: invoice.receivedBy,
      receivedAt: invoice.receivedAt
    }];
    invoice.received = invoice.amountReceived || 0;
    return invoice;
  }).sort((a, b) => (b.week.start || '').localeCompare(a.week.start || '')
    || a.customer_name.localeCompare(b.customer_name)
    || a.project_name.localeCompare(b.project_name)
    || (a.splitId || 0) - (b.splitId || 0));
}

const INVOICE_STATUS_LABELS = { open: 'Not invoiced', invoiced: 'Invoiced', paid: 'Paid' };
app.locals.invoiceStatusLabel = (status) => INVOICE_STATUS_LABELS[status] || 'Not invoiced';

function settlementTotals(group) {
  const loads = group.loads;
  group.qty = loads.reduce((sum, load) => sum + (Number(load.weight_quantity) || 0), 0);
  group.total = loads.reduce((sum, load) => sum + load.payInfo.pay, 0);
  group.base = loads.reduce((sum, load) => sum + load.payInfo.base, 0);
  group.drive = loads.reduce((sum, load) => sum + load.payInfo.drive, 0);
  group.self = loads.reduce((sum, load) => sum + load.payInfo.self, 0);
  group.detention = loads.reduce((sum, load) => sum + load.payInfo.detention, 0);
  group.totalLoadPay = loads.reduce((sum, load) => sum + loadTotalAmount(load), 0);
  return group;
}

// One driver + week, for the PDF: kind 'final' (finalized loads) or 'pending' (approved, not finalized).
function settlementWeekFor(driverId, weekStart, kind) {
  const week = weekBounds(weekStart);
  if (!week || week.start !== String(weekStart || '')) return null;
  const driver = db.prepare("SELECT id, name, pay_percentage FROM users WHERE id = ? AND role = 'driver'").get(driverId);
  if (!driver) return null;
  const finalizedRow = db.prepare("SELECT * FROM driver_settlements WHERE driver_id = ? AND week_start = ? AND status = 'approved'").get(driver.id, week.start);
  const final = kind !== 'pending';
  if (final && !finalizedRow) return null;
  const loads = db.prepare(loadQuery + `
    WHERE l.driver_id = ? AND l.status = 'approved' AND IFNULL(l.settlement_status, '') ${final ? "= 'approved'" : "!= 'approved'"}
      AND l.load_date >= ? AND l.load_date <= ?
    ORDER BY l.load_date, l.id
  `).all(driver.id, week.start, week.end).map((load) => Object.assign({}, load, { payInfo: calcDriverPay(load) }));
  // A finalized week with no loads is a valid $0 settlement ("No loads").
  if (!loads.length && !(final && finalizedRow)) return null;
  return settlementTotals({ driver, week, loads, final, finalizedRow, noLoads: !loads.length });
}

function pdfUsd(value) { return moneyInput.usd(Number(value) || 0); }
function pdfDate(value) { return loadDate.formatLoadDate(value) || '—'; }
function pdfStamp(value) { return value ? `${auditStamp(value)} UTC` : ''; }

function settlementPdf(group) {
  const pdf = new SimplePdf({ footer: `DT1 Logistics · Contractor Settlement · ${group.driver.name} · Week of ${group.week.range}` });
  pdf.heading('DT1 Logistics');
  pdf.para('Contractor Settlement', { size: 13, bold: true });
  pdf.gap(4);
  pdf.para(`Contractor: ${group.driver.name}`, { bold: true });
  pdf.para(`Work week (Monday–Sunday, by Load Date): ${group.week.range}, ${group.week.start.slice(0, 4)}`);
  if (group.final) {
    const row = group.finalizedRow || {};
    pdf.para(`Status: Finalized${row.approved_by_name ? ' by ' + row.approved_by_name : ''}${row.approved_at ? ' on ' + pdfStamp(row.approved_at) : ''}`);
  } else {
    pdf.para('Status: NOT FINALIZED (draft for review; amounts may still change)', { bold: true });
  }
  pdf.gap(6);
  if (!group.loads.length) {
    pdf.para('No loads – $0.00', { size: 13, bold: true });
    pdf.gap(6);
    pdf.totals([
      ['Loads', '0'],
      ['CONTRACTOR PAY', pdfUsd(0), true]
    ]);
    return pdf.toBuffer();
  }
  pdf.table([
    { label: 'Load #', width: 58 },
    { label: 'Date', width: 46 },
    { label: 'Ticket #', width: 42 },
    { label: 'Project', width: 62 },
    { label: 'Qty', width: 32, align: 'right' },
    { label: 'Rate', width: 40, align: 'right' },
    { label: 'Pay Basis', width: 58 },
    { label: 'Drive Time', width: 48, align: 'right' },
    { label: 'Self Load', width: 44, align: 'right' },
    { label: 'Detention', width: 46, align: 'right' },
    { label: 'Contractor Pay', width: 48, align: 'right' }
  ], group.loads.map((load) => [
    loadNumber.displayLoadNumber(load.load_number), pdfDate(load.load_date), load.ticket_number || '—', load.project_display || '—',
    load.weight_quantity != null ? String(load.weight_quantity) : '—', pdfUsd(load.rate), load.payInfo.basis,
    pdfUsd(load.payInfo.drive), pdfUsd(load.payInfo.self), pdfUsd(load.payInfo.detention), pdfUsd(load.payInfo.pay)
  ]));
  pdf.totals([
    ['Loads', String(group.loads.length)],
    ['Qty/Wet Ton', String(roundMoney(group.qty))],
    ['Base', pdfUsd(group.base)],
    ['Drive Time', pdfUsd(group.drive)],
    ['Self Load', pdfUsd(group.self)],
    ['Detention', pdfUsd(group.detention)],
    ['CONTRACTOR PAY', pdfUsd(group.total), true]
  ]);
  pdf.gap(6);
  pdf.para('Percentage loads pay the contractor\'s pay percentage of Qty × Rate and of the drive-time fee. Flat / daily-rate loads include the full drive-time fee.', { size: 8, gray: true });
  pdf.para('Self load and detention are added in full. Fuel surcharge is not included in contractor pay.', { size: 8, gray: true });
  return pdf.toBuffer();
}

function ticketsForInvoice(invoice) {
  const out = [];
  (invoice.loads || []).forEach((load) => {
    const docs = db.prepare('SELECT id, filename, original_name, file_blob FROM documents WHERE load_id = ? ORDER BY id').all(load.id);
    docs.forEach((doc) => {
      out.push({
        ticket_number: load.ticket_number || '',
        filename: doc.filename,
        original_name: doc.original_name,
        buffer: doc.file_blob
      });
    });
  });
  return out;
}

async function invoicePdf(invoice, opts) {
  const o = opts || {};
  const includeTickets = o.includeTickets !== false && o.includeTickets !== 0 && o.includeTickets !== '0';
  return customerInvoicePdf.buildCustomerInvoicePdf(invoice, {
    settings: customerInvoice.readSettings(db),
    includeTickets,
    tickets: includeTickets ? ticketsForInvoice(invoice) : []
  });
}

function sendPdf(res, filename, buffer, inline) {
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${String(filename).replace(/[\r\n"\\]+/g, '').replace(/[^A-Za-z0-9._ -]+/g, '-')}"`);
  res.set('Cache-Control', 'private, no-store');
  return res.send(buffer);
}

app.get('/settlements', requireAuth, (req, res) => {
  const isAdmin = req.session.user.role === 'admin';
  const approvedWeeks = approvedSettlementWeeks(isAdmin ? null : req.session.user.id).map(settlementTotals);
  const pendingWeeks = isAdmin ? pendingSettlementWeeks().map(settlementTotals) : [];
  const finalizeAllResult = req.session.finalizeAllResult || null;
  if (req.session && Object.prototype.hasOwnProperty.call(req.session, 'finalizeAllResult')) {
    delete req.session.finalizeAllResult;
  }
  const payChangeNotices = req.session.payChangeNotices || [];
  if (req.session && Object.prototype.hasOwnProperty.call(req.session, 'payChangeNotices')) {
    delete req.session.payChangeNotices;
  }
  res.render('settlements', {
    user: req.session.user,
    pendingWeeks,
    pendingWeekBuckets: isAdmin ? pendingWeekBuckets(pendingWeeks) : [],
    approvedWeeks,
    saved: req.query.saved || '',
    error: req.query.error || '',
    finalizeAllResult,
    payChangeNotices
  });
});

app.get('/settlements/pdf', requireAuth, (req, res) => {
  const isAdmin = req.session.user.role === 'admin';
  const kind = isAdmin && req.query.kind === 'pending' ? 'pending' : 'final';
  const driverId = isAdmin ? parseInt(req.query.driver_id, 10) : req.session.user.id;
  const group = settlementWeekFor(driverId, req.query.week_start, kind);
  if (!group) return res.status(404).send('Not found');
  const name = `DT1-settlement-${group.driver.name}-${group.week.start}${kind === 'pending' ? '-DRAFT' : ''}.pdf`;
  return sendPdf(res, name, settlementPdf(group), req.query.inline === '1');
});

function markInvoicesNeedingResend(loads, week) {
  if (!week || !week.start || !Array.isArray(loads) || !loads.length) return;
  invoiceSplit.flagNeedsResending(db, loads.map((load) => load.id));
  const seen = new Set();
  const findProjectMark = db.prepare('SELECT * FROM project_invoices WHERE customer_id = ? AND project_id = ? AND week_start = ?');
  const flagProject = db.prepare('UPDATE project_invoices SET needs_resending = 1 WHERE id = ?');
  const findWeekMark = db.prepare('SELECT * FROM invoice_weeks WHERE customer_id = ? AND week_start = ?');
  const insertFromWeek = db.prepare(`
    INSERT INTO project_invoices (
      customer_id, project_id, week_start, week_end,
      invoiced_at, invoiced_by, invoiced_by_name, invoiced_amount,
      paid_at, paid_by, paid_by_name, migrated_from_invoice_week, needs_resending
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)
    ON CONFLICT(customer_id, project_id, week_start) DO UPDATE SET needs_resending = 1
  `);
  loads.forEach((load) => {
    const customerId = Number(load.project_customer_id) || 0;
    const projectId = Number(load.project_id) || 0;
    const key = `${customerId}:${projectId}`;
    if (seen.has(key)) return;
    seen.add(key);
    const projectMark = findProjectMark.get(customerId, projectId, week.start);
    if (projectMark) {
      if (projectMark.invoiced_at) flagProject.run(projectMark.id);
      return;
    }
    const weekMark = findWeekMark.get(customerId, week.start);
    if (weekMark && weekMark.invoiced_at) {
      insertFromWeek.run(
        customerId, projectId, week.start, week.end,
        weekMark.invoiced_at, weekMark.invoiced_by, weekMark.invoiced_by_name, null,
        weekMark.paid_at, weekMark.paid_by, weekMark.paid_by_name
      );
    }
  });
}

function finalizeDriverSettlementRow(driverId, week, actorId, name) {
  const updated = db.prepare(`
    UPDATE driver_settlements
    SET week_end = ?, status = 'approved', approved_by = ?, approved_by_name = ?, approved_at = CURRENT_TIMESTAMP
    WHERE driver_id = ? AND week_start = ? AND status = 'reopened'
  `).run(week.end, actorId, name, driverId, week.start);
  if (updated.changes) return { changes: updated.changes, refinalized: true };
  const inserted = db.prepare(`
    INSERT INTO driver_settlements (driver_id, week_start, week_end, status, approved_by, approved_by_name, approved_at)
    VALUES (?, ?, ?, 'approved', ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(driver_id, week_start) DO NOTHING
  `).run(driverId, week.start, week.end, actorId, name);
  return { changes: inserted.changes, refinalized: false };
}

app.post('/settlements/approve-week', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/settlements');
  const driverId = parseInt(req.body.driver_id, 10);
  const week = weekBounds(req.body.week_start);
  if (!Number.isInteger(driverId) || !week || week.start !== String(req.body.week_start || '')) {
    return res.redirect('/settlements');
  }
  const existing = existingDriverSettlement(driverId, week.start);
  if (existing && existing.status === 'approved') return res.redirect('/settlements');
  const wasReopened = !!(existing && existing.status === 'reopened');
  const loads = db.prepare(loadQuery + `
    WHERE l.driver_id = ? AND l.status = 'approved' AND IFNULL(l.settlement_status, '') != 'approved'
    ORDER BY l.load_date, l.id
  `).all(driverId).filter((load) => {
    const bounds = weekBounds(load.load_date);
    return bounds && bounds.start === week.start;
  });
  if (!loads.length && !wasReopened) return res.redirect('/settlements');
  const newPay = roundMoney(loads.reduce((sum, load) => sum + calcDriverPay(load).pay, 0));
  const mark = db.prepare(`UPDATE loads SET settlement_status = 'approved' WHERE id = ?`);
  const saveWeek = db.transaction(() => {
    loads.forEach((load) => mark.run(load.id));
    finalizeDriverSettlementRow(driverId, week, req.session.user.id, actorName(req));
  });
  saveWeek();
  logAudit(req, 'Finalized weekly settlement', 'driver_settlement', driverId, `Week of ${week.range} · ${loads.length} load${loads.length === 1 ? '' : 's'} locked`);
  const settledEntry = db.prepare(`INSERT INTO audit_log (actor_id, actor_name, action, entity_type, entity_id, detail) VALUES (?, ?, 'Settled', 'load', ?, ?)`);
  loads.forEach((load) => settledEntry.run(req.session.user.id, actorName(req), load.id, `Weekly settlement finalized (week of ${week.range}); load locked`));
  if (wasReopened && existing.prior_driver_pay != null && newPay !== roundMoney(existing.prior_driver_pay)) {
    const prior = roundMoney(existing.prior_driver_pay);
    const driver = db.prepare('SELECT name FROM users WHERE id = ?').get(driverId);
    const driverName = (driver && driver.name) || 'Contractor';
    req.session.payChangeNotices = [{ driverId, driverName, weekRange: week.range, from: prior, to: newPay }];
    logAudit(req, 'Settlement pay changed after reopen', 'driver_settlement', driverId,
      `Week of ${week.range} · Contractor pay changed from ${moneyInput.usd(prior)} to ${moneyInput.usd(newPay)} after reopen`);
  }
  res.redirect('/settlements?saved=week');
});

app.post('/settlements/reopen-week', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/settlements');
  const driverId = parseInt(req.body.driver_id, 10);
  const week = weekBounds(req.body.week_start);
  if (!Number.isInteger(driverId) || !week || week.start !== String(req.body.week_start || '')) {
    return res.redirect('/settlements');
  }
  const reason = String(req.body.reason || '').trim().slice(0, 2000);
  if (!reason) return res.redirect('/settlements?error=reopen-reason');
  const existing = db.prepare("SELECT * FROM driver_settlements WHERE driver_id = ? AND week_start = ? AND status = 'approved'").get(driverId, week.start);
  if (!existing) return res.redirect('/settlements');
  const loads = db.prepare(loadQuery + `
    WHERE l.driver_id = ? AND l.settlement_status = 'approved'
    ORDER BY l.load_date, l.id
  `).all(driverId).filter((load) => {
    const bounds = weekBounds(load.load_date);
    return bounds && bounds.start === week.start;
  });
  const priorPay = roundMoney(loads.reduce((sum, load) => sum + calcDriverPay(load).pay, 0));
  const unlock = db.prepare(`UPDATE loads SET settlement_status = NULL WHERE id = ? AND settlement_status = 'approved'`);
  const reopenRow = db.prepare(`
    UPDATE driver_settlements
    SET status = 'reopened',
        reopened_at = CURRENT_TIMESTAMP,
        reopened_by = ?,
        reopened_by_name = ?,
        reopened_reason = ?,
        prior_driver_pay = ?
    WHERE id = ? AND status = 'approved'
  `);
  const loadHistory = db.prepare(`
    INSERT INTO audit_log (actor_id, actor_name, action, entity_type, entity_id, detail)
    VALUES (?, ?, 'Reopened', 'load', ?, ?)
  `);
  const actorId = req.session.user.id;
  const name = actorName(req);
  db.transaction(() => {
    loads.forEach((load) => unlock.run(load.id));
    reopenRow.run(actorId, name, reason, priorPay, existing.id);
    markInvoicesNeedingResend(loads, week);
    loads.forEach((load) => loadHistory.run(actorId, name, load.id, `Weekly settlement reopened (week of ${week.range}): ${reason}`));
  })();
  logAudit(req, 'Reopened weekly settlement', 'driver_settlement', driverId,
    `Week of ${week.range} · Prior pay ${moneyInput.usd(priorPay)} · ${loads.length} load${loads.length === 1 ? '' : 's'} unlocked · Reason: ${reason}`);
  res.redirect('/settlements?saved=reopened');
});

// Active drivers for Finalize All: role is driver and status is not inactive.
// NULL status is treated as active, matching the Drivers list and load-form picker.
function activeDrivers() {
  return db.prepare(`
    SELECT id, name, pay_percentage, status
    FROM users
    WHERE role = 'driver' AND IFNULL(status, 'active') != 'inactive'
    ORDER BY name
  `).all();
}

function loadsInWeek(driverId, week, sqlExtra) {
  return db.prepare(loadQuery + `
    WHERE l.driver_id = ? AND l.load_date >= ? AND l.load_date <= ?` + (sqlExtra || '') + `
    ORDER BY l.load_date, l.id
  `).all(driverId, week.start, week.end);
}

function unfinishedLoadsForWeek(driverId, week) {
  // Not yet Approved for Settlement: drafts (including assigned and Draft – Rejected),
  // submitted, and Accepted ("Approved") loads. Already-AFS or Settled loads are not unfinished.
  return loadsInWeek(driverId, week, " AND l.status != 'approved'");
}

function pendingApprovedLoadsForWeek(driverId, week) {
  return loadsInWeek(driverId, week, " AND l.status = 'approved' AND IFNULL(l.settlement_status, '') != 'approved'");
}

function existingDriverSettlement(driverId, weekStart) {
  return db.prepare('SELECT * FROM driver_settlements WHERE driver_id = ? AND week_start = ?').get(driverId, weekStart) || null;
}

function classifyFinalizeDriver(driver, week) {
  const existing = existingDriverSettlement(driver.id, week.start);
  if (existing && existing.status === 'approved') return { status: 'already', driver, settlement: existing, loads: [] };
  const unfinished = unfinishedLoadsForWeek(driver.id, week);
  if (unfinished.length) return { status: 'skipped', driver, loads: unfinished };
  const pending = pendingApprovedLoadsForWeek(driver.id, week);
  if (pending.length) return { status: 'ready', driver, settlement: existing, loads: pending };
  return { status: 'noLoads', driver, settlement: existing, loads: [] };
}

function pendingWeekBuckets(pendingWeeks) {
  const weeks = new Map();
  (pendingWeeks || []).forEach((group) => {
    const start = (group.week && group.week.start) || '';
    if (!weeks.has(start)) weeks.set(start, { week: group.week, groups: [] });
    weeks.get(start).groups.push(group);
  });
  return Array.from(weeks.values()).sort((a, b) => String((b.week && b.week.start) || '').localeCompare(String((a.week && a.week.start) || ''))).map((bucket) => {
    const week = bucket.week && bucket.week.start ? weekBounds(bucket.week.start) : null;
    bucket.preview = week ? finalizeAllPreview(week) : { ready: [], skipped: [], noLoads: [], already: [] };
    return bucket;
  });
}

function finalizeAllPreview(week) {
  const ready = [];
  const skipped = [];
  const noLoads = [];
  const already = [];
  activeDrivers().forEach((driver) => {
    const row = classifyFinalizeDriver(driver, week);
    if (row.status === 'already') already.push(row);
    else if (row.status === 'skipped') skipped.push(row);
    else if (row.status === 'ready') ready.push(row);
    else noLoads.push(row);
  });
  return { ready, skipped, noLoads, already };
}

function insertDriverSettlement(driverId, week, actorId, actorName) {
  return finalizeDriverSettlementRow(driverId, week, actorId, actorName);
}

function unfinishedLoadSummary(load) {
  const label = loadStatusLabel(load.status, load.settlement_status, load);
  const number = loadNumber.displayLoadNumber(load.load_number) || (load.ticket_number ? `Ticket ${load.ticket_number}` : `Load #${load.id}`);
  return `${number} (${label})`;
}

app.post('/settlements/finalize-all', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/settlements');
  const week = weekBounds(req.body.week_start);
  if (!week) return res.redirect('/settlements');
  const preview = finalizeAllPreview(week);
  const actorId = req.session.user.id;
  const name = actorName(req);
  const mark = db.prepare(`UPDATE loads SET settlement_status = 'approved' WHERE id = ? AND status = 'approved' AND IFNULL(settlement_status, '') != 'approved'`);
  const applied = { ready: [], noLoads: [], skipped: preview.skipped, already: preview.already, payChanges: [] };
  const saveAll = db.transaction(() => {
    preview.ready.forEach((row) => {
      const existing = existingDriverSettlement(row.driver.id, week.start);
      if (existing && existing.status === 'approved') {
        applied.already.push(row);
        return;
      }
      row.loads.forEach((load) => mark.run(load.id));
      const inserted = insertDriverSettlement(row.driver.id, week, actorId, name);
      if (!inserted.changes) {
        applied.already.push(row);
        return;
      }
      if (existing && existing.status === 'reopened' && existing.prior_driver_pay != null) {
        const newPay = roundMoney(row.loads.reduce((sum, load) => sum + calcDriverPay(load).pay, 0));
        const prior = roundMoney(existing.prior_driver_pay);
        if (newPay !== prior) {
          applied.payChanges.push({ driverId: row.driver.id, driverName: row.driver.name, weekRange: week.range, from: prior, to: newPay });
        }
      }
      applied.ready.push(row);
    });
    preview.noLoads.forEach((row) => {
      const existing = existingDriverSettlement(row.driver.id, week.start);
      if (existing && existing.status === 'approved') {
        applied.already.push(row);
        return;
      }
      const inserted = insertDriverSettlement(row.driver.id, week, actorId, name);
      if (!inserted.changes) {
        applied.already.push(row);
        return;
      }
      if (existing && existing.status === 'reopened' && existing.prior_driver_pay != null) {
        const prior = roundMoney(existing.prior_driver_pay);
        if (prior !== 0) {
          applied.payChanges.push({ driverId: row.driver.id, driverName: row.driver.name, weekRange: week.range, from: prior, to: 0 });
        }
      }
      applied.noLoads.push(row);
    });
  });
  saveAll();
  applied.payChanges.forEach((change) => {
    logAudit(req, 'Settlement pay changed after reopen', 'driver_settlement', change.driverId,
      `Week of ${change.weekRange} · Contractor pay changed from ${moneyInput.usd(change.from)} to ${moneyInput.usd(change.to)} after reopen`);
  });
  const finalizedCount = applied.ready.length + applied.noLoads.length;
  const loadCount = applied.ready.reduce((sum, row) => sum + row.loads.length, 0);
  logAudit(req, 'Finalized all weekly settlements', 'driver_settlement', null,
    `Week of ${week.range} · ${finalizedCount} settlement${finalizedCount === 1 ? '' : 's'} (${applied.noLoads.length} with no loads at $0.00, ${loadCount} load${loadCount === 1 ? '' : 's'} locked) · ${applied.skipped.length} skipped · ${applied.already.length} already finalized`);
  applied.ready.forEach((row) => {
    logAudit(req, 'Finalized weekly settlement', 'driver_settlement', row.driver.id,
      `Week of ${week.range} · ${row.loads.length} load${row.loads.length === 1 ? '' : 's'} locked`);
  });
  applied.noLoads.forEach((row) => {
    logAudit(req, 'Finalized weekly settlement', 'driver_settlement', row.driver.id,
      `Week of ${week.range} · No loads – $0.00`);
  });
  const settledEntry = db.prepare(`INSERT INTO audit_log (actor_id, actor_name, action, entity_type, entity_id, detail) VALUES (?, ?, 'Settled', 'load', ?, ?)`);
  applied.ready.forEach((row) => {
    row.loads.forEach((load) => settledEntry.run(actorId, name, load.id, `Weekly settlement finalized (week of ${week.range}); load locked`));
  });
  req.session.finalizeAllResult = {
    weekStart: week.start,
    weekRange: week.range,
    finalized: applied.ready.map((row) => ({ id: row.driver.id, name: row.driver.name, loadCount: row.loads.length })),
    noLoads: applied.noLoads.map((row) => ({ id: row.driver.id, name: row.driver.name })),
    already: applied.already.map((row) => ({ id: row.driver.id, name: row.driver.name })),
    payChanges: applied.payChanges,
    skipped: applied.skipped.map((row) => ({
      id: row.driver.id,
      name: row.driver.name,
      loads: row.loads.map((load) => ({
        id: load.id,
        summary: unfinishedLoadSummary(load)
      }))
    }))
  };
  res.redirect('/settlements?saved=finalize-all');
});

app.get('/invoices', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/settlements');
  const tab = req.query.tab === 'tracker' ? 'tracker' : 'invoices';
  const statusFilter = ['open', 'invoiced', 'paid'].includes(req.query.status) ? req.query.status : '';
  let invoices = customerInvoiceWeeks();
  const loadSplitCount = {};
  invoices.forEach((invoice) => {
    if (!invoice.splitId) return;
    const key = `${invoice.customerId}:${invoice.projectId}:${invoice.week.start}`;
    loadSplitCount[key] = (loadSplitCount[key] || 0) + 1;
  });
  if (statusFilter) invoices = invoices.filter((invoice) => invoice.status === statusFilter);
  const fuelRates = validFuelRates();
  const latestFuel = fuelRates[0] || null;
  res.render('invoices', {
    user: req.session.user,
    tab,
    statusFilter,
    invoices,
    surchargePercent: latestFuel ? latestFuel.surcharge_percent : 0,
    fuelRate: latestFuel,
    saved: req.query.saved || '',
    error: req.query.error || '',
    loadSplitCount
  });
});

function invoiceParams(source) {
  const customerId = parseInt(source.customer_id, 10);
  const projectId = parseInt(source.project_id, 10);
  const week = weekBounds(source.week_start);
  if (!Number.isInteger(customerId) || customerId < 0 || !Number.isInteger(projectId) || projectId < 0
    || !week || week.start !== String(source.week_start || '')) return null;
  return { customerId, projectId, week };
}

// The project-week's main invoice: every Approved load that is not on a split invoice.
function findProjectInvoice(params) {
  return customerInvoiceWeeks({
    customerId: params.customerId, projectId: params.projectId, weekStart: params.week.start
  }).find((invoice) => !invoice.splitId) || null;
}

function findSplitInvoice(splitId) {
  const id = parseInt(splitId, 10);
  if (!Number.isInteger(id) || id < 1) return null;
  return customerInvoiceWeeks({ splitId: id })[0] || null;
}

function invoicePdfQuery(invoice, includeTickets) {
  const tickets = includeTickets ? '1' : '0';
  return `/invoices/pdf?customer_id=${invoice.customerId}&project_id=${invoice.projectId}&week_start=${invoice.week.start}&tickets=${tickets}`;
}

app.get('/invoices/pdf', requireAuth, async (req, res) => {
  if (req.session.user.role !== 'admin') return res.status(404).send('Not found');
  let invoice;
  if (req.query.split_id != null) {
    // A split invoice billed outside the TMS has no TMS PDF.
    invoice = findSplitInvoice(req.query.split_id);
    if (!invoice || invoice.external) return res.status(404).send('Not found');
  } else {
    const params = invoiceParams(req.query);
    if (!params) return res.status(404).send('Not found');
    invoice = findProjectInvoice(params);
  }
  if (!invoice) return res.status(404).send('Not found');
  const includeTickets = req.query.tickets == null ? invoice.includeTickets : (req.query.tickets !== '0');
  const filename = invoice.number
    ? customerInvoicePdf.invoiceFileName(invoice)
    : `DT1-${invoice.customerId}-${invoice.projectId}-${invoice.week.start.replace(/-/g, '')}.pdf`;
  try {
    const pdf = await invoicePdf(invoice, { includeTickets });
    return sendPdf(res, filename, pdf, req.query.inline === '1');
  } catch (err) {
    console.error('Unable to generate invoice PDF:', err);
    return res.status(500).send('Unable to generate invoice PDF');
  }
});

app.post('/invoices/generate', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/settlements');
  const params = invoiceParams(req.body);
  if (!params) return res.redirect('/invoices');
  const invoice = findProjectInvoice(params);
  if (!invoice) return res.redirect('/invoices');
  const paidBlock = customerPayment.invoicePaymentBlock(db, invoice.loads);
  if (paidBlock) return res.redirect('/invoices?error=load-customer-paid');
  const includeTickets = formFlag.isOn(req.body.include_tickets);
  const result = customerInvoice.applyMark(db, {
    customerId: params.customerId,
    projectId: params.projectId,
    week: params.week,
    mark: 'generate',
    amount: invoice.totals.total,
    includeTickets,
    actorId: req.session.user.id,
    actorName: actorName(req)
  });
  logAudit(req, 'Invoice generated', 'project_invoice', params.projectId,
    `${invoice.customer_name} · ${invoice.project_name} · week of ${params.week.range}: ${result.detail}`);
  res.redirect(invoicePdfQuery(invoice, includeTickets));
});

app.post('/invoices/mark', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/settlements');
  const params = invoiceParams(req.body);
  const back = `/invoices${req.body.return_tab === 'tracker' ? '?tab=tracker&' : '?'}`;
  if (!params) return res.redirect('/invoices');
  const invoice = findProjectInvoice(params);
  if (!invoice) return res.redirect('/invoices');
  const mark = String(req.body.mark || '');
  if (!['invoiced', 'paid', 'unpaid', 'open'].includes(mark)) return res.redirect('/invoices');
  if ((mark === 'invoiced' || mark === 'paid') && !invoice.mark?.invoiced_at) {
    const paidBlock = customerPayment.invoicePaymentBlock(db, invoice.loads);
    if (paidBlock) return res.redirect('/invoices?error=load-customer-paid');
  }
  try {
    const result = customerInvoice.applyMark(db, {
      customerId: params.customerId,
      projectId: params.projectId,
      week: params.week,
      mark,
      amount: invoice.totals.total,
      actorId: req.session.user.id,
      actorName: actorName(req)
    });
    logAudit(req, 'Invoice status', 'project_invoice', params.projectId,
      `${invoice.customer_name} · ${invoice.project_name} · week of ${params.week.range}: ${result.detail}`);
  } catch (err) {
    return res.redirect('/invoices');
  }
  res.redirect(`${back}saved=marked`);
});

// ---- Split invoices (12/4/2026) ----------------------------------------------------------------
// Pick loads on a project-week and put them on their own invoice (TMS-generated, or recorded as
// already invoiced outside the TMS). The remaining loads stay on the project-week's main invoice.
function splitSelection(req) {
  const params = invoiceParams(req.body);
  if (!params) return { redirect: '/invoices' };
  const main = findProjectInvoice(params);
  if (!main) return { redirect: '/invoices' };
  const back = (error) => `/invoices?error=${error}#invoice-${params.customerId}-${params.projectId}-${params.week.start}`;
  if (main.status !== 'open') return { redirect: back('split-main-invoiced') };
  const loadIds = invoiceSplit.parseLoadIds(req.body.load_ids);
  if (!loadIds.length) return { redirect: back('split-no-loads') };
  const picked = main.loads.filter((load) => loadIds.includes(load.id));
  const totals = emptyInvoiceTotals();
  picked.forEach((load) => addInvoiceLine(totals, load));
  finishInvoiceTotals(totals);
  return { params, main, loadIds, picked, total: totals.total, back };
}

const SPLIT_ERROR_CODES = ['number-required', 'number-invalid', 'number-official', 'number-in-use', 'no-loads', 'bad-loads', 'already-claimed', 'bad-amount'];

app.post('/invoices/split/generate', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/settlements');
  const sel = splitSelection(req);
  if (sel.redirect) return res.redirect(sel.redirect);
  const paidBlock = customerPayment.invoicePaymentBlock(db, sel.picked);
  if (paidBlock) return res.redirect(sel.back('load-customer-paid'));
  const includeTickets = formFlag.isOn(req.body.include_tickets);
  let split;
  try {
    split = invoiceSplit.createSplit(db, {
      source: 'tms', customerId: sel.params.customerId, projectId: sel.params.projectId, week: sel.params.week,
      loadIds: sel.loadIds, allowedLoadIds: sel.main.loads.map((load) => load.id), amount: sel.total,
      includeTickets, actorId: req.session.user.id, actorName: actorName(req)
    });
  } catch (err) {
    return res.redirect(sel.back(SPLIT_ERROR_CODES.includes(err.code) ? `split-${err.code}` : 'split-failed'));
  }
  logAudit(req, 'Invoice split generated', 'split_invoice', split.id,
    `${sel.main.customer_name} · ${sel.main.project_name} · week of ${sel.params.week.range}: Generated invoice ${split.invoice_number} (${customerInvoice.formatUsd(sel.total)}) for ${sel.loadIds.length} selected load${sel.loadIds.length === 1 ? '' : 's'}`);
  res.redirect(`/invoices/pdf?split_id=${split.id}&tickets=${includeTickets ? '1' : '0'}`);
});

app.post('/invoices/split/external', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/settlements');
  const sel = splitSelection(req);
  if (sel.redirect) return res.redirect(sel.redirect);
  const paidBlock = customerPayment.invoicePaymentBlock(db, sel.picked);
  if (paidBlock) return res.redirect(sel.back('load-customer-paid'));
  const amount = parseOptionalMoney(req.body.external_amount);
  let split;
  try {
    split = invoiceSplit.createSplit(db, {
      source: 'external', customerId: sel.params.customerId, projectId: sel.params.projectId, week: sel.params.week,
      loadIds: sel.loadIds, allowedLoadIds: sel.main.loads.map((load) => load.id),
      number: req.body.external_number, amount, note: req.body.external_note,
      actorId: req.session.user.id, actorName: actorName(req)
    });
  } catch (err) {
    return res.redirect(sel.back(SPLIT_ERROR_CODES.includes(err.code) ? `split-${err.code}` : 'split-failed'));
  }
  logAudit(req, 'Invoice recorded as billed outside the TMS', 'split_invoice', split.id,
    `${sel.main.customer_name} · ${sel.main.project_name} · week of ${sel.params.week.range}: ${split.invoice_number} (${customerInvoice.formatUsd(split.amount)}) for ${sel.loadIds.length} load${sel.loadIds.length === 1 ? '' : 's'} (TMS-calculated ${customerInvoice.formatUsd(sel.total)})${split.external_note ? ` · ${split.external_note}` : ''}`);
  res.redirect(`/invoices?saved=split-external#invoice-split-${split.id}`);
});

app.post('/invoices/split/regenerate', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/settlements');
  const invoice = findSplitInvoice(req.body.split_id);
  if (!invoice || invoice.external) return res.redirect('/invoices');
  const includeTickets = formFlag.isOn(req.body.include_tickets);
  invoiceSplit.regenerateSplit(db, invoice.splitId, { amount: invoice.totals.total, includeTickets });
  logAudit(req, 'Invoice split generated', 'split_invoice', invoice.splitId,
    `${invoice.customer_name} · ${invoice.project_name} · week of ${invoice.week.range}: Regenerated invoice ${invoice.number} (${customerInvoice.formatUsd(invoice.totals.total)})`);
  res.redirect(`/invoices/pdf?split_id=${invoice.splitId}&tickets=${includeTickets ? '1' : '0'}`);
});

app.post('/invoices/split/mark', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/settlements');
  const invoice = findSplitInvoice(req.body.split_id);
  const mark = String(req.body.mark || '');
  if (!invoice || !['paid', 'unpaid', 'release'].includes(mark)) return res.redirect('/invoices');
  const back = `/invoices${req.body.return_tab === 'tracker' ? '?tab=tracker&' : '?'}`;
  try {
    const result = invoiceSplit.applySplitMark(db, {
      splitId: invoice.splitId, mark, actorId: req.session.user.id, actorName: actorName(req)
    });
    logAudit(req, mark === 'release' ? 'Invoice split released' : 'Invoice status', 'split_invoice', invoice.splitId,
      `${invoice.customer_name} · ${invoice.project_name} · week of ${invoice.week.range}: ${invoice.number} ${result.detail}`);
  } catch (err) {
    return res.redirect(`/invoices?error=${err.code === 'paid' ? 'split-paid' : 'split-failed'}`);
  }
  res.redirect(mark === 'release' ? '/invoices?saved=split-released' : `${back}saved=marked`);
});

app.post('/invoices/split/received', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/settlements');
  const invoice = findSplitInvoice(req.body.split_id);
  if (!invoice) return res.redirect('/invoices?tab=tracker');
  const raw = String(req.body.amount_received == null ? '' : req.body.amount_received).trim();
  const amount = raw === '' ? null : parseOptionalMoney(raw);
  if (raw !== '' && (amount == null || amount < 0)) return res.redirect('/invoices?tab=tracker&saved=bad-amount');
  invoiceSplit.setReceived(db, { splitId: invoice.splitId, amount, actorName: actorName(req) });
  logAudit(req, 'Invoice amount received', 'split_invoice', invoice.splitId,
    `${invoice.number} · ${invoice.project_name} · week of ${invoice.week.range}: ${amount == null ? 'cleared' : moneyInput.usd(amount)}`);
  res.redirect('/invoices?tab=tracker&saved=received');
});

app.post('/invoices/received', requireAuth, (req, res) => {
  if (req.session.user.role !== 'admin') return res.redirect('/settlements');
  const params = invoiceParams(req.body);
  const projectId = parseInt(req.body.project_id, 10);
  if (!params || !Number.isInteger(projectId) || projectId < 0) return res.redirect('/invoices?tab=tracker');
  const raw = String(req.body.amount_received == null ? '' : req.body.amount_received).trim();
  const amount = raw === '' ? null : parseOptionalMoney(raw);
  if (raw !== '' && (amount == null || amount < 0)) return res.redirect('/invoices?tab=tracker&saved=bad-amount');
  db.prepare(`
    INSERT INTO invoice_tracker (customer_id, project_id, week_start, amount_received, updated_by, updated_by_name, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(customer_id, project_id, week_start) DO UPDATE SET
      amount_received = excluded.amount_received, updated_by = excluded.updated_by,
      updated_by_name = excluded.updated_by_name, updated_at = CURRENT_TIMESTAMP
  `).run(params.customerId, projectId, params.week.start, amount, req.session.user.id, actorName(req));
  const project = db.prepare('SELECT display_name FROM projects WHERE id = ?').get(projectId);
  logAudit(req, 'Invoice amount received', 'invoice_week', params.customerId,
    `${project ? project.display_name : 'Project #' + projectId} · week of ${params.week.range}: ${amount == null ? 'cleared' : moneyInput.usd(amount)}`);
  res.redirect('/invoices?tab=tracker&saved=received');
});

function parseRedisUrl(raw) {
  const url = new URL(raw);
  const tlsOn = url.protocol === 'rediss:';
  return {
    host: url.hostname,
    port: Number(url.port) || (tlsOn ? 6380 : 6379),
    username: decodeURIComponent(url.username || ''),
    password: decodeURIComponent(url.password || ''),
    tls: tlsOn
  };
}

function encodeRedisCommand(args) {
  const chunks = [Buffer.from(`*${args.length}\r\n`)];
  args.forEach((arg) => {
    const value = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg));
    chunks.push(Buffer.from(`$${value.length}\r\n`));
    chunks.push(value);
    chunks.push(Buffer.from('\r\n'));
  });
  return Buffer.concat(chunks);
}

function parseRedisReply(buffer) {
  if (!buffer.length) return null;
  const kind = String.fromCharCode(buffer[0]);
  const lineEnd = () => buffer.indexOf('\r\n');
  if (kind === '+' || kind === '-' || kind === ':') {
    const end = lineEnd();
    if (end === -1) return null;
    const text = buffer.subarray(1, end).toString();
    if (kind === '-') return { consumed: end + 2, error: new Error(text) };
    if (kind === ':') return { consumed: end + 2, value: Number(text) };
    return { consumed: end + 2, value: text };
  }
  if (kind === '$') {
    const end = lineEnd();
    if (end === -1) return null;
    const length = Number(buffer.subarray(1, end).toString());
    if (length === -1) return { consumed: end + 2, value: null };
    const start = end + 2;
    if (buffer.length < start + length + 2) return null;
    return { consumed: start + length + 2, value: buffer.subarray(start, start + length).toString('utf8') };
  }
  if (kind === '*') {
    const end = lineEnd();
    if (end === -1) return null;
    const count = Number(buffer.subarray(1, end).toString());
    if (count === -1) return { consumed: end + 2, value: null };
    let offset = end + 2;
    const values = [];
    for (let i = 0; i < count; i += 1) {
      const inner = parseRedisReply(buffer.subarray(offset));
      if (!inner) return null;
      if (inner.error) return { consumed: offset + inner.consumed, error: inner.error };
      values.push(inner.value);
      offset += inner.consumed;
    }
    return { consumed: offset, value: values };
  }
  return { consumed: buffer.length, error: new Error('Unknown Redis reply') };
}

class RedisClient {
  constructor(rawUrl) {
    this.config = parseRedisUrl(rawUrl);
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.queue = [];
    this.connectPromise = null;
  }

  connect() {
    if (this.socket && !this.socket.destroyed) return Promise.resolve(this);
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = new Promise((resolve, reject) => {
      const socket = this.config.tls
        ? tls.connect({ host: this.config.host, port: this.config.port, servername: this.config.host })
        : net.connect({ host: this.config.host, port: this.config.port });
      const fail = (err) => {
        this.connectPromise = null;
        reject(err);
      };
      socket.once('error', fail);
      const ready = () => {
        socket.removeListener('error', fail);
        this.socket = socket;
        socket.on('data', (chunk) => this.onData(chunk));
        socket.on('error', (err) => this.drop(err));
        socket.on('close', () => this.drop(new Error('Redis connection closed')));
        resolve(this);
      };
      if (this.config.tls) socket.once('secureConnect', ready);
      else socket.once('connect', ready);
    }).then(async (client) => {
      if (this.config.password) {
        const args = this.config.username
          ? ['AUTH', this.config.username, this.config.password]
          : ['AUTH', this.config.password];
        await this.command(args);
      }
      return client;
    }).catch((err) => {
      this.connectPromise = null;
      if (this.socket) this.socket.destroy();
      this.socket = null;
      throw err;
    });
    return this.connectPromise;
  }

  drop(err) {
    this.socket = null;
    this.connectPromise = null;
    this.buffer = Buffer.alloc(0);
    const pending = this.queue.splice(0);
    pending.forEach((item) => item.reject(err));
  }

  command(args) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        reject(new Error('Redis is not connected'));
        return;
      }
      this.queue.push({ resolve, reject });
      this.socket.write(encodeRedisCommand(args));
    });
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.queue.length) {
      const parsed = parseRedisReply(this.buffer);
      if (!parsed) return;
      this.buffer = this.buffer.subarray(parsed.consumed);
      const item = this.queue.shift();
      if (parsed.error) item.reject(parsed.error);
      else item.resolve(parsed.value);
    }
  }
}

let redisClient = null;
let snapshotChain = Promise.resolve();

function redis() {
  if (!process.env.REDIS_URL) return Promise.reject(new Error('REDIS_URL is not set'));
  if (!redisClient) redisClient = new RedisClient(process.env.REDIS_URL);
  return redisClient.connect();
}

async function restoreDatabaseSnapshot() {
  if (!process.env.REDIS_URL) return false;
  const client = await redis();
  const payload = await client.command(['GET', SNAPSHOT_KEY]);
  if (!payload) return false;
  const bytes = Buffer.from(payload, 'base64');
  if (bytes.length < 16 || bytes.subarray(0, 15).toString() !== 'SQLite format 3') {
    throw new Error('Redis snapshot is not a SQLite database');
  }
  fs.writeFileSync(dbPath, bytes);
  ['-wal', '-shm'].forEach((suffix) => {
    const side = dbPath + suffix;
    if (fs.existsSync(side)) fs.unlinkSync(side);
  });
  return true;
}

// Opt-in writes of dt1.db into Redis. Off unless REDIS_SQLITE_SNAPSHOT is 1, true, yes, or on.
// Request, boot, and shutdown writes all honor this flag. Restore-on-boot does not.
function redisSqliteSnapshotsEnabled() {
  const flag = String(process.env.REDIS_SQLITE_SNAPSHOT || '').trim().toLowerCase();
  return flag === '1' || flag === 'true' || flag === 'yes' || flag === 'on';
}

async function writeDatabaseSnapshot() {
  if (!redisSqliteSnapshotsEnabled() || !process.env.REDIS_URL || !db) return;
  const payload = db.serialize().toString('base64');
  const client = await redis();
  await client.command(['SET', SNAPSHOT_KEY, payload]);
}

function persistDatabaseSnapshot() {
  if (!redisSqliteSnapshotsEnabled() || !process.env.REDIS_URL || !db) return Promise.resolve();
  const job = snapshotChain.then(writeDatabaseSnapshot, writeDatabaseSnapshot);
  snapshotChain = job.catch(() => {});
  return job;
}

async function boot() {
  console.log(`Data directory: ${DATA_DIR}`);
  // A database already on the persistent disk is the source of truth; never overwrite it from Redis.
  if (!fs.existsSync(dbPath) && process.env.REDIS_URL) {
    try {
      const restored = await restoreDatabaseSnapshot();
      console.log(restored ? 'Restored SQLite snapshot from Redis' : 'No Redis snapshot yet');
    } catch (err) {
      console.error('Redis restore skipped:', err.message);
    }
  }
  // First boot on a new DATA_DIR: bring over the old dt1.db (if Redis had nothing) and any uploads.
  const migrated = dataStore.migrateLegacyData({ dataDir: DATA_DIR, legacyDir: LEGACY_DATA_DIR, dbName: 'dt1.db', uploadsName: 'uploads' });
  if (migrated.database || migrated.uploads) {
    console.log(`Migrated legacy data into ${DATA_DIR}: database=${migrated.database}, upload files=${migrated.uploads}`);
  }
  db = new Database(dbPath);
  db.pragma('foreign_keys = ON');
  initDB();
  if (process.env.REDIS_URL && redisSqliteSnapshotsEnabled()) {
    try {
      await persistDatabaseSnapshot();
      console.log('Saved SQLite snapshot to Redis');
    } catch (err) {
      console.error('Initial Redis snapshot skipped:', err.message);
    }
  }
  sessionStore.prune();
  setInterval(() => sessionStore.prune(), 60 * 60 * 1000).unref();
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`DT1 TMS running on port ${PORT}`);
  });
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const done = () => process.exit(0);
    const timer = setTimeout(done, 4000);
    timer.unref();
    // Same flag as the request and boot writes. A disabled snapshot must not run on the way out.
    if (!redisSqliteSnapshotsEnabled()) {
      done();
      return;
    }
    persistDatabaseSnapshot()
      .catch((err) => console.error('Shutdown snapshot failed:', err.message))
      .finally(done);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

process.on('unhandledRejection', (err) => {
  console.error('Unhandled promise rejection:', err && err.stack ? err.stack : err);
});

loganApi.mountLoganApi(app, {
  getDb: () => db,
  tokenConfigured: backup.backupEnabled,
  tokenMatches: backup.tokenMatches,
  loadQuery: () => loadQuery,
  publicBaseUrl,
  findLoadByKey,
  findActiveProject,
  buildLoadValues,
  resolveLoadEntry,
  insertNewLoad,
  applyLoadReview,
  decideLoadReview,
  approveLoadForSettlement,
  logAudit,
  recordDetentionAudit,
  customerPayment
});

boot().catch((err) => {
  console.error('Startup failed:', err);
  process.exit(1);
});
