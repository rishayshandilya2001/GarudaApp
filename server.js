'use strict';

/**
 * AIC – Armoured Induction Cell backend
 *
 * Rules (as specified by the owner):
 *  - Every tank has a QR with {"ICV_NUMBER","DRIVER","ICV_COMMANDER","CG","CT_PLATOON"}
 *  - ICV_NUMBER is the primary key.
 *  - A tank can be at ONE checkpoint at a time.
 *  - IN scan  -> count of that checkpoint goes up.
 *  - OUT scan -> count of that checkpoint goes down.
 *
 * Edge-case decisions:
 *  - Duplicate IN at the same checkpoint        -> rejected (409), count unchanged.
 *  - IN at checkpoint B while still IN at A     -> A is auto-OUT'ed (logged as auto), then IN at B.
 *  - OUT at a checkpoint the tank is not at     -> rejected (409) with a message saying where it is.
 *  - OUT for a tank that was never scanned      -> rejected (409).
 *  - Concurrent scans of the same ICV           -> serialised with a row lock.
 *  - Every accepted scan (incl. auto-OUT)       -> appended to scan_events (audit trail, never edited).
 */

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT) || 3000;
const ACCESS_CODE = process.env.ACCESS_CODE || '';
const APP_TZ = process.env.APP_TIMEZONE || 'Asia/Kolkata';
const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  console.error('DATABASE_URL is not set. Add a Postgres database and reference its DATABASE_URL.');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Checkpoints (must match the ids used in public/index.html)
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

// ---------------------------------------------------------------------------
// Time formatting (always in the exercise time zone, default IST)
// ---------------------------------------------------------------------------
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const tzFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: APP_TZ,
  year: 'numeric',
  month: 'numeric',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
});

function fmtTime(date) {
  const p = {};
  for (const part of tzFormatter.formatToParts(date)) p[part.type] = part.value;
  const d = `${p.day} ${MONTHS[Number(p.month) - 1]} ${p.year}`;
  const s = `${p.hour}:${p.minute} h`;
  return { date: d, short: s, full: `${d}, ${s}` };
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------
const pool = new Pool({
  connectionString: DATABASE_URL,
  max: 10,
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : undefined
});
pool.on('error', (err) => console.error('Unexpected PG pool error:', err.message));

const SCHEMA = `
CREATE TABLE IF NOT EXISTS vehicles (
  icv_number         TEXT PRIMARY KEY,
  cg                 TEXT NOT NULL DEFAULT '—',
  ct                 TEXT NOT NULL DEFAULT '—',
  tp                 TEXT NOT NULL DEFAULT '—',
  commander          TEXT NOT NULL DEFAULT '—',
  driver             TEXT NOT NULL DEFAULT '—',
  unit               TEXT NOT NULL DEFAULT '—',
  current_checkpoint TEXT,
  current_since      TIMESTAMPTZ,
  last_scan_at       TIMESTAMPTZ,
  last_scan_label    TEXT NOT NULL DEFAULT '—',
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS scan_events (
  id          BIGSERIAL PRIMARY KEY,
  icv_number  TEXT NOT NULL,
  checkpoint  TEXT NOT NULL,
  direction   TEXT NOT NULL CHECK (direction IN ('IN', 'OUT')),
  auto        BOOLEAN NOT NULL DEFAULT false,
  note        TEXT,
  raw         JSONB,
  scanned_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS scan_events_icv_idx ON scan_events (icv_number, id);
CREATE INDEX IF NOT EXISTS vehicles_cp_idx ON vehicles (current_checkpoint);
`;

async function initDb() {
  for (let attempt = 1; attempt <= 30; attempt++) {
    try {
      await pool.query(SCHEMA);
      console.log('Database ready.');
      return;
    } catch (err) {
      console.error(`DB not ready (attempt ${attempt}/30): ${err.message}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw new Error('Database never became ready.');
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function clean(value, max = 100) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim().slice(0, max);
  return s.length ? s : null;
}

const ICV_PATTERN = /^[\p{L}\p{N} _\-/.]{1,64}$/u;

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ---------------------------------------------------------------------------
// Scan logic (single transaction, row-locked per ICV)
// ---------------------------------------------------------------------------
async function processScan({ payload, checkpoint, direction }) {
  if (!CHECKPOINTS[checkpoint]) {
    throw new HttpError(400, 'BAD_CHECKPOINT', 'Unknown checkpoint.');
  }
  if (direction !== 'IN' && direction !== 'OUT') {
    throw new HttpError(400, 'BAD_DIRECTION', 'Direction must be IN or OUT.');
  }

  let data = payload;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch (e) { data = null; }
  }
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
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Create the row if this is the first time we see the ICV, then lock it.
    await client.query(
      `INSERT INTO vehicles (icv_number, cg, ct, commander, driver)
       VALUES ($1, COALESCE($2::text, '—'), COALESCE($3::text, '—'), COALESCE($4::text, '—'), COALESCE($5::text, '—'))
       ON CONFLICT (icv_number) DO NOTHING`,
      [icv, meta.cg, meta.ct, meta.commander, meta.driver]
    );
    const locked = await client.query('SELECT * FROM vehicles WHERE icv_number = $1 FOR UPDATE', [icv]);
    const veh = locked.rows[0];
    const cur = veh.current_checkpoint;
    const nowRow = await client.query('SELECT now() AS now');
    const now = nowRow.rows[0].now;
    const nowFmt = fmtTime(now);

    let autoOut = null;
    let message;
    let lastScanLabel;
    let newCurrent;
    let newSince;

    if (direction === 'IN') {
      if (cur === checkpoint) {
        const since = veh.current_since ? fmtTime(veh.current_since).full : 'earlier';
        throw new HttpError(409, 'ALREADY_IN',
          `${icv} is already IN at ${cp.label} (since ${since}). Duplicate scan ignored.`);
      }
      if (cur) {
        const prev = CHECKPOINTS[cur];
        await client.query(
          `INSERT INTO scan_events (icv_number, checkpoint, direction, auto, note)
           VALUES ($1, $2, 'OUT', true, $3)`,
          [icv, cur, `Auto-OUT: IN scanned at ${cp.label} before OUT at ${prev ? prev.label : cur}`]
        );
        autoOut = { checkpoint: cur, label: prev ? prev.label : cur };
      }
      newCurrent = checkpoint;
      newSince = now;
      lastScanLabel = `${nowFmt.short} (${cp.label} IN)`;
      message = autoOut
        ? `${icv} IN at ${cp.label} (auto-OUT from ${autoOut.label})`
        : `${icv} IN at ${cp.label}`;
    } else {
      if (!cur) {
        throw new HttpError(409, 'NOT_IN',
          `${icv} is not IN at any checkpoint, so OUT at ${cp.label} was rejected.`);
      }
      if (cur !== checkpoint) {
        const where = CHECKPOINTS[cur] ? CHECKPOINTS[cur].label : cur;
        throw new HttpError(409, 'WRONG_CHECKPOINT',
          `${icv} is currently IN at ${where}, not ${cp.label}. Scan OUT at ${where}, or scan IN at ${cp.label} to move it.`);
      }
      newCurrent = null;
      newSince = null;
      lastScanLabel = `${nowFmt.short} (${cp.label} OUT)`;
      message = `${icv} OUT from ${cp.label}`;
    }

    const ev = await client.query(
      `INSERT INTO scan_events (icv_number, checkpoint, direction, raw)
       VALUES ($1, $2, $3, $4::jsonb) RETURNING id`,
      [icv, checkpoint, direction, JSON.stringify({
        ICV_NUMBER: icv,
        DRIVER: meta.driver,
        ICV_COMMANDER: meta.commander,
        CG: cgRaw,
        CT_PLATOON: meta.ct
      })]
    );

    await client.query(
      `UPDATE vehicles SET
         cg        = COALESCE($2::text, cg),
         ct        = COALESCE($3::text, ct),
         commander = COALESCE($4::text, commander),
         driver    = COALESCE($5::text, driver),
         current_checkpoint = $6,
         current_since      = $7,
         last_scan_at       = $8,
         last_scan_label    = $9
       WHERE icv_number = $1`,
      [icv, meta.cg, meta.ct, meta.commander, meta.driver, newCurrent, newSince, now, lastScanLabel]
    );

    await client.query('COMMIT');
    stateCache = null;
    return { ok: true, message, icv, direction, checkpoint, autoOut, time: nowFmt.full, version: Number(ev.rows[0].id) };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// State for the dashboard (same shape the frontend already renders)
// ---------------------------------------------------------------------------
let stateCache = null;

async function currentVersion() {
  const r = await pool.query('SELECT COALESCE(MAX(id), 0) AS v FROM scan_events');
  return Number(r.rows[0].v);
}

async function buildState() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const vehRes = await client.query(
      'SELECT * FROM vehicles ORDER BY last_scan_at DESC NULLS LAST, icv_number'
    );
    const evRes = await client.query(
      'SELECT id, icv_number, checkpoint, direction, scanned_at FROM scan_events ORDER BY id'
    );
    await client.query('COMMIT');

    // Latest IN (and the OUT that followed it) per vehicle per checkpoint.
    const logsByVeh = new Map();
    let version = 0;
    for (const e of evRes.rows) {
      version = Number(e.id);
      let logs = logsByVeh.get(e.icv_number);
      if (!logs) { logs = {}; logsByVeh.set(e.icv_number, logs); }
      const t = fmtTime(e.scanned_at);
      if (e.direction === 'IN') {
        logs[e.checkpoint] = { inT: t, outT: null };
      } else if (logs[e.checkpoint] && !logs[e.checkpoint].outT) {
        logs[e.checkpoint].outT = t;
      }
    }

    const counts = {};
    for (const id of Object.keys(CHECKPOINTS)) counts[id] = 0;

    const vehicles = vehRes.rows.map((v) => {
      const raw = logsByVeh.get(v.icv_number) || {};
      const logs = {};
      for (const [cpId, l] of Object.entries(raw)) {
        const cpMeta = CHECKPOINTS[cpId];
        if (!cpMeta) continue;
        logs[cpId] = {
          status: l.outT ? cpMeta.outStatus : cpMeta.inStatus,
          time: l.inT.full,
          shortTime: l.inT.short,
          inTime: l.inT.full,
          inShortTime: l.inT.short,
          ...(l.outT ? { outTime: l.outT.full, outShortTime: l.outT.short } : {})
        };
      }
      if (v.current_checkpoint && counts[v.current_checkpoint] !== undefined) {
        counts[v.current_checkpoint] += 1;
      }
      return {
        id: v.icv_number,
        cg: v.cg,
        ct: v.ct,
        tp: v.tp,
        tc: v.commander,
        driver: v.driver,
        unit: v.unit,
        currentPos: v.current_checkpoint,
        lastScan: v.last_scan_label,
        logs
      };
    });

    return { version, serverTime: fmtTime(new Date()).full, counts, vehicles };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// HTTP app
// ---------------------------------------------------------------------------
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.use(express.json({ limit: '20kb' }));

// Health check (no auth) – used by Railway.
app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  } catch (err) {
    res.status(503).json({ ok: false });
  }
});

// Access-code gate for the rest of the API (only if ACCESS_CODE is configured).
const failedAuth = new Map(); // ip -> { count, resetAt }
app.use('/api', (req, res, next) => {
  if (!ACCESS_CODE) return next();

  const now = Date.now();
  const rec = failedAuth.get(req.ip);
  if (rec && rec.resetAt > now && rec.count >= 20) {
    return res.status(429).json({ ok: false, code: 'TOO_MANY_ATTEMPTS', error: 'Too many wrong access codes. Try again in a few minutes.' });
  }

  const supplied = req.get('x-access-code') || '';
  if (supplied && safeEqual(supplied, ACCESS_CODE)) return next();

  if (supplied) {
    const fresh = rec && rec.resetAt > now ? rec : { count: 0, resetAt: now + 10 * 60 * 1000 };
    fresh.count += 1;
    failedAuth.set(req.ip, fresh);
  }
  return res.status(401).json({ ok: false, code: 'UNAUTHORIZED', error: 'Access code required.' });
});

app.get('/api/state', async (req, res, next) => {
  try {
    const version = await currentVersion();
    const since = req.query.since !== undefined ? Number(req.query.since) : null;
    if (since !== null && since === version) {
      return res.json({ unchanged: true, version });
    }
    if (!stateCache || stateCache.version !== version) {
      const built = await buildState();
      stateCache = built;
    }
    res.set('Cache-Control', 'no-store');
    res.json(stateCache);
  } catch (err) { next(err); }
});

app.post('/api/scan', async (req, res, next) => {
  try {
    const { payload, checkpoint, direction } = req.body || {};
    const result = await processScan({ payload, checkpoint, direction });
    res.json(result);
  } catch (err) { next(err); }
});

app.get('/api/events', async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 2000);
    const icv = clean(req.query.icv, 64);
    const params = [limit];
    let where = '';
    if (icv) { params.push(icv); where = 'WHERE icv_number = $2'; }
    const r = await pool.query(
      `SELECT id, icv_number, checkpoint, direction, auto, note, scanned_at
         FROM scan_events ${where} ORDER BY id DESC LIMIT $1`, params);
    res.set('Cache-Control', 'no-store');
    res.json({
      events: r.rows.map((e) => ({
        id: Number(e.id),
        icv: e.icv_number,
        checkpoint: e.checkpoint,
        checkpointLabel: CHECKPOINTS[e.checkpoint] ? CHECKPOINTS[e.checkpoint].label : e.checkpoint,
        direction: e.direction,
        auto: e.auto,
        note: e.note,
        time: fmtTime(e.scanned_at).full
      }))
    });
  } catch (err) { next(err); }
});

// Wipe all test data. Only works when an ACCESS_CODE is configured.
app.post('/api/admin/reset', async (req, res, next) => {
  try {
    if (!ACCESS_CODE) {
      throw new HttpError(403, 'RESET_DISABLED', 'Reset is disabled because no ACCESS_CODE is configured.');
    }
    if (!req.body || req.body.confirm !== 'RESET') {
      throw new HttpError(400, 'NEED_CONFIRM', 'Send {"confirm":"RESET"} to wipe all data.');
    }
    await pool.query('TRUNCATE scan_events, vehicles'); // ids keep increasing on purpose
    stateCache = null;
    res.json({ ok: true, message: 'All vehicles and scan history deleted.' });
  } catch (err) { next(err); }
});

app.use('/api', (req, res) => {
  res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Unknown API route.' });
});

app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  }
}));

// Error handler
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err instanceof HttpError) {
    return res.status(err.status).json({ ok: false, code: err.code, error: err.message });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, code: 'BAD_JSON', error: 'Request body is not valid JSON.' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, code: 'TOO_LARGE', error: 'Request body too large.' });
  }
  console.error('Unhandled error:', err);
  return res.status(500).json({ ok: false, code: 'SERVER_ERROR', error: 'Server error. Please retry.' });
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
initDb()
  .then(() => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`AIC backend listening on :${PORT} (tz ${APP_TZ}, auth ${ACCESS_CODE ? 'ON' : 'OFF'})`);
    });
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });

process.on('SIGTERM', () => {
  pool.end().finally(() => process.exit(0));
});
