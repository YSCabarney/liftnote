// LiftNote sync server — stores each person's profile (workouts, notes, weights) by a private sync key,
// and serves a passcode-protected coach page.
const express = require('express');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const COACH_PASSCODE = process.env.COACH_PASSCODE || '';
const ALLOWED = (process.env.ALLOWED_ORIGIN || 'https://yscabarney.github.io').split(',').map(s => s.trim());
const APP_URL = process.env.APP_URL || 'https://yscabarney.github.io/liftnote/';
const KEY_RE = /^[a-z0-9]{24,48}$/;

/* ---------- storage: Postgres if DATABASE_URL is set, otherwise memory (testing only) ---------- */
let db;
if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: /localhost|127\.0\.0\.1|\.railway\.internal/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false }
  });
  db = {
    init: () => pool.query(`CREATE TABLE IF NOT EXISTS profiles(
      key TEXT PRIMARY KEY, name TEXT, data JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`),
    put: async (key, data) => (await pool.query(
      `INSERT INTO profiles(key,name,data) VALUES($1,$2,$3)
       ON CONFLICT(key) DO UPDATE SET name=EXCLUDED.name, data=EXCLUDED.data, updated_at=now()
       RETURNING updated_at`, [key, String(data.name || '').slice(0, 80), data])).rows[0].updated_at,
    get: async key => (await pool.query('SELECT data, updated_at FROM profiles WHERE key=$1', [key])).rows[0] || null,
    all: async () => (await pool.query('SELECT key, name, data, created_at, updated_at FROM profiles ORDER BY updated_at DESC')).rows,
    del: async key => (await pool.query('DELETE FROM profiles WHERE key=$1', [key])).rowCount
  };
} else {
  console.warn('WARNING: no DATABASE_URL — storing in memory. Data is lost on restart. Add a Postgres database on Railway.');
  const m = new Map();
  db = {
    init: async () => {},
    put: async (key, data) => { const now = new Date(); const old = m.get(key); m.set(key, { key, name: data.name, data, created_at: old ? old.created_at : now, updated_at: now }); return now; },
    get: async key => m.get(key) || null,
    all: async () => [...m.values()].sort((a, b) => b.updated_at - a.updated_at),
    del: async key => (m.delete(key) ? 1 : 0)
  };
}

/* ---------- app ---------- */
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '3mb' }));

// CORS: only the LiftNote site may call the phone API
app.use('/api/p', (req, res, next) => {
  const o = req.headers.origin;
  if (o && (ALLOWED.includes(o) || /^http:\/\/localhost(:\d+)?$/.test(o))) {
    res.set('Access-Control-Allow-Origin', o);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'GET,PUT,OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type');
    res.set('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// tiny rate limit: 60 requests / minute / IP
const hits = new Map();
app.use('/api', (req, res, next) => {
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
  const now = Date.now(), h = hits.get(ip) || { n: 0, t: now };
  if (now - h.t > 60000) { h.n = 0; h.t = now; }
  h.n++; hits.set(ip, h);
  if (h.n > 60) return res.status(429).json({ error: 'slow down' });
  next();
});
setInterval(() => { const cut = Date.now() - 120000; for (const [k, v] of hits) if (v.t < cut) hits.delete(k); }, 60000).unref();

const okKey = (req, res) => { if (!KEY_RE.test(req.params.key)) { res.status(400).json({ error: 'bad key' }); return false; } return true; };

app.get('/health', (req, res) => res.json({ ok: true }));

// phone: save the whole profile
app.put('/api/p/:key', async (req, res) => {
  if (!okKey(req, res)) return;
  const data = req.body && req.body.data;
  if (!data || typeof data !== 'object' || !data.name) return res.status(400).json({ error: 'missing data' });
  try { res.json({ ok: true, updated_at: await db.put(req.params.key, data) }); }
  catch (e) { console.error(e); res.status(500).json({ error: 'save failed' }); }
});

// phone: load a profile (new phone / restore link)
app.get('/api/p/:key', async (req, res) => {
  if (!okKey(req, res)) return;
  try { const r = await db.get(req.params.key); r ? res.json({ data: r.data, updated_at: r.updated_at }) : res.status(404).json({ error: 'not found' }); }
  catch (e) { console.error(e); res.status(500).json({ error: 'load failed' }); }
});

// coach: passcode in a header
const coachAuth = (req, res, next) => {
  if (!COACH_PASSCODE) return res.status(503).json({ error: 'Set COACH_PASSCODE on the server first.' });
  const p = String(req.headers['x-coach-pass'] || '');
  const a = Buffer.from(p), b = Buffer.from(COACH_PASSCODE);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'wrong passcode' });
  next();
};
app.get('/api/coach', coachAuth, async (req, res) => {
  try { res.json({ appUrl: APP_URL, profiles: await db.all() }); } catch (e) { console.error(e); res.status(500).json({ error: 'load failed' }); }
});
app.delete('/api/coach/:key', coachAuth, async (req, res) => {
  if (!okKey(req, res)) return;
  try { res.json({ ok: (await db.del(req.params.key)) > 0 }); } catch (e) { console.error(e); res.status(500).json({ error: 'delete failed' }); }
});

// coach page
app.get(['/', '/coach'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'coach.html')));
app.use('/static', express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

db.init()
  .then(() => app.listen(PORT, () => console.log(`LiftNote sync on :${PORT}`)))
  .catch(e => { console.error('DB init failed', e); process.exit(1); });
