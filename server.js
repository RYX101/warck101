import { settings, attachment, sendNotice, webhook } from './whatsapp.js';
import { reportShifts, submittedShift, swapCollectionShifts } from './collection-shifts.js';
import { createHash } from 'node:crypto';
import { workerDebts, alerts, documents, validExpiry, documentNames, payroll, validMonth } from './employee-records.js';
import { registerSupply, registerOrders } from './supply.js';
import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

if (process.loadEnvFile && fs.existsSync('.env')) process.loadEnvFile('.env');
const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || (process.env.NODE_ENV === 'production' ? null : 'change-this-in-production-secret-key-2026');
if (!JWT_SECRET) throw new Error('JWT_SECRET مطلوب في بيئة الإنتاج');
const DATA_FILE = path.join(process.cwd(), 'data', 'database.json');
const EMPLOYEE_PHOTO_DATA_URL = /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/]+={0,2}$/i;
const SHIFT_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function migrateNovemberPayroll2026(data) {
  if (data.payrollDeliveriesMonthFix202612V1) return false;
  // These December entries represent November wages; their payment dates remain unchanged.
  const deliveries = Array.isArray(data.payrollDeliveries) ? data.payrollDeliveries : [];
  const movedDeliveries = new Map();
  for (const delivery of deliveries) {
    if (delivery.month !== '2026-12') continue;
    delivery.month = '2026-11';
    movedDeliveries.set(delivery.id, delivery);
  }
  for (const transaction of (Array.isArray(data.safeTransactions) ? data.safeTransactions : [])) {
    const delivery = movedDeliveries.get(transaction.payrollDeliveryId);
    if (!delivery) continue;
    const name = delivery.employeeName || transaction.recipient || '';
    transaction.note = `راتب ${name} - ${delivery.month}${delivery.note ? ` - ${delivery.note}` : ''}`;
  }
  data.payrollDeliveriesMonthFix202612V1 = true;
  return true;
}

app.use(helmet({ contentSecurityPolicy: false }));
webhook(app,readData,writeData);
app.use(express.json({ limit: '20mb' }));
app.use(cookieParser());
app.use('/vendor/heic2any', express.static(path.join(process.cwd(), 'node_modules', 'heic2any', 'dist')));
app.use(express.static(path.join(process.cwd(), 'public')));

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'محاولات تسجيل دخول كثيرة. انتظر قليلاً ثم حاول مرة أخرى.' }
});

function ensureData() {
  if (!fs.existsSync(DATA_FILE)) {
    const password = bcrypt.hashSync('1234', 12);
    const initial = {
      users: [
        { id: 'u1', name: 'مدير النظام', username: 'ff', passwordHash: password, role: 'admin', active: true, storeIds: [] }
      ],
      stores: [
        { id: 's1', name: 'محل النخيل', code: 'S-001', active: true, collectors: ['u1'] },
        { id: 's2', name: 'محل المجد', code: 'S-002', active: true, collectors: ['u1'] }
      ],
      collections: [],
      collectionShiftsSwapped20261226: true,
      expenses: [],
      employees: [],
      employeeDeductions: [],
      payrollDeliveries: [],
      safeTransactions: [],
      networkTransfers: [],
      safeCashAdjustment: 0,
      safeBalanceTarget1080V1: true
    };
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(initial, null, 2));
  } else {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    let changed = swapCollectionShifts(data);
    if (!Array.isArray(data.users) || data.users.length === 0) {
      data.users = [{ id: 'u1', name: 'مدير النظام', username: 'ff', passwordHash: bcrypt.hashSync('1234', 12), role: 'admin', active: true, storeIds: [] }];
      changed = true;
    }
    const employeesMissing = !Array.isArray(data.employees);
    const deductionsMissing = !Array.isArray(data.employeeDeductions);
    const payrollMissing = !Array.isArray(data.payrollDeliveries);
    if (employeesMissing) data.employees = [];
    if (deductionsMissing) data.employeeDeductions = [];
    if (payrollMissing) data.payrollDeliveries = [];
    if (Array.isArray(data.employees)) {
      for (const employee of data.employees) {
        if (!Array.isArray(employee.storeIds)) { employee.storeIds = []; changed = true; }
        if (typeof employee.photo !== 'string') { employee.photo = ''; changed = true; }
      }
    }
    changed = changed || employeesMissing || deductionsMissing || payrollMissing;
    changed = migrateNovemberPayroll2026(data) || changed;
    if (Array.isArray(data.stores)) {
      for (const store of data.stores) {
        if (!store.shiftType) {
          store.shiftType = 'شفت واحد';
          changed = true;
        }
      }
    }
    if (Array.isArray(data.employeeDeductions)) {
      for (const deduction of data.employeeDeductions) {
        if (typeof deduction.photo !== 'string') { deduction.photo = ''; changed = true; }
      }
    }
    if (changed) fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
  }
}
const pgPool = process.env.DATABASE_URL ? new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false }
}) : null;

let revision = '1';
function decemberBatch(data) {
  const expected = new Map([
    ['0a1eec074e41426758eea9c2c8359fb8c8e22892938da6f376d59d9ec0b21b16', 1000],
    ['9c71bf268541ebbddc4260a58b524169833c3f58156f849cd67e6eb136e6c4fd', 950],
    ['a647e5bddd894c266e2e9528547247729aed22db37e0fbe428f1a216e2d4a037', 1000],
    ['05838ee1b7505c7f166540c39e35fafc7cb896acd362979326cc91cfe21fd493', 1500]
  ]);
  const rows = [];
  for (const e of data.employees || []) {
    if (!e.active) continue;
    const key = createHash('sha256').update(e.name.trim().replace(/\s+/g,' ')).digest('hex');
    if (!expected.has(key)) continue;
    rows.push({employeeId:e.id,amount:expected.get(key)});
  }
  if (rows.length !== 4 || new Set(rows.map(r=>r.employeeId)).size !== 4 ||
      new Set(data.employees.filter(e=>rows.some(r=>r.employeeId===e.id)).map(e=>e.name.trim().replace(/\s+/g,' '))).size !== 4) return null;
  return rows;
}
async function initDatabaseStorage() {
  if (!pgPool) return;
  await pgPool.query(`CREATE TABLE IF NOT EXISTS app_state (
    id TEXT PRIMARY KEY,
    data JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  const result = await pgPool.query('SELECT data, updated_at::text AS version FROM app_state WHERE id = $1', ['main']);
  if (result.rows.length) {
    const data = result.rows[0].data;
    const version = result.rows[0].version;
    let dataChanged = swapCollectionShifts(data);
    const adminUser = Array.isArray(data.users) ? data.users.find(user => user.role === 'admin') : null;
    if (adminUser && !data.adminCredentialsMigrationV1) {
      const usernameTaken = data.users.some(user => user.id !== adminUser.id && user.username.toLowerCase() === 'ff');
      if (!usernameTaken) {
        adminUser.username = 'ff';
        adminUser.passwordHash = bcrypt.hashSync('1234', 12);
        data.adminCredentialsMigrationV1 = true;
        dataChanged = true;
      }
    }
    if (!data.safeBalanceTarget1080V1) {
      const difference = Math.round((1080 - getSafeCash(data)) * 100) / 100;
      data.safeCashAdjustment = Math.round((Number(data.safeCashAdjustment || 0) + difference) * 100) / 100;
      data.safeBalanceTarget1080V1 = true;
      data.safeBalanceReconciledAt = new Date().toISOString();
      data.safeBalanceReconciliationNote = 'تم ضبط رصيد الصندوق إلى ١٠٨٠ بطلب المستخدم';
      dataChanged = true;
    }
    dataChanged = migrateNovemberPayroll2026(data) || dataChanged;
    if (dataChanged) {
      const update = await pgPool.query(
        'UPDATE app_state SET data = $2::jsonb, updated_at = NOW() WHERE id = $1 AND updated_at = $3::timestamptz',
        ['main', JSON.stringify(data), version]
      );
      if (!update.rowCount) throw new Error('Concurrent state change during migration');
    }
    const batch = decemberBatch(data);
    if (batch && !data.payrollExtras) {
      const result = await pgPool.query(
        "UPDATE app_state SET data=jsonb_set(data,'{payrollExtras}',$1::jsonb), updated_at=NOW() WHERE id='main' AND data=$2::jsonb RETURNING data",
        [JSON.stringify({'2026-12':batch}), JSON.stringify(data)]);
      if (!result.rowCount) throw new Error('Concurrent state change');
      Object.assign(data,result.rows[0].data);
    }
    const saved = data.payrollExtras?.['2026-12'];
    if (batch && saved?.length === 4 && batch.every(row=>saved.some(s=>s.employeeId===row.employeeId && s.amount===row.amount))) revision = '2';
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
  } else {
    ensureData();
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    await pgPool.query(`INSERT INTO app_state (id, data) VALUES ($1, $2::jsonb)
      ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`, ['main', JSON.stringify(data)]);
  }
}

function readData() { ensureData(); return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
let pendingSave = Promise.resolve(true);
function writeData(data) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
  if (!pgPool) return Promise.resolve(true);
  const snapshot = JSON.stringify(data);
  // Preserve write order so a delayed notification update cannot roll back a later save.
  pendingSave = pendingSave.then(() => pgPool.query(
    'INSERT INTO app_state (id,data) VALUES ($1,$2::jsonb) ON CONFLICT (id) DO UPDATE SET data=EXCLUDED.data,updated_at=NOW()',
    ['main',snapshot])).then(()=>true,()=>{ console.error('State persistence failed'); return false; });
  return pendingSave;
}
function uid(prefix) { return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`; }
function getSafeCash(data) {
  const transactions = Array.isArray(data.safeTransactions) ? data.safeTransactions : [];
  const transfers = transactions.filter(transaction => transaction.type === 'transfer').reduce((sum, transaction) => sum + Number(transaction.amount), 0);
  const withdrawals = transactions.filter(transaction => transaction.type === 'withdrawal').reduce((sum, transaction) => sum + Number(transaction.amount), 0);
  return Math.round((transfers - withdrawals + Number(data.safeCashAdjustment || 0)) * 100) / 100;
}
function getWithdrawalDestinations(data) {
  const configured = Array.isArray(data.withdrawalDestinations) ? data.withdrawalDestinations : [];
  const used = (data.safeTransactions || []).filter(transaction => transaction.type === 'withdrawal').map(transaction => transaction.destination);
  return [...new Set([...configured, ...used].map(destination => String(destination || '').trim()).filter(Boolean))];
}
function today() { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh' }).format(new Date()).replace(/\//g, '-'); }

function auth(req, res, next) {
  const token = req.cookies.auth;
  if (!token) return res.status(401).json({ error: 'يجب تسجيل الدخول' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch { res.status(401).json({ error: 'انتهت الجلسة' }); }
}
function admin(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'ليس لديك صلاحية' });
  next();
}
function canUseStore(req, storeId) {
  return req.user.role === 'admin' || (req.user.role === 'collector' && (req.user.storeIds || []).includes(storeId));
}
function getWorkerEmployee(data, userId) {
  const user = data.users.find(item => item.id === userId && item.role === 'worker' && item.active);
  if (!user?.employeeId) return null;
  const employee = data.employees.find(item => item.id === user.employeeId && item.active);
  return employee ? { user, employee } : null;
}
function workerOnly(req, res, next) {
  if (req.user.role !== 'worker') return res.status(403).json({ error: 'هذه الخدمة مخصصة لحساب العامل' });
  next();
}

app.post('/api/login', loginLimiter, (req, res) => {
  const { username, password } = req.body;
  const data = readData();
  const user = data.users.find(u => u.username.toLowerCase() === String(username || '').trim().toLowerCase());
  if (!user || !user.active || !bcrypt.compareSync(String(password || ''), user.passwordHash)) {
    return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
  }
  const token = jwt.sign({ id: user.id, name: user.name, role: user.role, storeIds: user.storeIds || [] }, JWT_SECRET, { expiresIn: '12h' });
  res.cookie('auth', token, { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production', maxAge: 12 * 60 * 60 * 1000 });
  res.json({ name: user.name, role: user.role, storeIds: user.storeIds || [] });
});
app.post('/api/logout', auth, (req, res) => { res.clearCookie('auth'); res.json({ ok: true }); });
app.get('/api/me', auth, (req, res) => res.json(req.user));

function deletionNotices(data,userId) {
  const month=today().slice(0,7);
  return (data.collectionDeletions || []).filter(c=>c.collectorId===userId && !c.dismissedAt &&
    new Date(c.deletedAt).toLocaleDateString('en-CA',{timeZone:'Asia/Riyadh'}).startsWith(month)).slice(-10).reverse()
    .map(({id,storeName,date,shift,cash,network,deletedAt})=>({id,storeName,date,shift,cash,network,deletedAt}));
}

app.delete('/api/collection-notices/:id', auth, async (req,res) => {
  const data = readData();
  const notice = data.collectionDeletions?.find(c => c.id === req.params.id && c.collectorId === req.user.id);
  if (!notice) return res.status(404).json({error:'الإشعار غير موجود'});
  if (!notice.dismissedAt) {
    notice.dismissedAt = new Date().toISOString();
    await writeData(data);
  }
  res.json({ok:true});
});

app.get('/api/dashboard', auth, (req, res) => {
  if (req.user.role === 'worker') return res.status(403).json({ error: 'غير مصرح' });
  const data = readData();
  const date = String(req.query.date || today());
  const month = date.slice(0,7);
  if (!validMonth(month)) return res.status(400).json({error:'الشهر غير صالح'});
  const stores = data.stores.filter(s => s.active && canUseStore(req, s.id));
  // The last entry chooses each store's business date, including backdated entries.
  const latestByStore = new Map();
  for (let i = data.collections.length - 1; i >= 0; i--) {
    const row = data.collections[i];
    if (!String(row.date).startsWith(month)) continue;
    const last = latestByStore.get(row.storeId) || {
      date:row.date, shift:row.shift, cash:0, network:0, expense:0
    };
    if (row.date !== last.date) continue;
    if (row.shift && row.shift !== 'مفتوح' && last.shift !== 'الشفتان') {
      last.shift = last.shift && last.shift !== 'مفتوح' && last.shift !== row.shift
        ? 'الشفتان' : row.shift;
    }
    for (const field of ['cash','network','expense']) {
      last[field] = (Math.round(last[field]*100) + Math.round(Number(row[field] || 0)*100))/100;
    }
    latestByStore.set(row.storeId,last);
  }
  const storeData = stores.map(store => {
    const latestCollection = latestByStore.get(store.id) || null;
    const collections = data.collections.filter(c => c.storeId === store.id && c.date === date);
    const received = collections.filter(c => !c.pendingHandover);
    const receivedCents = field => received.reduce((sum,c) => sum + Math.round(Number(c[field] || 0)*100), 0);
    const expenses = data.expenses.filter(e => e.storeId === store.id && e.date === date);
    const cash = collections.reduce((sum, c) => sum + Number(c.cash), 0);
    const network = collections.reduce((sum, c) => sum + Number(c.network), 0);
    const collectionExpense = collections.reduce((sum, c) => sum + Number(c.expense || 0), 0);
    const expense = collectionExpense + expenses.reduce((sum, e) => sum + Number(e.amount), 0);
    const cashTransferred = data.safeTransactions.filter(t => t.storeId === store.id && t.date === date && t.type === 'transfer').reduce((sum, t) => sum + Number(t.amount), 0);
    const networkCollectedTotal = data.collections.filter(c => c.storeId === store.id && String(c.date).startsWith(month)).reduce((sum, c) => sum + Number(c.network), 0);
    const entries = collectionDetails(data,data.collections.filter(c => c.storeId === store.id && (c.date === latestCollection?.date || c.pendingHandover)));
    return { ...store, entries, receivedCashCents: receivedCents('cash'), receivedNetworkCents: receivedCents('network'), receivedCount: received.length, latestCollection, cash, network, networkCollectedTotal, expense, cashTransferred, remainingCash: 0, collections: collections.length };
  });
  const safeCash = getSafeCash(data);
  const networkTotal = storeData.reduce((sum, store) => sum + Number(store.networkCollectedTotal), 0);
  const dailyCashTotal = storeData.reduce((sum, store) => sum + Number(store.cash), 0);
  const dailyNetworkTotal = storeData.reduce((sum, store) => sum + Number(store.network), 0);
  const receivedCashTotal = storeData.reduce((sum, store) => sum + store.receivedCashCents, 0) / 100;
  const receivedNetworkTotal = storeData.reduce((sum, store) => sum + store.receivedNetworkCents, 0) / 100;
  const receivedStores = storeData.filter(store => store.receivedCount > 0).length;
  res.json({ date, receivedCashTotal, receivedNetworkTotal, receivedStores, deletions:deletionNotices(data,req.user.id), receiptTypes, whatsappReady:!!wa, documentAlerts: req.user.role === 'admin' ? alerts(data, today()) : undefined, stores: storeData, safeCash, networkTotal, dailyCashTotal, dailyNetworkTotal, users: req.user.role === 'admin' ? data.users : undefined });
});

app.post('/api/stores', auth, admin, (req, res) => {
  const data = readData();
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'اسم المحل مطلوب' });
  const shiftType = req.body.shiftType === 'شفتين' ? 'شفتين' : 'شفت واحد';
  const store = { id: uid('s'), name, code: String(req.body.code || `S-${data.stores.length + 1}`).trim(), shiftType, weeklyCash: req.body.collectionMode === 'weekly', active: true, collectors: [] };
  data.stores.push(store); writeData(data); res.status(201).json(store);
});

function assignedCollectionStore(data, employee) {
  if (!employee?.canCollect) return null;
  const stores = data.stores.filter(s => s.active && employee.storeIds.includes(s.id));
  if (stores.length === 1) return stores[0];
  const attendance = data.attendance.find(a => a.employeeId === employee.id && a.checkInAt && !a.checkOutAt);
  return stores.find(s => s.id === attendance?.storeId);
}

function collectionDetails(data, rows) {
  const transfers = new Set(data.safeTransactions.filter(t => t.type === 'transfer').map(t => t.collectionId));
  const names = new Map(data.users.map(u => [u.id,u.username]));
  const stores = new Map(data.stores.map(s => [s.id,s.name]));
  return rows.map(c => ({ ...c, storeName: stores.get(c.storeId),
    collectorUsername: c.collectorUsername || names.get(c.collectorId) || c.collectorName,
    inSafe: transfers.has(c.id) }));
}

function currentManager(data, req) {
  return data.users.find(u => u.id === req.user.id && u.active && u.role === 'admin');
}

app.put('/api/employees/:id/collection-access', auth, admin, (req,res) => {
  const data = readData();
  if (!currentManager(data,req)) return res.sendStatus(403);
  const employee = data.employees.find(e => e.id === req.params.id);
  if (!employee) return res.sendStatus(404);
  if (typeof req.body.enabled !== 'boolean') return res.sendStatus(400);
  employee.canCollect = req.body.enabled;
  writeData(data);
  res.json({enabled:employee.canCollect});
});

function receiveCash(data,row,manager,batchId,receivedAt = new Date().toISOString(),receivedDate = today()) {
  row.pendingHandover = false;
  row.receivedAt = receivedAt;
  row.receivedBy = manager.id;
  if (row.cash > 0) data.safeTransactions.push({
    id:uid('t'), type:'transfer', amount:row.cash, storeId:row.storeId, date:receivedDate,
    note:batchId ? 'استلام صندوق المحل · ' + row.date : 'استلام تحصيل من ' + row.collectorUsername, batchId, recipient:'', userId:manager.id,
    collectionId:row.id, automatic:true, createdAt:row.receivedAt
  });
}

// Compare the full set shown to the manager before committing any transfer.
app.post('/api/stores/:id/receive-cash', auth, admin, async (req,res) => {
  const data = readData();
  const manager = currentManager(data,req);
  if (!manager) return res.sendStatus(403);
  const store = data.stores.find(s => s.active && s.id === req.params.id);
  const rows = data.collections.filter(c => c.storeId === store?.id && c.pendingHandover && c.cash > 0);
  const expected = req.body?.entries;
  const snapshot = new Map(Array.isArray(expected) ? expected.map(c => [c?.id,c]) : []);
  const linked = new Set(data.safeTransactions.map(t => t.collectionId));
  if (!store?.weeklyCash || !rows.length || rows.length !== snapshot.size ||
      rows.some(c => c.receivedAt || linked.has(c.id) || snapshot.get(c.id)?.cash !== c.cash ||
        snapshot.get(c.id)?.date !== c.date || snapshot.get(c.id)?.updatedAt !== c.updatedAt)) {
    return res.status(409).json({error:'تغيّر رصيد المحل، راجع التحصيلات قبل الترحيل'});
  }
  const batchId = uid('batch'), receivedAt = new Date().toISOString(), receivedDate = today();
  for (const row of rows) receiveCash(data,row,manager,batchId,receivedAt,receivedDate);
  if (!await writeData(data)) return res.status(503).json({error:'تعذر تأكيد الحفظ، راجع الصندوق قبل إعادة المحاولة'});
  res.json({ok:true,batchId});
});

app.post('/api/collections/:id/receive', auth, admin, (req,res) => {
  const data = readData();
  const manager = currentManager(data,req);
  if (!manager) return res.sendStatus(403);
  const row = data.collections.find(c => c.id === req.params.id);
  if (!row) return res.status(404).json({error:'التحصيل غير موجود'});
  if (row.receivedAt) return res.json(row);
  if (!row.pendingHandover || row.cash !== req.body.cash || row.storeId !== req.body.storeId ||
      data.safeTransactions.some(t => t.collectionId === row.id))
    return res.status(409).json({error:'تغيّر التحصيل، حدّث الصفحة وتحقق منه'});
  receiveCash(data,row,manager);
  writeData(data);
  res.json(row);
});

const waIssues = [];
const wa = settings(process.env, waIssues);
const receiptTypes = ['image','document'].filter(type=>wa?.[type]);

function saveAndNotify(data, row, file, retryKey) {
  const targets = retryKey ? [retryKey] : Object.keys(wa?.recipients || {whatsapp:null});
  const store = data.stores.find(s=>s.id===row.storeId)?.name;
  for (const key of targets) {
    const attempts = (row[key]?.attempts || 0) + (wa ? 1 : 0);
    row[key] = {state:wa ? 'sending' : 'unconfigured',attempts,
      suffix:wa?.recipients[key]?.slice(-4),updatedAt:new Date().toISOString()};
  }
  const saved = writeData(data);
  if (!wa) return;
  for (const key of targets) {
    const {attempts,suffix} = row[key];
    const config = {...wa,to:wa.recipients[key]};
    saved.then(async ok => {
      const result = ok ? await sendNotice(row,store,config,file) : {state:'failed'};
      const latest = readData();
      const current = latest.collections.find(c=>c.id===row.id);
      if (current?.[key]?.state !== 'sending' || current[key].attempts !== attempts) return;
      current[key] = {...result,attempts,suffix,updatedAt:new Date().toISOString()};
      await writeData(latest);
    }).catch(()=>console.error('WhatsApp status update failed'));
  }
}

app.post('/api/collections/:id/whatsapp',auth,admin,(req,res)=>{
  const data=readData();
  if (!currentManager(data,req)) return res.sendStatus(403);
  if (!wa) return res.status(503).json({error:'لم يكتمل إعداد واتساب'});
  const row=data.collections.find(c=>c.id===req.params.id);
  if (!row) return res.sendStatus(404);
  const key = req.body.target ?? 'whatsapp';
  const notice = row[key];
  const uncertain = notice && !notice.id && (notice.state === 'unknown' ||
    (notice.state === 'sending' && Date.now()-Date.parse(notice.updatedAt)>60000));
  if (!['whatsapp','whatsappSecond'].includes(key) || !wa.recipients[key] ||
      (!['failed','upload_failed','unconfigured'].includes(notice?.state) && !(uncertain && req.body.confirmDuplicateRisk === true)) ||
      (row[key].suffix && row[key].suffix !== wa.recipients[key].slice(-4)) ||
      row[key].attempts !== req.body.attempts)
    return res.status(409).json({error:'حدّث حالة الرسالة قبل إعادة المحاولة'});
  saveAndNotify(data,row,null,key);
  res.json(row[key]);
});

app.post('/api/collections', auth, (req, res) => {
  const { date, cash = 0, network = 0, expense = 0, expenseDescription = '', note = '', shift = 'مفتوح', submissionId = '' } = req.body;
  const data = readData();
  const actor = data.users.find(u => u.id === req.user.id && u.active && u.role === req.user.role);
  if (!actor) return res.sendStatus(403);
  let storeId = req.body.storeId;
  if (actor.role === 'worker') {
    const assigned = assignedCollectionStore(data,getWorkerEmployee(data,actor.id)?.employee);
    if (!assigned || (storeId && storeId !== assigned.id))
      return res.status(403).json({error:'التحصيل غير متاح لهذا المحل'});
    storeId = assigned.id;
  } else if (!canUseStore({user:actor},storeId)) return res.sendStatus(403);
  const duplicate = submissionId && data.collections.find(c => c.collectorId === actor.id && c.submissionId === submissionId);
  if (duplicate) return res.json(duplicate);
  if (submissionId && data.collectionDeletions?.some(c=>c.collectorId===actor.id && c.submissionId===submissionId))
    return res.status(409).json({error:'حذف المدير هذا التحصيل مسبقًا'});
  if ((date && !validExpiry(date)) || typeof shift !== 'string' || typeof submissionId !== 'string')
    return res.status(400).json({error:'بيانات التحصيل غير صحيحة'});
  const store = data.stores.find(s => s.id === storeId && s.active);
  if (!store) return res.status(404).json({ error: 'المحل غير موجود' });
  store.shiftType = store.shiftType || 'شفت واحد';
  const allowedShifts = store.shiftType === 'شفتين'
    ? ['الشفت الأول', 'الشفت الثاني', 'الشفت الصباحي', 'الشفت المسائي']
    : ['مفتوح', 'الشفت الأول'];
  if (!allowedShifts.includes(String(shift))) {
    return res.status(400).json({ error: 'الشفت غير متاح لهذا المحل' });
  }
  const cashAmount = Number(cash);
  const networkAmount = Number(network);
  const expenseAmount = Number(expense);
  if (!Number.isFinite(cashAmount) || !Number.isFinite(networkAmount) || !Number.isFinite(expenseAmount) || cashAmount < 0 || networkAmount < 0 || expenseAmount < 0) {
    return res.status(400).json({ error: 'القيم لا يمكن أن تكون سالبة أو غير صحيحة' });
  }
  const recordDate = date || today();
  const record = { id: uid('c'), storeId, date: recordDate, cash: cashAmount, network: networkAmount, expense: expenseAmount, expenseDescription: String(expenseDescription).trim(), note: String(note).trim(), shift: submittedShift(shift), submissionId: String(submissionId || ''), collectorId: req.user.id, collectorName: actor.name, collectorUsername: actor.username, pendingHandover: actor.role !== 'admin' || !!store.weeklyCash, createdAt: new Date().toISOString() };
  record.customerName = String(req.body.customerName || '').trim().slice(0,100);
  let file;
  try { file = attachment(req.body.receipt,wa); }
  catch (error) { return res.status(400).json({error:error.message}); }
  data.collections.push(record);

  if (!record.pendingHandover && cashAmount > 0) {
    data.safeTransactions.push({
      id: uid('t'), type: 'transfer', amount: cashAmount, storeId,
      date: recordDate, note: 'ترحيل تلقائي عند تسجيل التحصيل', recipient: '',
      userId: req.user.id, collectionId: record.id, automatic: true,
      createdAt: new Date().toISOString()
    });
  }

  saveAndNotify(data,record,file);
  res.status(201).json({ ...record, automaticCashTransfer: record.pendingHandover ? 0 : cashAmount });
});

app.post('/api/expenses', auth, (req, res) => {
  const { storeId, date, amount, category = 'مصروف يومي', note = '' } = req.body;
  if (!canUseStore(req, storeId)) return res.status(403).json({ error: 'لا تملك صلاحية لهذا المحل' });
  const amountNumber = Number(amount);
  if (!Number.isFinite(amountNumber) || amountNumber <= 0) return res.status(400).json({ error: 'المبلغ يجب أن يكون رقماً أكبر من صفر' });
  const data = readData();
  const record = { id: uid('e'), storeId, date: date || today(), amount: amountNumber, category, note: String(note).trim(), userId: req.user.id, createdAt: new Date().toISOString() };
  data.expenses.push(record); writeData(data); res.status(201).json(record);
});

app.post('/api/safe/transaction', auth, (req, res) => {
  const { type, amount, storeId = null, date, note = '', recipient = '', destination = '' } = req.body;
  if (!['transfer', 'withdrawal'].includes(type)) return res.status(400).json({ error: 'نوع العملية غير صحيح' });
  if (type === 'transfer') {
    return res.status(400).json({ error: 'الكاش يُرحّل للصندوق تلقائياً عند حفظ التحصيل ولا يحتاج ترحيلاً يدوياً' });
  }
  if (type === 'transfer' && !canUseStore(req, storeId)) return res.status(403).json({ error: 'لا تملك صلاحية لهذا المحل' });
  if (type === 'withdrawal' && req.user.role !== 'admin') return res.status(403).json({ error: 'السحب متاح للمدير فقط' });
  const amountNumber = Number(amount);
  if (!Number.isFinite(amountNumber) || amountNumber <= 0) return res.status(400).json({ error: 'المبلغ يجب أن يكون رقماً أكبر من صفر' });
  const data = readData();
  if (type === 'withdrawal') {
    if (!getWithdrawalDestinations(data).includes(String(destination || '').trim())) return res.status(400).json({ error: 'اختر جهة سحب مسجلة' });
    if (!String(recipient || '').trim()) return res.status(400).json({ error: 'اسم المستلم مطلوب' });
    const safeCash = getSafeCash(data);
    if (amountNumber > safeCash) return res.status(400).json({ error: `المبلغ أكبر من رصيد الصندوق (${safeCash} ر.س)` });
  }
  const record = { id: uid('t'), type, amount: amountNumber, storeId, date: date || today(), destination: String(destination).trim(), note: String(note).trim(), recipient: String(recipient).trim(), userId: req.user.id, createdAt: new Date().toISOString() };
  data.safeTransactions.push(record); writeData(data); res.status(201).json(record);
});

app.get('/api/reports/daily', auth, (req, res) => {
  const date = String(req.query.date || today());
  const data = readData();
  const stores = data.stores.filter(s => s.active && canUseStore(req, s.id));
  const report = stores.map(store => {
    const collections = data.collections.filter(c => c.storeId === store.id && c.date === date);
    const expenses = data.expenses.filter(e => e.storeId === store.id && e.date === date);
    const shifts = reportShifts(store,date,collections);
    const cash = (Math.round(shifts.firstShift.cash*100) + Math.round(shifts.secondShift.cash*100))/100;
    const network = (Math.round(shifts.firstShift.network*100) + Math.round(shifts.secondShift.network*100))/100;
    const collectionExpense = collections.reduce((sum, c) => sum + Number(c.expense || 0), 0);
    const expense = collectionExpense + expenses.reduce((sum, e) => sum + Number(e.amount), 0);
    const transferred = data.safeTransactions.filter(t => t.storeId === store.id && t.date === date && t.type === 'transfer').reduce((sum, t) => sum + Number(t.amount), 0);
    return { store, ...shifts, cash, network, expense, transferred, remaining: 0, collections:collectionDetails(data,collections), expenses };
  });
  res.json({ date, report });
});

app.post('/api/users', auth, admin, (req, res) => {
  const data = readData();
  const { name, username, password, role = 'collector', storeIds = [] } = req.body;
  if (!name || !username || !password) return res.status(400).json({ error: 'جميع حقول المستخدم مطلوبة' });
  if (!/^\d{4}$/.test(String(password))) return res.status(400).json({ error: 'كلمة المرور يجب أن تتكون من 4 أرقام' });
  if (data.users.some(u => u.username.toLowerCase() === String(username).trim().toLowerCase())) return res.status(400).json({ error: 'اسم المستخدم موجود مسبقاً' });
  const user = { id: uid('u'), name: String(name).trim(), username: String(username).trim(), passwordHash: bcrypt.hashSync(password, 12), role: role === 'admin' ? 'admin' : 'collector', active: true, storeIds: Array.isArray(storeIds) ? storeIds : [] };
  data.users.push(user); writeData(data); res.status(201).json(user);
});

app.put('/api/users/:id', auth, admin, (req, res) => {
  const data = readData();
  const user = data.users.find(u => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'المستخدم غير موجود' });
  const { name, username, password, role, storeIds, active } = req.body;
  if (username && data.users.some(u => u.id !== user.id && u.username.toLowerCase() === String(username).trim().toLowerCase())) {
    return res.status(400).json({ error: 'اسم المستخدم موجود مسبقاً' });
  }
  if (password && !/^\d{4}$/.test(String(password))) return res.status(400).json({ error: 'كلمة المرور يجب أن تتكون من 4 أرقام' });
  user.name = String(name).trim();
  user.username = String(username).trim();
  if (password) user.passwordHash = bcrypt.hashSync(password, 12);
  user.role = user.employeeId ? 'worker' : (role === 'admin' ? 'admin' : 'collector');
  user.active = active !== undefined ? Boolean(active) : true;
  user.storeIds = Array.isArray(storeIds) ? storeIds : [];
  if (user.employeeId) {
    const employee = data.employees.find(item => item.id === user.employeeId);
    if (employee) {
      employee.name = user.name;
      employee.storeIds = user.storeIds;
      employee.active = user.active;
    }
  }
  writeData(data);
  res.json(user);
});

app.get('/api/users', auth, admin, (req, res) => {
  const data = readData();
  res.json(data.users);
});

app.get('/api/users/:id', auth, admin, (req, res) => {
  const data = readData();
  const user = data.users.find(u => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'المستخدم غير موجود' });
  res.json(user);
});

app.delete('/api/users/:id', auth, admin, (req, res) => {
  const data = readData();
  const userIndex = data.users.findIndex(u => u.id === req.params.id);
  if (userIndex === -1) return res.status(404).json({ error: 'المستخدم غير موجود' });
  if (data.users[userIndex].id === req.user.id) return res.status(400).json({ error: 'لا يمكن حذف حسابك الحالي' });
  const remainingAdmins = data.users.filter(u => u.active && u.role === 'admin' && u.id !== req.params.id);
  if (data.users[userIndex].role === 'admin' && remainingAdmins.length === 0) return res.status(400).json({ error: 'يجب إبقاء مدير واحد نشط على الأقل' });
  const removedUser = data.users[userIndex];
  if (removedUser.employeeId) {
    const employee = data.employees.find(item => item.id === removedUser.employeeId);
    if (employee) employee.userId = null;
  }
  data.users.splice(userIndex, 1);
  writeData(data);
  res.json({ ok: true });
});

registerOrders(app, { auth, admin, workerOnly, getWorkerEmployee, readData, writeData, today, uid });
registerSupply(app, { auth, admin, readData, writeData, today, uid });

app.get('/api/stores', auth, (req, res) => {
  const data = readData();
  const stores = data.stores.filter(s => s.active && canUseStore(req, s.id));
  res.json(stores);
});

app.get('/api/stores/:id', auth, (req, res) => {
  const data = readData();
  const store = data.stores.find(s => s.id === req.params.id);
  if (!store) return res.status(404).json({ error: 'المحل غير موجود' });
  if (!canUseStore(req, store.id)) return res.status(403).json({ error: 'لا تملك صلاحية لهذا المحل' });
  res.json(store);
});

app.put('/api/stores/:id', auth, admin, (req, res) => {
  const data = readData();
  const store = data.stores.find(s => s.id === req.params.id);
  if (!store) return res.status(404).json({ error: 'المحل غير موجود' });
  const { name, code, active, collectors, shiftType } = req.body;
  if (req.body.collectionMode !== undefined) store.weeklyCash = req.body.collectionMode === 'weekly';
  store.name = String(name).trim();
  store.code = String(code).trim();
  store.shiftType = shiftType === 'شفتين' ? 'شفتين' : 'شفت واحد';
  if (active === false && data.collections.some(c => c.storeId === store.id && c.pendingHandover))
    return res.status(409).json({error:'يوجد تحصيل معلّق لهذا المحل، راجعه قبل التعطيل'});
  store.active = active !== undefined ? Boolean(active) : true;
  store.collectors = Array.isArray(collectors) ? collectors : [];
  writeData(data);
  res.json(store);
});

app.delete('/api/stores/:id', auth, admin, (req, res) => {
  const data = readData();
  const store = data.stores.find(s => s.id === req.params.id);
  if (!store) return res.status(404).json({ error: 'المحل غير موجود' });
  if (data.collections.some(c => c.storeId === store.id && c.pendingHandover))
    return res.status(409).json({error:'يوجد تحصيل معلّق لهذا المحل، راجعه قبل الحذف'});
  store.active = false;
  writeData(data);
  res.json({ ok: true });
});

app.delete('/api/stores/:id/day/:date', auth, admin, (req, res) => {
  const { id: storeId, date } = req.params;
  const parsedDate = new Date(`${date}T12:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
    return res.status(400).json({ error: 'التاريخ غير صالح' });
  }

  const data = readData();
  const store = data.stores.find(item => item.id === storeId);
  if (!store) return res.status(404).json({ error: 'المحل غير موجود' });

  const collectionIds = new Set(data.collections
    .filter(collection => collection.storeId === storeId && collection.date === date)
    .map(collection => collection.id));
  const collectionsBefore = data.collections.length;
  const expensesBefore = data.expenses.length;
  const transactionsBefore = data.safeTransactions.length;

  data.collections = data.collections.filter(collection => !collectionIds.has(collection.id));
  data.expenses = data.expenses.filter(expense => expense.storeId !== storeId || expense.date !== date);
  data.safeTransactions = data.safeTransactions.filter(transaction =>
    !collectionIds.has(transaction.collectionId)
      && !(!transaction.collectionId && transaction.automatic && transaction.type === 'transfer' && transaction.storeId === storeId && transaction.date === date));

  const removed = {
    collections: collectionsBefore - data.collections.length,
    expenses: expensesBefore - data.expenses.length,
    safeTransactions: transactionsBefore - data.safeTransactions.length
  };
  if (removed.collections || removed.expenses || removed.safeTransactions) writeData(data);
  res.json({ ok: true, ...removed });
});

app.get('/api/collections', auth, (req, res) => {
  const data = readData();
  const collections = data.collections.filter(c => canUseStore(req, c.storeId));
  res.json(collectionDetails(data,collections));
});

app.get('/api/collections/:id', auth, (req, res) => {
  const data = readData();
  const collection = data.collections.find(c => c.id === req.params.id);
  if (!collection) return res.status(404).json({ error: 'السجل غير موجود' });
  if (!canUseStore(req, collection.storeId)) return res.status(403).json({ error: 'لا تملك صلاحية لهذا المحل' });
  res.json({...collectionDetails(data,[collection])[0],whatsappReady:!!wa,whatsappIssues:currentManager(data,req) ? waIssues : undefined});
});

app.put('/api/collections/:id', auth, (req, res) => {
  const data = readData();
  const collection = data.collections.find(c => c.id === req.params.id);
  if (!collection) return res.status(404).json({ error: 'السجل غير موجود' });
  if (req.user.role !== 'admin' || !currentManager(data,req))
    return res.status(403).json({error:'التعديل متاح للمدير فقط'});
  if (!canUseStore(req, collection.storeId)) return res.status(403).json({ error: 'لا تملك صلاحية لهذا المحل' });
  const { storeId, date, cash, network, expense, expenseDescription, note, shift } = req.body;
  if (storeId && !canUseStore(req, storeId)) return res.status(403).json({ error: 'لا تملك صلاحية لهذا المحل' });

  const nextCash = cash !== undefined ? Number(cash) : collection.cash;
  const nextNetwork = network !== undefined ? Number(network) : collection.network;
  const nextExpense = expense !== undefined ? Number(expense) : Number(collection.expense || 0);
  if (!Number.isFinite(nextCash) || !Number.isFinite(nextNetwork) || !Number.isFinite(nextExpense) || nextCash < 0 || nextNetwork < 0 || nextExpense < 0) {
    return res.status(400).json({ error: 'القيم لا يمكن أن تكون سالبة أو غير صحيحة' });
  }

  if (collection.receivedAt && (nextCash !== collection.cash || (storeId && storeId !== collection.storeId)))
    return res.status(409).json({error:'لا يمكن تغيير الكاش أو المحل بعد التسليم'});
  if (date && !validExpiry(date)) return res.status(400).json({error:'تاريخ غير صالح'});
  collection.storeId = storeId || collection.storeId;
  collection.date = date || collection.date;
  collection.cash = nextCash;
  collection.network = nextNetwork;
  collection.expense = nextExpense;
  collection.expenseDescription = expenseDescription !== undefined ? String(expenseDescription).trim() : (collection.expenseDescription || '');
  collection.note = note !== undefined ? String(note).trim() : collection.note;
  collection.shift = shift !== undefined ? shift : collection.shift;
  collection.updatedAt = new Date().toISOString();

  const transferIndex = data.safeTransactions.findIndex(t => t.collectionId === collection.id && t.automatic);
  if (collection.pendingHandover || collection.receivedAt) {
    writeData(data);
    return res.json(collection);
  }
  if (nextCash > 0) {
    const transfer = {
      id: transferIndex >= 0 ? data.safeTransactions[transferIndex].id : uid('t'),
      type: 'transfer', amount: nextCash, storeId: collection.storeId,
      date: collection.date, note: 'ترحيل تلقائي عند تسجيل التحصيل', recipient: '',
      userId: req.user.id, collectionId: collection.id, automatic: true,
      createdAt: transferIndex >= 0 ? data.safeTransactions[transferIndex].createdAt : new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    if (transferIndex >= 0) data.safeTransactions[transferIndex] = transfer;
    else data.safeTransactions.push(transfer);
  } else if (transferIndex >= 0) {
    data.safeTransactions.splice(transferIndex, 1);
  }

  writeData(data);
  res.json(collection);
});

app.delete('/api/collections/:id', auth, (req, res) => {
  const data = readData();
  const collectionIndex = data.collections.findIndex(c => c.id === req.params.id);
  if (collectionIndex === -1) return res.status(404).json({ error: 'السجل غير موجود' });
  const collection = data.collections[collectionIndex];
  if (req.user.role !== 'admin' || !currentManager(data,req))
    return res.status(403).json({error:'التعديل متاح للمدير فقط'});
  if (!canUseStore(req, collection.storeId)) return res.status(403).json({ error: 'لا تملك صلاحية لهذا المحل' });
  const linked = data.safeTransactions.some(t=>t.collectionId===collection.id);
  if (req.query.pendingOnly === '1' && (!collection.pendingHandover || collection.receivedAt || linked ||
      req.body?.cash !== collection.cash || req.body?.network !== collection.network ||
      req.body?.storeId !== collection.storeId || (req.body?.updatedAt || '') !== (collection.updatedAt || '')))
    return res.status(409).json({error:'تغيّر التحصيل أو تم استلامه. حدّث الصفحة قبل المتابعة.'});
  if (collection.pendingHandover) {
    const {id,collectorId,submissionId,storeId,date,shift,cash,network} = collection;
    data.collectionDeletions ??= [];
    data.collectionDeletions.push({id,collectorId,submissionId,storeId,date,shift,cash,network,
      storeName:data.stores.find(s=>s.id===storeId)?.name,deletedAt:new Date().toISOString(),deletedBy:req.user.id});
  }
  data.collections.splice(collectionIndex, 1);
  data.safeTransactions = data.safeTransactions.filter(t => t.collectionId !== collection.id);
  writeData(data);
  res.json({ ok: true });
});

app.get('/api/expenses', auth, (req, res) => {
  const data = readData();
  const expenses = data.expenses.filter(e => canUseStore(req, e.storeId));
  res.json(expenses);
});

app.get('/api/expenses/:id', auth, (req, res) => {
  const data = readData();
  const expense = data.expenses.find(e => e.id === req.params.id);
  if (!expense) return res.status(404).json({ error: 'السجل غير موجود' });
  if (!canUseStore(req, expense.storeId)) return res.status(403).json({ error: 'لا تملك صلاحية لهذا المحل' });
  res.json(expense);
});

app.put('/api/expenses/:id', auth, (req, res) => {
  const data = readData();
  const expense = data.expenses.find(e => e.id === req.params.id);
  if (!expense) return res.status(404).json({ error: 'السجل غير موجود' });
  const { storeId, date, amount, category, note } = req.body;
  if (storeId && !canUseStore(req, storeId)) return res.status(403).json({ error: 'لا تملك صلاحية لهذا المحل' });
  expense.storeId = storeId || expense.storeId;
  expense.date = date || expense.date;
  if (amount !== undefined) {
    const amountNumber = Number(amount);
    if (!Number.isFinite(amountNumber) || amountNumber <= 0) return res.status(400).json({ error: 'المبلغ يجب أن يكون رقماً أكبر من صفر' });
    expense.amount = amountNumber;
  }
  expense.category = category !== undefined ? category : expense.category;
  expense.note = note !== undefined ? String(note).trim() : expense.note;
  expense.updatedAt = new Date().toISOString();
  writeData(data);
  res.json(expense);
});

app.delete('/api/expenses/:id', auth, (req, res) => {
  const data = readData();
  const expenseIndex = data.expenses.findIndex(e => e.id === req.params.id);
  if (expenseIndex === -1) return res.status(404).json({ error: 'السجل غير موجود' });
  data.expenses.splice(expenseIndex, 1);
  writeData(data);
  res.json({ ok: true });
});

app.get('/api/safe/transactions', auth, (req, res) => {
  const data = readData();
  const month = req.query.month ?? today().slice(0,7);
  if (!validMonth(month)) return res.status(400).json({error:'الشهر غير صالح'});
  const transactions = data.safeTransactions.filter(t => canUseStore(req, t.storeId) && String(t.date).startsWith(month));
  res.json(transactions);
});

app.get('/api/safe/transactions/:id', auth, (req, res) => {
  const data = readData();
  const transaction = data.safeTransactions.find(t => t.id === req.params.id);
  if (!transaction) return res.status(404).json({ error: 'السجل غير موجود' });
  if (!canUseStore(req, transaction.storeId)) return res.status(403).json({ error: 'لا تملك صلاحية لهذا السجل' });
  res.json(transaction);
});

app.get('/api/safe/destinations', auth, admin, (req, res) => {
  res.json(getWithdrawalDestinations(readData()));
});

app.post('/api/safe/destinations', auth, admin, (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'اسم جهة السحب مطلوب' });
  if (name.length > 60) return res.status(400).json({ error: 'اسم الجهة لا يتجاوز 60 حرفاً' });

  const data = readData();
  if (getWithdrawalDestinations(data).some(destination => destination.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    return res.status(400).json({ error: 'جهة السحب موجودة مسبقاً' });
  }
  if (!Array.isArray(data.withdrawalDestinations)) data.withdrawalDestinations = [];
  data.withdrawalDestinations.push(name);
  writeData(data);
  res.status(201).json({ name });
});

app.put('/api/safe/transactions/:id', auth, admin, (req, res) => {
  const data = readData();
  const transaction = data.safeTransactions.find(t => t.id === req.params.id);
  if (!transaction) return res.status(404).json({ error: 'السجل غير موجود' });
  if (transaction.collectionId) return res.status(409).json({error:'راجع سجل التحصيل المرتبط بهذه الحركة'});
  const { type, amount, storeId, date, note, recipient, destination } = req.body;
  if (type === 'transfer' && !canUseStore(req, storeId)) return res.status(403).json({ error: 'لا تملك صلاحية لهذا المحل' });
  if (type === 'withdrawal' && req.user.role !== 'admin') return res.status(403).json({ error: 'السحب متاح للمدير فقط' });
  transaction.type = type;
  const nextAmount = Number(amount);
  if (!Number.isFinite(nextAmount) || nextAmount <= 0) return res.status(400).json({ error: 'المبلغ يجب أن يكون أكبر من صفر' });
  if (type === 'withdrawal') {
    if (!getWithdrawalDestinations(data).includes(String(destination || '').trim())) return res.status(400).json({ error: 'اختر جهة سحب مسجلة' });
    if (!String(recipient || '').trim()) return res.status(400).json({ error: 'اسم المستلم مطلوب' });
    const dataAmount = data.safeTransactions.filter(t => t.type === 'transfer').reduce((sum, t) => sum + Number(t.amount), 0)
      - data.safeTransactions.filter(t => t.type === 'withdrawal').reduce((sum, t) => sum + Number(t.amount) - (t.id === transaction.id ? Number(t.amount) : 0), 0);
    const available = dataAmount + Number(data.safeCashAdjustment || 0) + Number(transaction.amount);
    if (nextAmount > available) return res.status(400).json({ error: `المبلغ أكبر من رصيد الصندوق (${available} ر.س)` });
  }
  transaction.amount = nextAmount;
  transaction.storeId = storeId;
  transaction.date = date || transaction.date;
  transaction.note = String(note || '').trim();
  transaction.recipient = String(recipient || '').trim();
  if (destination !== undefined) transaction.destination = String(destination).trim();
  transaction.updatedAt = new Date().toISOString();
  writeData(data);
  res.json(transaction);
});

app.delete('/api/safe/transactions/:id', auth, admin, (req, res) => {
  const data = readData();
  const transactionIndex = data.safeTransactions.findIndex(t => t.id === req.params.id);
  if (transactionIndex === -1) return res.status(404).json({ error: 'السجل غير موجود' });
  if (data.safeTransactions[transactionIndex].collectionId) return res.status(409).json({error:'راجع سجل التحصيل المرتبط بهذه الحركة'});
  data.safeTransactions.splice(transactionIndex, 1);
  writeData(data);
  res.json({ ok: true });
});

app.get('/api/employees', auth, admin, (req, res) => {
  const data = readData();
  const month = String(req.query.month || today().slice(0, 7));
  if (!validMonth(month)) return res.status(400).json({ error: 'الشهر غير صالح' });
  const currentDate = today();
  const employees = data.employees.filter(e => e.active).map(employee => {
    const statement = payroll(data, employee, month);
    const loginUser = data.users.find(user => user.id === employee.userId || user.employeeId === employee.id);
    return { ...employee, documents: documentStatus(data, employee, currentDate), loginUsername: loginUser?.username || '',
      month, baseSalary:employee.salary, salary:statement.salary, carryForward:statement.carryForward, payable:statement.payable, deductions:statement.deductionsTotal, paid:statement.paid, remaining:statement.remaining };
  });
  res.json(employees);
});

app.post('/api/employees', auth, admin, (req, res) => {
  const data = readData();
  const name = String(req.body.name || '').trim();
  const salary = Number(req.body.salary);
  const shiftStart = String(req.body.shiftStart || '');
  const shiftEnd = String(req.body.shiftEnd || '');
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!name) return res.status(400).json({ error: 'اسم العامل مطلوب' });
  if (!Number.isFinite(salary) || salary < 0) return res.status(400).json({ error: 'الراتب غير صالح' });
  if (!SHIFT_TIME.test(shiftStart) || !SHIFT_TIME.test(shiftEnd)) return res.status(400).json({ error: 'حدد وقت بداية الدوام ونهايته' });
  const storeIds = Array.isArray(req.body.storeIds) ? req.body.storeIds : [];
  if (!storeIds.length || storeIds.some(storeId => !data.stores.some(store => store.id === storeId && store.active))) return res.status(400).json({ error: 'اختر محلًا واحدًا على الأقل لهذا العامل' });
  if (!username || !password) return res.status(400).json({ error: 'اسم دخول العامل وكلمة المرور مطلوبان' });
  if (!/^\d{4}$/.test(password)) return res.status(400).json({ error: 'كلمة مرور العامل يجب أن تتكون من 4 أرقام' });
  if (data.users.some(user => user.username.toLowerCase() === username.toLowerCase())) return res.status(400).json({ error: 'اسم المستخدم موجود مسبقاً' });
  const photo = typeof req.body.photo === 'string' ? req.body.photo : '';
  if (!EMPLOYEE_PHOTO_DATA_URL.test(photo)) return res.status(400).json({ error: 'صورة العامل مطلوبة ويجب أن تكون صالحة' });
  const employee = { id: uid('w'), name, salary, storeIds, photo, shiftStart, shiftEnd, active: true, createdAt: new Date().toISOString() };
  const user = { id: uid('u'), name, username, passwordHash: bcrypt.hashSync(password, 12), role: 'worker', active: true, storeIds, employeeId: employee.id };
  employee.userId = user.id;
  data.employees.push(employee);
  data.users.push(user);
  writeData(data); res.status(201).json({ ...employee, loginUsername: user.username });
});

app.post('/api/employees/:id/transfer', auth, admin, (req, res) => {
  const data = readData();
  const employee = data.employees.find(e => e.active && e.id === req.params.id);
  if (!employee) return res.status(404).json({ error: 'العامل غير موجود' });
  const { from, to } = req.body || {};
  if (!employee.storeIds.includes(from))
    return res.status(409).json({ error: 'تغيّر محل العامل. حدّث الصفحة وحاول مجددًا.' });
  if (employee.storeIds.includes(to) || !data.stores.some(s => s.active && s.id === to))
    return res.status(400).json({ error: 'اختر محلًا نشطًا غير مرتبط بالعامل' });
  employee.storeIds = employee.storeIds.map(id => id === from ? to : id);
  employee.updatedAt = new Date().toISOString();
  for (const user of data.users) {
    if (user.role === 'worker' && (user.employeeId === employee.id || user.id === employee.userId))
      user.storeIds = employee.storeIds;
  }
  writeData(data);
  res.json({ storeIds: employee.storeIds });
});

app.put('/api/employees/:id', auth, admin, (req, res) => {
  const data = readData();
  const employee = data.employees.find(e => e.id === req.params.id);
  if (!employee) return res.status(404).json({ error: 'العامل غير موجود' });
  const name = String(req.body.name || '').trim();
  const salary = Number(req.body.salary);
  const shiftStart = String(req.body.shiftStart || '');
  const shiftEnd = String(req.body.shiftEnd || '');
  if (!name) return res.status(400).json({ error: 'اسم العامل مطلوب' });
  if (!Number.isFinite(salary) || salary < 0) return res.status(400).json({ error: 'الراتب غير صالح' });
  if (!SHIFT_TIME.test(shiftStart) || !SHIFT_TIME.test(shiftEnd)) return res.status(400).json({ error: 'حدد وقت بداية الدوام ونهايته' });
  employee.name = name;
  if (Number(employee.salary) !== salary) {
    employee.initialSalary ??= employee.salary;
    (employee.salaryHistory ??= {})[today().slice(0,7)] = salary;
  }
  employee.salary = salary;
  employee.shiftStart = shiftStart;
  employee.shiftEnd = shiftEnd;
  employee.storeIds = Array.isArray(req.body.storeIds) ? req.body.storeIds : [];
  if (typeof req.body.photo === 'string') {
    if (req.body.photo && !EMPLOYEE_PHOTO_DATA_URL.test(req.body.photo)) return res.status(400).json({ error: 'صورة العامل غير صالحة' });
    employee.photo = req.body.photo;
  }
  if (req.body.photoZoom !== undefined) employee.photoZoom = Number(req.body.photoZoom) || 1;
  employee.active = req.body.active !== undefined ? Boolean(req.body.active) : true;
  employee.updatedAt = new Date().toISOString();
  const loginUser = data.users.find(user => user.id === employee.userId || user.employeeId === employee.id);
  if (loginUser) {
    loginUser.name = employee.name;
    loginUser.storeIds = employee.storeIds;
    loginUser.active = employee.active;
  }
  writeData(data); res.json(employee);
});

app.put('/api/employees/:id/login', auth, admin, (req, res) => {
  const data = readData();
  const employee = data.employees.find(item => item.id === req.params.id);
  if (!employee) return res.status(404).json({ error: 'العامل غير موجود' });
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!username) return res.status(400).json({ error: 'اسم المستخدم مطلوب' });
  if (password && !/^\d{4}$/.test(password)) return res.status(400).json({ error: 'كلمة مرور العامل يجب أن تتكون من 4 أرقام' });

  let user = data.users.find(item => item.id === employee.userId || item.employeeId === employee.id);
  if (!user && !password) return res.status(400).json({ error: 'كلمة مرور جديدة مطلوبة لإنشاء الدخول' });
  if (data.users.some(item => item.id !== user?.id && item.username.toLowerCase() === username.toLowerCase())) {
    return res.status(400).json({ error: 'اسم المستخدم موجود مسبقاً' });
  }

  if (!user) {
    user = { id: uid('u'), name: employee.name, username, passwordHash: bcrypt.hashSync(password, 12), role: 'worker', active: employee.active, storeIds: employee.storeIds, employeeId: employee.id };
    data.users.push(user);
    employee.userId = user.id;
  } else {
    user.name = employee.name;
    user.username = username;
    user.role = 'worker';
    user.active = employee.active;
    user.storeIds = employee.storeIds;
    if (password) user.passwordHash = bcrypt.hashSync(password, 12);
  }
  writeData(data);
  res.json({ id: user.id, username: user.username });
});

app.delete('/api/employees/:id', auth, admin, (req, res) => {
  const data = readData();
  const employee = data.employees.find(e => e.id === req.params.id);
  if (!employee) return res.status(404).json({ error: 'العامل غير موجود' });
  employee.active = false;
  employee.updatedAt = new Date().toISOString();
  const loginUser = data.users.find(user => user.id === employee.userId || user.employeeId === employee.id);
  if (loginUser) loginUser.active = false;
  writeData(data); res.json({ ok: true });
});

app.post('/api/employees/:id/debts', auth, admin, (req, res) => {
  const data = readData();
  const employee = data.employees.find(e => e.active && e.id === req.params.id);
  if (!employee) return res.status(404).json({error:'العامل غير موجود'});
  const {amount, reason, photo = ''} = req.body || {};
  if (!Number.isFinite(amount) || amount <= 0 || amount > 99999999 || Math.round(amount*100)/100 !== amount)
    return res.status(400).json({error:'أدخل مبلغًا صحيحًا أكبر من صفر'});
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 500)
    return res.status(400).json({error:'اكتب سبب المبلغ في حدود ٥٠٠ حرف'});
  if (typeof photo !== 'string' || photo.length > 4000000 || (photo && !/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(photo)))
    return res.status(400).json({error:'صورة التوثيق غير صالحة أو كبيرة جدًا'});
  (data.workerDebts ??= []).push({id:uid('debt'),employeeId:employee.id,amount,reason:reason.trim(),
    date:today(),photo,userId:req.user.id,createdAt:new Date().toISOString()});
  writeData(data);
  res.status(201).json(workerDebts(data,employee.id,true));
});

app.get('/api/employees/:id/debts/:debtId/photo', auth, admin, (req,res) => {
  const debt = readData().workerDebts?.find(d => d.id === req.params.debtId && d.employeeId === req.params.id);
  if (!debt?.photo) return res.status(404).json({error:'الصورة غير موجودة'});
  res.set('Cache-Control','private, no-store').type('image/jpeg').send(Buffer.from(debt.photo.split(',')[1],'base64'));
});

app.post('/api/employees/:id/debts/:debtId/settle', auth, admin, (req,res) => {
  const data = readData();
  const debt = data.workerDebts?.find(d => d.id === req.params.debtId && d.employeeId === req.params.id);
  if (!debt) return res.status(404).json({error:'المبلغ غير موجود'});
  const current = workerDebts(data,debt.employeeId).debts.find(d=>d.id===debt.id);
  const {method,amount,expected,month} = req.body || {};
  if (!current || current.amount !== expected) return res.status(409).json({error:'تغيّر المتبقي، حدّث الصفحة قبل السداد'});
  if (!['salary','manual','waiver'].includes(method) || !Number.isFinite(amount) || amount <= 0 ||
      amount > current.amount || Math.round(amount*100)/100 !== amount)
    return res.status(400).json({error:'اختر طريقة السداد وأدخل مبلغًا لا يتجاوز المتبقي'});
  const employee = data.employees.find(e=>e.active && e.id===debt.employeeId);
  if (!employee) return res.status(404).json({error:'العامل غير موجود'});
  const payment = {id:uid('settlement'),method,amount,date:today(),userId:req.user.id,createdAt:new Date().toISOString()};
  if (method === 'salary') {
    if (!validMonth(month)) return res.status(400).json({error:'اختر شهر الراتب'});
    if (payroll(data,employee,month).payable < amount)
      return res.status(400).json({error:'المبلغ أكبر من المتبقي من الراتب، اختر مبلغًا أقل'});
    payment.month = month;
    data.employeeDeductions.push({id:uid('d'),employeeId:employee.id,month,amount,date:payment.date,
      description:'سداد من الراتب · '+debt.reason,settlementId:payment.id,createdAt:payment.createdAt});
  }
  (debt.payments ??= []).push(payment);
  if (amount === current.amount) debt.settledAt = payment.createdAt;
  writeData(data);
  res.json(workerDebts(data,debt.employeeId,true));
});

app.get('/api/employees/:id/details', auth, admin, (req, res) => {
  const data = readData();
  const employee = data.employees.find(e => e.id === req.params.id);
  if (!employee) return res.status(404).json({ error: 'العامل غير موجود' });
  const month = String(req.query.month || today().slice(0, 7));
  if (!validMonth(month)) return res.status(400).json({ error: 'الشهر غير صالح' });
  const statement = payroll(data, employee, month);
  const matches = row => row.employeeId === employee.id && row.month === month;
  res.set('Cache-Control','private, no-store').json({ ...employee, ...statement, ...workerDebts(data,employee.id,true), deductions:data.employeeDeductions.filter(matches),
    deliveries:data.payrollDeliveries.filter(matches) });
});

app.get('/api/payroll/me', auth, workerOnly, (req, res) => {
  const data = readData();
  const linked = getWorkerEmployee(data, req.user.id);
  if (!linked) return res.status(403).json({ error: 'حساب العامل غير نشط' });
  const month = req.query.month ?? today().slice(0, 7);
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
    return res.status(400).json({ error: 'اختر شهرًا صحيحًا' });
  res.set('Cache-Control', 'private, no-store').json({...payroll(data, linked.employee, month), ...workerDebts(data,linked.employee.id)});
});

function documentStatus(data, employee, date) {
  return documents(employee,date).map(doc => {
    const image = data.documentPhotos?.[employee.id]?.[doc.key];
    if (!image) return doc;
    const photoUrl = '/api/employees/' + encodeURIComponent(employee.id) + '/documents/' + doc.key + '/photo?v=' + image.version;
    return {...doc, photoUrl};
  });
}

app.get('/api/employees/:id/documents/:key/photo', auth, (req,res) => {
  res.set('Cache-Control','private, no-store');
  const data = readData();
  const {id,key} = req.params;
  const isManager = req.user.role === 'admin' && data.users.some(u=>u.id===req.user.id && u.active && u.role==='admin');
  if (!isManager && (req.user.role !== 'worker' || getWorkerEmployee(data,req.user.id)?.employee.id !== id))
    return res.sendStatus(403);
  const photo = Object.hasOwn(documentNames,key) && data.documentPhotos?.[id]?.[key];
  if (!photo?.jpeg || !data.employees.some(e=>e.id===id && e.active)) return res.sendStatus(404);
  res.type('image/jpeg').send(Buffer.from(photo.jpeg,'base64'));
});

app.get('/api/document-status', auth, (req, res) => {
  const data = readData();
  if (req.user.role === 'admin') return res.json(alerts(data, today()));
  const linked = getWorkerEmployee(data, req.user.id);
  if (!linked) return res.sendStatus(403);
  res.json(documentStatus(data, linked.employee, today()));
});

app.put('/api/employees/:id/documents', auth, admin, (req, res) => {
  const data = readData();
  const employee = data.employees.find(e => e.active && e.id === req.params.id);
  if (!employee) return res.status(404).json({ error: 'العامل غير موجود' });
  const keys = Object.keys(documentNames);
  if (!keys.every(key => validExpiry(req.body?.[key])))
    return res.status(400).json({ error: 'أدخل تاريخ انتهاء ميلادي صحيحًا' });
  const changes = req.body.photos ?? {};
  if (typeof changes !== 'object' || Array.isArray(changes) || Object.keys(changes).some(k=>!keys.includes(k)))
    return res.status(400).json({error:'نوع الوثيقة غير صالح'});
  const photos = {...data.documentPhotos?.[employee.id]};
  for (const [key,photo] of Object.entries(changes)) {
    if (photo === null) {
      delete photos[key];
      continue;
    }
    if (typeof photo !== 'string' || photo.length > 5000000 || !/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(photo))
      return res.status(400).json({error:'صورة '+documentNames[key]+' غير صالحة أو كبيرة جدًا'});
    photos[key] = {jpeg:photo.split(',')[1],version:uid('doc')};
  }
  if (Object.keys(changes).length) (data.documentPhotos ??= {})[employee.id] = photos;
  employee.expiry = Object.fromEntries(keys.map(key => [key, req.body[key]]));
  employee.updatedAt = new Date().toISOString();
  writeData(data);
  res.json(documentStatus(data, employee, today()));
});

app.get('/api/attendance/me', auth, workerOnly, (req, res) => {
  const data = readData();
  const linked = getWorkerEmployee(data, req.user.id);
  if (!linked) return res.status(403).json({ error: 'حساب العامل غير مرتبط بسجل عامل نشط' });
  const date = today();
  const records = Array.isArray(data.attendance) ? data.attendance : [];
  const openRecord = records.filter(record => record.employeeId === linked.employee.id && record.checkInAt && !record.checkOutAt)
    .sort((a, b) => String(b.checkInAt).localeCompare(String(a.checkInAt)))[0];
  const attendance = openRecord || records.find(record => record.employeeId === linked.employee.id && record.date === date) || null;
  const stores = data.stores.filter(store => store.active && linked.employee.storeIds.includes(store.id)).map(store => ({ id: store.id, name: store.name }));
  const summary = attendance ? {
    id: attendance.id,
    date: attendance.date,
    storeId: attendance.storeId,
    checkInAt: attendance.checkInAt,
    checkOutAt: attendance.checkOutAt || null
  } : null;
  const target = assignedCollectionStore(data,linked.employee);
  const own = linked.employee.canCollect ? data.collections.filter(c => c.collectorId === req.user.id &&
    (c.pendingHandover || String(c.date).startsWith(date.slice(0,7)))).reverse() : [];
  const collectionAccess = linked.employee.canCollect ? {
    store: target ? {id:target.id,name:target.name,shiftType:target.shiftType,weeklyCash:!!target.weeklyCash} : null,
    entries: collectionDetails(data,own.filter((c,i) => c.pendingHandover || i < 10))
  } : null;
  res.json({ deletions:deletionNotices(data,req.user.id), receiptTypes, collectionAccess, documents: documentStatus(data, linked.employee, date), employee: { id: linked.employee.id, name: linked.employee.name, photo: linked.employee.photo || '', shiftStart: linked.employee.shiftStart || '', shiftEnd: linked.employee.shiftEnd || '' }, stores, attendance: summary });
});

app.post('/api/attendance/check-in', auth, workerOnly, (req, res) => {
  const data = readData();
  const linked = getWorkerEmployee(data, req.user.id);
  if (!linked) return res.status(403).json({ error: 'حساب العامل غير مرتبط بسجل عامل نشط' });
  const storeId = String(req.body.storeId || '');
  const store = data.stores.find(item => item.id === storeId && item.active && linked.employee.storeIds.includes(item.id));
  if (!store) return res.status(400).json({ error: 'اختر محلًا مسجلًا لك' });
  const photo = String(req.body.photo || '');
  if (photo.length > 7 * 1024 * 1024 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(photo)) {
    return res.status(400).json({ error: 'التقط صورة واضحة للعامل ثم أعد المحاولة' });
  }

  if (!Array.isArray(data.attendance)) data.attendance = [];
  const date = today();
  if (data.attendance.some(record => record.employeeId === linked.employee.id && record.date === date)) {
    return res.status(409).json({ error: 'التحضير مسجل لهذا اليوم بالفعل' });
  }
  if (data.attendance.some(record => record.employeeId === linked.employee.id && record.checkInAt && !record.checkOutAt)) {
    return res.status(409).json({ error: 'سجل المغادرة السابقة أولاً' });
  }

  const record = {
    id: uid('a'), employeeId: linked.employee.id, storeId, date,
    checkInAt: new Date().toISOString(), checkInPhoto: photo,
    checkOutAt: null, createdAt: new Date().toISOString()
  };
  data.attendance.push(record);
  writeData(data);
  res.status(201).json({ id: record.id, date: record.date, storeId: record.storeId, checkInAt: record.checkInAt });
});

app.post('/api/attendance/check-out', auth, workerOnly, (req, res) => {
  const data = readData();
  const linked = getWorkerEmployee(data, req.user.id);
  if (!linked) return res.status(403).json({ error: 'حساب العامل غير مرتبط بسجل عامل نشط' });
  const record = (Array.isArray(data.attendance) ? data.attendance : [])
    .filter(item => item.employeeId === linked.employee.id && item.checkInAt && !item.checkOutAt)
    .sort((a, b) => String(b.checkInAt).localeCompare(String(a.checkInAt)))[0];
  if (!record) return res.status(400).json({ error: 'لا يوجد تحضير مفتوح لتسجيل المغادرة' });
  record.checkOutAt = new Date().toISOString();
  writeData(data);
  res.json({ id: record.id, date: record.date, checkInAt: record.checkInAt, checkOutAt: record.checkOutAt });
});

app.get('/api/attendance', auth, admin, (req, res) => {
  const month = String(req.query.month || today().slice(0, 7));
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'الشهر غير صالح' });
  const data = readData();
  const records = (Array.isArray(data.attendance) ? data.attendance : [])
    .filter(record => String(record.date || '').startsWith(month))
    .sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.checkInAt).localeCompare(String(a.checkInAt)))
    .map(({ checkInPhoto, checkOutPhoto, ...record }) => ({
      ...record,
      checkInPhotoUrl: checkInPhoto ? `/api/attendance/${encodeURIComponent(record.id)}/photo/check-in` : '',
      checkOutPhotoUrl: checkOutPhoto ? `/api/attendance/${encodeURIComponent(record.id)}/photo/check-out` : ''
    }));
  res.json(records);
});

app.get('/api/attendance/:id/photo/:kind', auth, (req, res) => {
  const data = readData();
  const record = (Array.isArray(data.attendance) ? data.attendance : []).find(item => item.id === req.params.id);
  if (!record) return res.status(404).json({ error: 'سجل الحضور غير موجود' });
  const linkedUser = data.users.find(user => user.id === req.user.id && user.role === 'worker' && user.employeeId === record.employeeId);
  if (req.user.role !== 'admin' && !linkedUser) return res.status(403).json({ error: 'لا تملك صلاحية لعرض الصورة' });
  const photo = req.params.kind === 'check-in' ? record.checkInPhoto : req.params.kind === 'check-out' ? record.checkOutPhoto : '';
  const match = String(photo || '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return res.status(404).json({ error: 'الصورة غير موجودة' });
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Type', match[1]);
  res.send(Buffer.from(match[2], 'base64'));
});

app.post('/api/employees/:id/deductions', auth, admin, (req, res) => {
  const data = readData();
  const employee = data.employees.find(e => e.id === req.params.id);
  if (!employee) return res.status(404).json({ error: 'العامل غير موجود' });
  const amount = Number(req.body.amount);
  const month = String(req.body.month || today().slice(0, 7));
  const description = String(req.body.description || '').trim();
  const photo = typeof req.body.photo === 'string' ? req.body.photo : '';
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'الخصم يجب أن يكون رقماً أكبر من صفر' });
  if (!description) return res.status(400).json({ error: 'سبب الخصم مطلوب' });
  if (!photo) return res.status(400).json({ error: 'صورة الخصم مطلوبة' });
  if (!validMonth(month) || Math.round(amount*100)/100 !== amount)
    return res.status(400).json({ error: 'راجع الشهر والمبلغ' });
  const deduction = { id: uid('d'), employeeId: employee.id, month, amount, description, photo, date: req.body.date || today(), createdAt: new Date().toISOString() };
  data.employeeDeductions.push(deduction);
  writeData(data); res.status(201).json(deduction);
});

app.get('/api/employee-deductions/:id', auth, admin, (req, res) => {
  const data = readData();
  const deduction = data.employeeDeductions.find(d => d.id === req.params.id);
  if (!deduction) return res.status(404).json({ error: 'الخصم غير موجود' });
  res.json(deduction);
});

app.put('/api/employee-deductions/:id', auth, admin, (req, res) => {
  const data = readData();
  const deduction = data.employeeDeductions.find(d => d.id === req.params.id);
  if (!deduction) return res.status(404).json({ error: 'الخصم غير موجود' });
  if (deduction.settlementId) return res.status(409).json({error:'الخصم مرتبط بسداد مسجّل'});
  const amount = Number(req.body.amount);
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'الخصم يجب أن يكون رقماً أكبر من صفر' });
  if (!String(req.body.description || '').trim()) return res.status(400).json({ error: 'سبب الخصم مطلوب' });
  if (Math.round(amount*100)/100 !== amount) return res.status(400).json({error:'راجع المبلغ'});
  deduction.amount = amount;
  deduction.description = String(req.body.description).trim();
  deduction.date = req.body.date || deduction.date;
  if (typeof req.body.photo === 'string' && req.body.photo) deduction.photo = req.body.photo;
  deduction.updatedAt = new Date().toISOString();
  writeData(data); res.json(deduction);
});

app.delete('/api/employee-deductions/:id', auth, admin, (req, res) => {
  const data = readData();
  const index = data.employeeDeductions.findIndex(d => d.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'الخصم غير موجود' });
  if (data.employeeDeductions[index].settlementId) return res.status(409).json({error:'الخصم مرتبط بسداد مسجّل'});
  data.employeeDeductions.splice(index, 1); writeData(data); res.json({ ok: true });
});

app.post('/api/employees/:id/payroll-deliveries', auth, admin, (req, res) => {
  const data = readData();
  const employee = data.employees.find(e => e.id === req.params.id);
  if (!employee) return res.status(404).json({ error: 'العامل غير موجود' });
  const month = String(req.body.month || today().slice(0, 7));
  const amount = Number(req.body.amount);
  const paymentMethod = String(req.body.paymentMethod || 'cash');
  if (!['cash', 'transfer'].includes(paymentMethod)) return res.status(400).json({ error: 'اختر طريقة تسليم صحيحة' });
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'المبلغ يجب أن يكون رقماً أكبر من صفر' });
  if (!validMonth(month) || Math.round(amount*100)/100 !== amount) return res.status(400).json({error:'راجع الشهر والمبلغ'});
  const {payable:remaining} = payroll(data, employee, month);
  if (amount > remaining) return res.status(400).json({ error: `المبلغ أكبر من الراتب المتبقي (${remaining} ر.س)` });
  if (paymentMethod === 'cash') {
    const safeCash = getSafeCash(data);
    if (amount > safeCash) return res.status(400).json({ error: `رصيد الصندوق غير كافٍ (${safeCash} ر.س)` });
  }
  const delivery = { id: uid('p'),  employeeId: employee.id, employeeName: employee.name, month, amount, paymentMethod, date: req.body.date || today(), note: String(req.body.note || '').trim(), createdAt: new Date().toISOString() };
  data.payrollDeliveries.push(delivery);
  if (paymentMethod === 'cash') {
    data.safeTransactions.push({ id: uid('t'), type: 'withdrawal', amount, storeId: null, date: delivery.date, destination: 'رواتب العمال', note: `راتب ${employee.name} - ${month}${delivery.note ? ` - ${delivery.note}` : ''}`, recipient: employee.name, employeeId: employee.id, payrollDeliveryId: delivery.id, userId: req.user.id, createdAt: new Date().toISOString() });
  }
  writeData(data); res.status(201).json(delivery);
});

app.delete('/api/payroll-deliveries/:id', auth, admin, (req, res) => {
  const data = readData();
  const index = data.payrollDeliveries.findIndex(p => p.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'تسليم الراتب غير موجود' });
  data.payrollDeliveries.splice(index, 1);
  data.safeTransactions = data.safeTransactions.filter(t => t.payrollDeliveryId !== req.params.id);
  writeData(data); res.json({ ok: true });
});

app.get('/api/reports/monthly', auth, (req, res) => {
  const data = readData();
  const month = String(req.query.month || today().slice(0, 7));
  const storeId = String(req.query.storeId || '');
  const stores = data.stores.filter(s => s.active && canUseStore(req, s.id) && (!storeId || s.id === storeId));
  const storeIds = new Set(stores.map(store => store.id));
  const collections = data.collections.filter(collection => storeIds.has(collection.storeId) && String(collection.date).startsWith(month));
  const report = stores.map(store => {
    const dateSet = new Set();
    data.collections.filter(c => c.storeId === store.id && c.date.startsWith(month)).forEach(c => dateSet.add(c.date));
    data.expenses.filter(e => e.storeId === store.id && e.date.startsWith(month)).forEach(e => dateSet.add(e.date));
    const rows = [...dateSet].sort().map(date => {
      const collections = data.collections.filter(c => c.storeId === store.id && c.date === date);
      const {firstShift,secondShift,correction} = reportShifts(store,date,collections);
      const collectionExpense = collections.reduce((sum, c) => sum + Number(c.expense || 0), 0);
      const expense = collectionExpense + data.expenses.filter(e => e.storeId === store.id && e.date === date).reduce((sum, e) => sum + Number(e.amount), 0);
      const expenseDescription = collections.map(c => c.expenseDescription).filter(Boolean).join('، ') || '—';
      const day = new Intl.DateTimeFormat('ar-SA', { weekday: 'long', timeZone: 'Asia/Riyadh' }).format(new Date(`${date}T12:00:00`));
      return {
        date,
        day,
        correction,
        cash1: Number(firstShift.cash || 0),
        network1: Number(firstShift.network || 0),
        cash2: Number(secondShift.cash || 0),
        network2: Number(secondShift.network || 0),
        expense,
        expenseDescription
      };
    });
    const totals = rows.reduce((sum, row) => ({ cash1: sum.cash1 + row.cash1, network1: sum.network1 + row.network1, cash2: sum.cash2 + row.cash2, network2: sum.network2 + row.network2, expense: sum.expense + row.expense }), { cash1: 0, network1: 0, cash2: 0, network2: 0, expense: 0 });
    return { store, rows, totals };
  });
  res.json({ month, report, collections:collectionDetails(data,collections) });
});

ensureData();
app.get('/health', (req, res) => res.set('X-State-Revision',revision).json({ ok: true, database: pgPool ? 'postgresql' : 'json' }));
await initDatabaseStorage();
app.listen(PORT, () => {
  console.log(`Server is running on http://localhost:${PORT}`);
});
