const express = require('express');
const path = require('path');
const { Pool } = require('pg');

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '50kb' }));
app.use(express.urlencoded({ extended: false, limit: '50kb' }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
});

const CRM_WEBHOOK_URL = process.env.CRM_WEBHOOK_URL;       // opcional: se envía cada lead al CRM
const FORMSPREE_URL   = process.env.FORMSPREE_URL;         // opcional: aviso por correo
const ADMIN_TOKEN     = process.env.ADMIN_TOKEN;           // para ver/exportar solicitudes

async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS solicitudes (
      id             SERIAL PRIMARY KEY,
      creado_en      TIMESTAMPTZ NOT NULL DEFAULT now(),
      nombre         TEXT NOT NULL,
      empresa        TEXT,
      email          TEXT NOT NULL,
      telefono       TEXT,
      servicio       TEXT,
      participantes  TEXT,
      mensaje        TEXT,
      origen         TEXT DEFAULT 'cursos.azumed.mx',
      estatus        TEXT NOT NULL DEFAULT 'nuevo',
      crm_enviado    BOOLEAN NOT NULL DEFAULT false,
      ip             TEXT,
      user_agent     TEXT
    )`);
}

// Rate limit simple en memoria: 5 envíos por IP cada 10 min
const hits = new Map();
function limited(ip) {
  const now = Date.now(), win = 10 * 60 * 1000;
  const arr = (hits.get(ip) || []).filter(t => now - t < win);
  arr.push(now); hits.set(ip, arr);
  return arr.length > 5;
}

const clean = (v, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

app.post('/api/contact', async (req, res) => {
  try {
    const b = req.body || {};
    if (clean(b.website)) return res.json({ ok: true });            // honeypot: bots
    if (limited(req.ip)) return res.status(429).json({ ok: false, error: 'Demasiados envíos' });

    const d = {
      nombre: clean(b.nombre, 200), empresa: clean(b.empresa, 200),
      email: clean(b.email, 200), telefono: clean(b.telefono, 50),
      servicio: clean(b.servicio, 200), participantes: clean(b.participantes, 100),
      mensaje: clean(b.mensaje, 3000),
    };
    if (!d.nombre || !/^\S+@\S+\.\S+$/.test(d.email))
      return res.status(400).json({ ok: false, error: 'Nombre y correo válidos son requeridos' });

    const { rows } = await pool.query(
      `INSERT INTO solicitudes (nombre,empresa,email,telefono,servicio,participantes,mensaje,ip,user_agent)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, creado_en`,
      [d.nombre, d.empresa, d.email, d.telefono, d.servicio, d.participantes, d.mensaje,
       req.ip, clean(req.get('user-agent'), 300)]);
    const lead = { id: rows[0].id, creado_en: rows[0].creado_en, ...d, origen: 'cursos.azumed.mx' };
    res.json({ ok: true, id: lead.id });

    // Después de responder: aviso por correo y CRM (no bloquean al usuario)
    if (FORMSPREE_URL) {
      fetch(FORMSPREE_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ _subject: 'Nueva solicitud de curso — Azumed', ...d }) })
        .catch(e => console.error('formspree:', e.message));
    }
    if (CRM_WEBHOOK_URL) {
      fetch(CRM_WEBHOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(lead) })
        .then(r => r.ok && pool.query('UPDATE solicitudes SET crm_enviado=true WHERE id=$1', [lead.id]))
        .catch(e => console.error('crm:', e.message));
    }
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.status(500).json({ ok: false, error: 'Error del servidor' });
  }
});

// Consulta / exportación: /admin/solicitudes?token=...&format=csv
app.get('/admin/solicitudes', async (req, res) => {
  if (!ADMIN_TOKEN || req.query.token !== ADMIN_TOKEN) return res.status(401).send('No autorizado');
  const { rows } = await pool.query('SELECT * FROM solicitudes ORDER BY id DESC LIMIT 1000');
  if (req.query.format === 'csv') {
    const cols = Object.keys(rows[0] || { id: 1 });
    const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    res.type('text/csv').send([cols.join(','), ...rows.map(r => cols.map(c => esc(r[c])).join(','))].join('\n'));
  } else res.json(rows);
});

app.get('/health', (_req, res) => res.send('ok'));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
init().then(() => app.listen(PORT, () => console.log('Escuchando en', PORT)))
      .catch(e => { console.error('DB init falló:', e); process.exit(1); });
