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

const CRM_URL       = process.env.CRM_URL || 'https://crm.azumed.mx/api/externo/cursos';
const FORMSPREE_URL = process.env.FORMSPREE_URL;   // opcional: aviso por correo
const ADMIN_TOKEN   = process.env.ADMIN_TOKEN;     // para ver/exportar solicitudes

async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS solicitudes (
      id SERIAL PRIMARY KEY,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT now(),
      nombre TEXT NOT NULL, empresa TEXT, email TEXT, telefono TEXT,
      servicio TEXT, participantes TEXT, mensaje TEXT,
      origen TEXT DEFAULT 'cursos.azumed.mx',
      estatus TEXT NOT NULL DEFAULT 'nuevo',
      crm_enviado BOOLEAN NOT NULL DEFAULT false,
      ip TEXT, user_agent TEXT
    )`);
  // Columnas añadidas con la integración al CRM
  for (const [c, t] of [
    ['modalidad', 'TEXT'], ['fecha', 'TEXT'], ['horario', 'TEXT'], ['direccion', 'TEXT'],
    ['colonia', 'TEXT'], ['alcaldia', 'TEXT'], ['cp', 'TEXT'], ['ref', 'TEXT'],
    ['utm', 'JSONB'], ['promociones', 'BOOLEAN'], ['acepto', 'BOOLEAN'],
    ['crm_folio', 'TEXT'], ['crm_intentos', 'INT NOT NULL DEFAULT 0'], ['crm_error', 'TEXT'],
  ]) await pool.query(`ALTER TABLE solicitudes ADD COLUMN IF NOT EXISTS ${c} ${t}`);
}

// Límite por IP: 5 envíos cada 10 min
const hits = new Map();
function limited(ip) {
  const now = Date.now(), win = 10 * 60 * 1000;
  const arr = (hits.get(ip) || []).filter(t => now - t < win);
  arr.push(now); hits.set(ip, arr);
  return arr.length > 5;
}

const clean = (v, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function normPhone(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('52')) d = d.slice(2);
  return d;
}

// Envía un registro de la BD al CRM. Devuelve {status, folio?, error?}
async function sendToCrm(row, clientIp) {
  const body = {
    nombre: row.nombre, telefono: row.telefono, acepto: true, curso: row.servicio,
    correo: row.email, empresa: row.empresa,
    participantes: row.participantes ? Number(row.participantes) : undefined,
    modalidad: row.modalidad, fecha: row.fecha, horario: row.horario,
    direccion: row.direccion, colonia: row.colonia, alcaldia: row.alcaldia, cp: row.cp,
    mensaje: row.mensaje, ref: row.ref,
    utm: row.utm && Object.keys(row.utm).length ? row.utm : undefined,
    promociones: !!row.promociones, website: '',
  };
  for (const k of Object.keys(body)) if (body[k] === '' || body[k] == null) delete body[k];
  const headers = { 'Content-Type': 'application/json' };
  if (clientIp) headers['X-Forwarded-For'] = clientIp;
  try {
    const r = await fetch(CRM_URL, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, folio: j.folio, error: j.error };
  } catch (e) {
    return { status: 0, error: e.message };
  }
}

async function recordCrmResult(id, res) {
  if (res.status === 201 && res.folio) {
    await pool.query(`UPDATE solicitudes SET crm_enviado=true, crm_folio=$2, crm_error=NULL, crm_intentos=crm_intentos+1 WHERE id=$1`, [id, res.folio]);
  } else if (res.status === 400) {
    await pool.query(`UPDATE solicitudes SET estatus='rechazado_crm', crm_error=$2, crm_intentos=crm_intentos+1 WHERE id=$1`, [id, res.error || 'rechazado']);
  } else {
    await pool.query(`UPDATE solicitudes SET crm_error=$2, crm_intentos=crm_intentos+1 WHERE id=$1`, [id, `HTTP ${res.status}: ${res.error || ''}`.slice(0, 300)]);
  }
}

app.post('/api/contact', async (req, res) => {
  try {
    const b = req.body || {};
    if (clean(b.website)) return res.status(201).json({ ok: true });   // honeypot
    if (limited(req.ip)) return res.status(429).json({ ok: false, error: 'Demasiados envíos' });

    const d = {
      nombre: clean(b.nombre, 200), empresa: clean(b.empresa, 200), correo: clean(b.correo || b.email, 200),
      telefono: normPhone(b.telefono), curso: clean(b.curso || b.servicio, 100),
      participantes: clean(String(b.participantes ?? ''), 10).replace(/\D/g, ''),
      modalidad: clean(b.modalidad, 30), fecha: clean(b.fecha, 10), horario: clean(b.horario, 50),
      direccion: clean(b.direccion, 300), colonia: clean(b.colonia, 100), alcaldia: clean(b.alcaldia, 100),
      cp: clean(b.cp, 5), mensaje: clean(b.mensaje, 3000), ref: clean(b.ref, 100),
      utm: (b.utm && typeof b.utm === 'object') ? b.utm : {},
      promociones: b.promociones === true, acepto: b.acepto === true,
    };
    const err =
      !d.nombre ? 'Escribe tu nombre.' :
      d.telefono.length !== 10 ? 'El teléfono debe tener 10 dígitos.' :
      !d.curso ? 'Selecciona el curso de interés.' :
      !d.acepto ? 'Debes aceptar el aviso de privacidad.' :
      (d.correo && !/^\S+@\S+\.\S+$/.test(d.correo)) ? 'El correo no es válido.' :
      (d.cp && !/^\d{5}$/.test(d.cp)) ? 'El código postal debe tener 5 dígitos.' :
      (d.fecha && !/^\d{4}-\d{2}-\d{2}$/.test(d.fecha)) ? 'La fecha no es válida.' : '';
    if (err) return res.status(400).json({ ok: false, error: err });

    const ins = await pool.query(
      `INSERT INTO solicitudes (nombre,empresa,email,telefono,servicio,participantes,mensaje,modalidad,fecha,horario,
         direccion,colonia,alcaldia,cp,ref,utm,promociones,acepto,ip,user_agent)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING *`,
      [d.nombre, d.empresa, d.correo, d.telefono, d.curso, d.participantes, d.mensaje, d.modalidad, d.fecha, d.horario,
       d.direccion, d.colonia, d.alcaldia, d.cp, d.ref, JSON.stringify(d.utm), d.promociones, d.acepto,
       req.ip, clean(req.get('user-agent'), 300)]);
    const row = ins.rows[0];

    const crm = await sendToCrm(row, req.ip);
    await recordCrmResult(row.id, crm);

    if (FORMSPREE_URL) {
      fetch(FORMSPREE_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ _subject: 'Nueva solicitud de curso — Azumed', folio: crm.folio || '', ...d }) })
        .catch(e => console.error('formspree:', e.message));
    }

    if (crm.status === 400) return res.status(400).json({ ok: false, error: crm.error || 'No pudimos registrar tu solicitud.' });
    // Éxito, o el CRM no respondió: la solicitud ya quedó guardada y se reintentará
    return res.status(201).json({ ok: true, folio: crm.folio || null });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.status(500).json({ ok: false, error: 'Error del servidor' });
  }
});

// Reintento de solicitudes que no llegaron al CRM (máx. 5 por corrida, 10 intentos por registro)
async function retryPending() {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM solicitudes WHERE crm_enviado=false AND estatus='nuevo' AND crm_intentos<10
       AND creado_en > now() - interval '7 days' ORDER BY id LIMIT 5`);
    for (const row of rows) {
      const r = await sendToCrm(row, row.ip);
      await recordCrmResult(row.id, r);
      if (r.status === 429) break;
    }
  } catch (e) { console.error('retry:', e.message); }
}

// Consulta / exportación: /admin/solicitudes?token=...&format=csv
app.get('/admin/solicitudes', async (req, res) => {
  if (!ADMIN_TOKEN || req.query.token !== ADMIN_TOKEN) return res.status(401).send('No autorizado');
  const { rows } = await pool.query('SELECT * FROM solicitudes ORDER BY id DESC LIMIT 1000');
  if (req.query.format === 'csv') {
    const cols = Object.keys(rows[0] || { id: 1 });
    const esc = v => `"${String(v && typeof v === 'object' ? JSON.stringify(v) : v ?? '').replace(/"/g, '""')}"`;
    res.type('text/csv').send([cols.join(','), ...rows.map(r => cols.map(c => esc(r[c])).join(','))].join('\n'));
  } else res.json(rows);
});

app.get('/health', (_req, res) => res.send('ok'));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
init().then(() => {
  app.listen(PORT, () => console.log('Escuchando en', PORT));
  setInterval(retryPending, 5 * 60 * 1000);
}).catch(e => { console.error('DB init falló:', e); process.exit(1); });
