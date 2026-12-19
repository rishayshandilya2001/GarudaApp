'use strict';

/**
 * AIC dashboard - LOCAL (offline) server for a laptop on a closed network (WiMAX).
 * No internet needed. Data lives in ./data/aic.db (SQLite), HTTPS uses a self-signed certificate.
 *
 * Same rules as the cloud version:
 *  - ICV_NUMBER is the key; a tank is at ONE checkpoint at a time.
 *  - IN raises a checkpoint's count, OUT lowers it.
 *  - Duplicate IN at same checkpoint -> rejected.  IN elsewhere -> auto-OUT from the old one.
 *  - OUT at wrong place / never scanned -> rejected.
 * Extra for flaky networks:
 *  - Every scan carries a unique scanId. Re-sending the same scan is safe (ignored, answered OK).
 *  - A scan that waited in a phone's offline queue keeps its ORIGINAL time (phone clock skew cancelled out).
 *  - If a queued scan is older than the tank's newest scan, it is logged but does not change the tank's position.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const express = require('express');
const selfsigned = require('selfsigned');
const { DatabaseSync } = require('node:sqlite');

const HTTPS_PORT = Number(process.env.HTTPS_PORT) || 3443;
const HTTP_PORT = Number(process.env.HTTP_PORT) || 3000;
const HTTP_ONLY = process.env.HTTP_ONLY === '1'; // testing only
const ACCESS_CODE = (process.env.ACCESS_CODE || '').trim();
const APP_TZ = process.env.APP_TIMEZONE || 'Asia/Kolkata';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const BACKUP_MINUTES = Number(process.env.BACKUP_MINUTES) || 10;

fs.mkdirSync(path.join(DATA_DIR, 'backup'), { recursive: true });

const PUBLIC_DIR = fs.existsSync(path.join(__dirname, 'public'))
  ? path.join(__dirname, 'public')
  : path.join(__dirname, '..', 'public');

// ---------------------------------------------------------------------------
const CHECKPOINTS = {
  sp:       { label: 'Crossed SP',        inStatus: 'Crossed',      outStatus: 'Exited / Out' },
  rv:       { label: 'Crossed RV',        inStatus: 'Crossed',      outStatus: 'Exited / Out' },
  lat1:     { label: 'Lateral 1',         inStatus: 'Crossed',      outStatus: 'Exited / Out' },
  avwa:     { label: 'Inside AVWA',       inStatus: 'Entered',      outStatus: 'Exited / Out' },
  lat2:     { label: 'Lateral 2',         inStatus: 'Crossed',      outStatus: 'Exited / Out' },
  vsl:      { label: 'Inside VSL',        inStatus: 'Entered',      outStatus: 'Exited / Out' },
  bcp:      { label: 'Crossed BCP',       inStatus: 'Crossed',      outStatus: 'Exited / Out' },
  casualty: { label: 'Casualty / Repair', inStatus: 'Under Repair', outStatus: 'Cleared / Out' }
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const tzFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: APP_TZ, year: 'numeric', month: 'numeric', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
function fmtTime(ms) {
  const p = {};
  for (const part of tzFormatter.formatToParts(new Date(ms))) p[part.type] = part.value;
  const d = `${p.day} ${MONTHS[Number(p.month) - 1]} ${p.year}`;
  const s = `${p.hour}:${p.minute} h`;
  return { date: d, short: s, full: `${d}, ${s}` };
}

// ---------------------------------------------------------------------------
// Database (synchronous SQLite: one request at a time, so no race conditions)
// ---------------------------------------------------------------------------
const DB_FILE = path.join(DATA_DIR, 'aic.db');
const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
db.exec(`
CREATE TABLE IF NOT EXISTS vehicles (
  icv_number         TEXT PRIMARY KEY,
  cg                 TEXT NOT NULL DEFAULT '—',
  ct                 TEXT NOT NULL DEFAULT '—',
  tp                 TEXT NOT NULL DEFAULT '—',
  commander          TEXT NOT NULL DEFAULT '—',
  driver             TEXT NOT NULL DEFAULT '—',
  unit               TEXT NOT NULL DEFAULT '—',
  current_checkpoint TEXT,
  current_since      INTEGER,
  last_scan_at       INTEGER,
  last_scan_label    TEXT NOT NULL DEFAULT '—',
  created_at         INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS scan_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_id     TEXT UNIQUE,
  icv_number  TEXT NOT NULL,
  checkpoint  TEXT NOT NULL,
  direction   TEXT NOT NULL CHECK (direction IN ('IN','OUT')),
  auto        INTEGER NOT NULL DEFAULT 0,
  applied     INTEGER NOT NULL DEFAULT 1,
  note        TEXT,
  raw         TEXT,
  scanned_at  INTEGER NOT NULL,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS scan_events_icv_idx ON scan_events (icv_number, id);
`);

const q = {
  insVeh: db.prepare(`INSERT OR IGNORE INTO vehicles (icv_number, cg, ct, commander, driver, created_at)
                      VALUES (?, COALESCE(?, '—'), COALESCE(?, '—'), COALESCE(?, '—'), COALESCE(?, '—'), ?)`),
  getVeh: db.prepare('SELECT * FROM vehicles WHERE icv_number = ?'),
  findScan: db.prepare('SELECT id FROM scan_events WHERE scan_id = ?'),
  insEv: db.prepare(`INSERT INTO scan_events (scan_id, icv_number, checkpoint, direction, auto, applied, note, raw, scanned_at, received_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  updVeh: db.prepare(`UPDATE vehicles SET cg = COALESCE(?, cg), ct = COALESCE(?, ct), commander = COALESCE(?, commander),
                      driver = COALESCE(?, driver), current_checkpoint = ?, current_since = ?, last_scan_at = ?, last_scan_label = ?
                      WHERE icv_number = ?`),
  updMeta: db.prepare(`UPDATE vehicles SET cg = COALESCE(?, cg), ct = COALESCE(?, ct), commander = COALESCE(?, commander),
                       driver = COALESCE(?, driver) WHERE icv_number = ?`),
  maxId: db.prepare('SELECT COALESCE(MAX(id), 0) AS v FROM scan_events'),
  allVeh: db.prepare('SELECT * FROM vehicles ORDER BY last_scan_at DESC, icv_number'),
  allEv: db.prepare('SELECT id, icv_number, checkpoint, direction, scanned_at FROM scan_events WHERE applied = 1 ORDER BY id'),
  events: db.prepare(`SELECT id, icv_number, checkpoint, direction, auto, applied, note, scanned_at
                      FROM scan_events ORDER BY id DESC LIMIT ?`),
  eventsIcv: db.prepare(`SELECT id, icv_number, checkpoint, direction, auto, applied, note, scanned_at
                         FROM scan_events WHERE icv_number = ? ORDER BY id DESC LIMIT ?`),
  eventsAll: db.prepare(`SELECT id, icv_number, checkpoint, direction, auto, applied, note, scanned_at
                         FROM scan_events ORDER BY id`)
};

// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
function clean(v, max = 100) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim().slice(0, max);
  return s.length ? s : null;
}
const ICV_PATTERN = /^[\p{L}\p{N} _\-/.]{1,64}$/u;
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function csvCell(v) { return `"${String(v ?? '').replace(/"/g, '""')}"`; }

// ---------------------------------------------------------------------------
let stateCache = null;

function processScan(body) {
  const { payload, checkpoint, direction } = body || {};
  const scanId = clean(body && body.scanId, 80);
  if (!CHECKPOINTS[checkpoint]) throw new HttpError(400, 'BAD_CHECKPOINT', 'Unknown checkpoint.');
  if (direction !== 'IN' && direction !== 'OUT') throw new HttpError(400, 'BAD_DIRECTION', 'Direction must be IN or OUT.');

  let data = payload;
  if (typeof data === 'string') { try { data = JSON.parse(data); } catch (e) { data = null; } }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new HttpError(400, 'BAD_PAYLOAD', 'QR payload must be a JSON object.');
  }
  const icv = clean(data.ICV_NUMBER ?? data.TANK_ID, 64);
  if (!icv) throw new HttpError(400, 'NO_ICV', 'QR payload is missing "ICV_NUMBER".');
  if (!ICV_PATTERN.test(icv)) throw new HttpError(400, 'BAD_ICV', 'ICV_NUMBER has invalid characters.');

  const cgRaw = clean(data.CG, 40);
  const meta = {
    cg: cgRaw ? `CG ${cgRaw.replace(/^CG\s*/i, '')}` : null,
    ct: clean(data.CT_PLATOON),
    commander: clean(data.ICV_COMMANDER),
    driver: clean(data.DRIVER)
  };
  const cp = CHECKPOINTS[checkpoint];

  // Scan time: now, minus how long the scan sat in the phone's queue (measured on the phone's own clock).
  const nowMs = Date.now();
  let scannedAt = nowMs;
  const cNow = Number(body.clientNow), cTs = Number(body.clientTs);
  if (Number.isFinite(cNow) && Number.isFinite(cTs)) {
    const age = Math.min(Math.max(cNow - cTs, 0), 7 * 24 * 3600 * 1000);
    scannedAt = nowMs - age;
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    if (scanId && q.findScan.get(scanId)) {
      db.exec('ROLLBACK');
      return { ok: true, duplicate: true, message: `${icv}: this scan was already recorded.`, icv, direction, checkpoint, time: fmtTime(scannedAt).full };
    }

    q.insVeh.run(icv, meta.cg, meta.ct, meta.commander, meta.driver, nowMs);
    const veh = q.getVeh.get(icv);
    const cur = veh.current_checkpoint;
    const raw = JSON.stringify({ ICV_NUMBER: icv, DRIVER: meta.driver, ICV_COMMANDER: meta.commander, CG: cgRaw, CT_PLATOON: meta.ct });
    const nowFmt = fmtTime(scannedAt);

    // Older than the tank's newest scan (queued scan arriving late): keep it in the log, don't move the tank.
    if (veh.last_scan_at && scannedAt < veh.last_scan_at) {
      const ev = q.insEv.run(scanId, icv, checkpoint, direction, 0, 0,
        'Late scan: older than this tank\'s latest scan, position not changed', raw, scannedAt, nowMs);
      q.updMeta.run(meta.cg, meta.ct, meta.commander, meta.driver, icv);
      db.exec('COMMIT');
      stateCache = null;
      return { ok: true, late: true, message: `${icv} ${direction} at ${cp.label} saved in log (older scan, position unchanged)`,
               icv, direction, checkpoint, time: nowFmt.full, version: Number(ev.lastInsertRowid) };
    }

    let autoOut = null, message, label, newCur, newSince;
    if (direction === 'IN') {
      if (cur === checkpoint) {
        const since = veh.current_since ? fmtTime(veh.current_since).full : 'earlier';
        throw new HttpError(409, 'ALREADY_IN', `${icv} is already IN at ${cp.label} (since ${since}). Duplicate scan ignored.`);
      }
      if (cur) {
        const prev = CHECKPOINTS[cur];
        q.insEv.run(null, icv, cur, 'OUT', 1, 1,
          `Auto-OUT: IN scanned at ${cp.label} before OUT at ${prev ? prev.label : cur}`, null, scannedAt, nowMs);
        autoOut = { checkpoint: cur, label: prev ? prev.label : cur };
      }
      newCur = checkpoint; newSince = scannedAt;
      label = `${nowFmt.short} (${cp.label} IN)`;
      message = autoOut ? `${icv} IN at ${cp.label} (auto-OUT from ${autoOut.label})` : `${icv} IN at ${cp.label}`;
    } else {
      if (!cur) throw new HttpError(409, 'NOT_IN', `${icv} is not IN at any checkpoint, so OUT at ${cp.label} was rejected.`);
      if (cur !== checkpoint) {
        const where = CHECKPOINTS[cur] ? CHECKPOINTS[cur].label : cur;
        throw new HttpError(409, 'WRONG_CHECKPOINT',
          `${icv} is currently IN at ${where}, not ${cp.label}. Scan OUT at ${where}, or scan IN at ${cp.label} to move it.`);
      }
      newCur = null; newSince = null;
      label = `${nowFmt.short} (${cp.label} OUT)`;
      message = `${icv} OUT from ${cp.label}`;
    }

    const ev = q.insEv.run(scanId, icv, checkpoint, direction, 0, 1, null, raw, scannedAt, nowMs);
    q.updVeh.run(meta.cg, meta.ct, meta.commander, meta.driver, newCur, newSince, scannedAt, label, icv);
    db.exec('COMMIT');
    stateCache = null;
    return { ok: true, message, icv, direction, checkpoint, autoOut, time: nowFmt.full, version: Number(ev.lastInsertRowid) };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (e) { /* already closed */ }
    throw err;
  }
}

function buildState() {
  const vehRows = q.allVeh.all();
  const evRows = q.allEv.all();
  const logsByVeh = new Map();
  let version = Number(q.maxId.get().v);
  for (const e of evRows) {
    let logs = logsByVeh.get(e.icv_number);
    if (!logs) { logs = {}; logsByVeh.set(e.icv_number, logs); }
    const t = fmtTime(e.scanned_at);
    if (e.direction === 'IN') logs[e.checkpoint] = { inT: t, outT: null };
    else if (logs[e.checkpoint] && !logs[e.checkpoint].outT) logs[e.checkpoint].outT = t;
  }
  const counts = {};
  for (const id of Object.keys(CHECKPOINTS)) counts[id] = 0;
  const vehicles = vehRows.map((v) => {
    const raw = logsByVeh.get(v.icv_number) || {};
    const logs = {};
    for (const [cpId, l] of Object.entries(raw)) {
      const m = CHECKPOINTS[cpId];
      if (!m) continue;
      logs[cpId] = {
        status: l.outT ? m.outStatus : m.inStatus,
        time: l.inT.full, shortTime: l.inT.short, inTime: l.inT.full, inShortTime: l.inT.short,
        ...(l.outT ? { outTime: l.outT.full, outShortTime: l.outT.short } : {})
      };
    }
    if (v.current_checkpoint && counts[v.current_checkpoint] !== undefined) counts[v.current_checkpoint] += 1;
    return { id: v.icv_number, cg: v.cg, ct: v.ct, tp: v.tp, tc: v.commander, driver: v.driver, unit: v.unit,
             currentPos: v.current_checkpoint, lastScan: v.last_scan_label, logs };
  });
  return { version, serverTime: fmtTime(Date.now()).full, counts, vehicles };
}

// ---------------------------------------------------------------------------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', false);
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
app.use(express.json({ limit: '20kb' }));

app.get('/api/health', (req, res) => res.json({ ok: true, mode: 'local' }));

const failedAuth = new Map();
app.use('/api', (req, res, next) => {
  if (!ACCESS_CODE) return next();
  const now = Date.now();
  const rec = failedAuth.get(req.ip);
  if (rec && rec.resetAt > now && rec.count >= 20) {
    return res.status(429).json({ ok: false, code: 'TOO_MANY_ATTEMPTS', error: 'Too many wrong access codes. Try again in a few minutes.' });
  }
  const supplied = req.get('x-access-code') || req.query.code || '';
  if (supplied && safeEqual(supplied, ACCESS_CODE)) return next();
  if (supplied) {
    const fresh = rec && rec.resetAt > now ? rec : { count: 0, resetAt: now + 10 * 60 * 1000 };
    fresh.count += 1;
    failedAuth.set(req.ip, fresh);
  }
  return res.status(401).json({ ok: false, code: 'UNAUTHORIZED', error: 'Access code required.' });
});

app.get('/api/state', (req, res, next) => {
  try {
    const version = Number(q.maxId.get().v);
    const since = req.query.since !== undefined ? Number(req.query.since) : null;
    if (since !== null && since === version) return res.json({ unchanged: true, version });
    if (!stateCache || stateCache.version !== version) stateCache = buildState();
    res.set('Cache-Control', 'no-store');
    res.json(stateCache);
  } catch (err) { next(err); }
});

app.post('/api/scan', (req, res, next) => {
  try { res.json(processScan(req.body)); } catch (err) { next(err); }
});

app.get('/api/events', (req, res, next) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 5000);
    const icv = clean(req.query.icv, 64);
    const rows = icv ? q.eventsIcv.all(icv, limit) : q.events.all(limit);
    res.set('Cache-Control', 'no-store');
    res.json({ events: rows.map(fmtEvent) });
  } catch (err) { next(err); }
});

function fmtEvent(e) {
  return {
    id: Number(e.id), icv: e.icv_number, checkpoint: e.checkpoint,
    checkpointLabel: CHECKPOINTS[e.checkpoint] ? CHECKPOINTS[e.checkpoint].label : e.checkpoint,
    direction: e.direction, auto: !!e.auto, applied: !!e.applied, note: e.note, time: fmtTime(e.scanned_at).full
  };
}

// Whole scan history as an Excel-friendly CSV (open in browser: /api/export.csv)
app.get('/api/export.csv', (req, res, next) => {
  try {
    const rows = q.eventsAll.all().map(fmtEvent);
    const head = ['#', 'Time', 'ICV', 'Checkpoint', 'Direction', 'Auto', 'Counted', 'Note'];
    const lines = [head.map(csvCell).join(',')].concat(rows.map((e) =>
      [e.id, e.time, e.icv, e.checkpointLabel, e.direction, e.auto ? 'yes' : '', e.applied ? 'yes' : 'no', e.note || ''].map(csvCell).join(',')));
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="AIC_all_scans.csv"' });
    res.send('\ufeff' + lines.join('\r\n'));
  } catch (err) { next(err); }
});

app.post('/api/admin/reset', (req, res, next) => {
  try {
    if (!ACCESS_CODE) throw new HttpError(403, 'RESET_DISABLED', 'Reset is disabled because no ACCESS_CODE is configured.');
    if (!req.body || req.body.confirm !== 'RESET') throw new HttpError(400, 'NEED_CONFIRM', 'Send {"confirm":"RESET"} to wipe all data.');
    backupNow('before-reset');
    db.exec('BEGIN IMMEDIATE; DELETE FROM scan_events; DELETE FROM vehicles; COMMIT;');
    stateCache = null;
    res.json({ ok: true, message: 'All vehicles and scan history deleted (a backup copy was saved first).' });
  } catch (err) { try { db.exec('ROLLBACK'); } catch (e) { /* none open */ } next(err); }
});

app.use('/api', (req, res) => res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Unknown API route.' }));
app.use(express.static(PUBLIC_DIR, {
  setHeaders(res, filePath) { if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); }
}));

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err instanceof HttpError) return res.status(err.status).json({ ok: false, code: err.code, error: err.message });
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ ok: false, code: 'BAD_JSON', error: 'Request body is not valid JSON.' });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ ok: false, code: 'TOO_LARGE', error: 'Request body too large.' });
  console.error('Unhandled error:', err);
  res.status(500).json({ ok: false, code: 'SERVER_ERROR', error: 'Server error. Please retry.' });
});

// ---------------------------------------------------------------------------
// Backups: copy of the database every few minutes (keeps the newest 30)
// ---------------------------------------------------------------------------
function backupNow(tag = 'auto') {
  try {
    const d = new Date();
    const stamp = d.toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const target = path.join(DATA_DIR, 'backup', `aic-${stamp}-${tag}.db`);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    fs.copyFileSync(DB_FILE, target);
    const files = fs.readdirSync(path.join(DATA_DIR, 'backup')).filter((f) => f.endsWith('.db')).sort();
    for (const f of files.slice(0, Math.max(0, files.length - 30))) fs.unlinkSync(path.join(DATA_DIR, 'backup', f));
  } catch (err) { console.error('Backup failed:', err.message); }
}

// ---------------------------------------------------------------------------
// HTTPS certificate (self-signed, valid for every IP this laptop has)
// ---------------------------------------------------------------------------
function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

function loadOrCreateCert(ips) {
  const certFile = path.join(DATA_DIR, 'cert.json');
  const wanted = JSON.stringify(['localhost', '127.0.0.1', ...ips].sort());
  try {
    const saved = JSON.parse(fs.readFileSync(certFile, 'utf8'));
    if (saved.names === wanted && saved.expires > Date.now() + 30 * 24 * 3600 * 1000) return saved;
  } catch (e) { /* create new */ }
  const altNames = [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }, ...ips.map((ip) => ({ type: 7, ip }))];
  const pems = selfsigned.generate([{ name: 'commonName', value: 'AIC Dashboard' }], {
    days: 365, keySize: 2048, algorithm: 'sha256',
    extensions: [{ name: 'subjectAltName', altNames }]
  });
  const saved = { names: wanted, expires: Date.now() + 364 * 24 * 3600 * 1000, key: pems.private, cert: pems.cert };
  fs.writeFileSync(certFile, JSON.stringify(saved));
  return saved;
}

// ---------------------------------------------------------------------------
function start() {
  const ips = lanAddresses();
  const lines = [];
  if (HTTP_ONLY) {
    http.createServer(app).listen(HTTP_PORT, '0.0.0.0');
    lines.push(`(test mode) http://localhost:${HTTP_PORT}`);
  } else {
    const c = loadOrCreateCert(ips);
    https.createServer({ key: c.key, cert: c.cert }, app).listen(HTTPS_PORT, '0.0.0.0');
    // Plain-http address just bounces people to the https one.
    http.createServer((req, res) => {
      const host = String(req.headers.host || 'localhost').replace(/:\d+$/, '');
      res.writeHead(301, { Location: `https://${host}:${HTTPS_PORT}${req.url}` });
      res.end();
    }).listen(HTTP_PORT, '0.0.0.0').on('error', () => { /* port 3000 busy: https still works */ });
    for (const ip of ips) lines.push(`https://${ip}:${HTTPS_PORT}`);
    if (!ips.length) lines.push('(no network found - connect the laptop to the WiMAX network)');
  }

  console.log('');
  console.log('==============================================================');
  console.log('  AIC DASHBOARD SERVER CHALU HAI  (internet ki zaroorat nahi)');
  console.log('==============================================================');
  console.log('  Phones / tablets pe ye address kholo:');
  for (const l of lines) console.log('      ' + l);
  console.log('');
  console.log(`  Laptop pe:  ${HTTP_ONLY ? `http://localhost:${HTTP_PORT}` : `https://localhost:${HTTPS_PORT}`}`);
  console.log(`  Time zone : ${APP_TZ}   | Laptop time abhi: ${fmtTime(Date.now()).full}`);
  console.log(`  Access code: ${ACCESS_CODE ? 'ON' : 'OFF (koi code nahi)'}`);
  console.log(`  Data file : ${DB_FILE}`);
  console.log(`  Poora scan history (Excel): /api/export.csv`);
  console.log('  Is window ko BAND mat karna, warna server band ho jaayega.');
  console.log('==============================================================');

  backupNow('start');
  setInterval(() => backupNow('auto'), BACKUP_MINUTES * 60 * 1000).unref();
}

function shutdown() {
  try { backupNow('exit'); db.close(); } catch (e) { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

start();
