/**
 * «¿Ya lo descargué?»: lo que bajó Lince, con varias claves para reconocerlo.
 *
 * Vive aparte de la cola a propósito: la lista de descargas se limpia (borra
 * jobs) y el historial tiene que seguir sabiendo qué se bajó. Un mismo video se
 * reconoce por cualquiera de estas claves:
 *
 *   id:<extractor>:<id>  el id de yt-dlp: sirve aunque se llegue por otra URL o desde una lista
 *   u:<url>              la URL pedida o la página del video, sin parámetros de rastreo
 *   m:<host/ruta>        la URL de un medio sin query: el token firmado de un CDN cambia, la ruta no
 *   p:<url>              la página de donde salió (aviso «ya bajaste de esta página»)
 */
import { existsSync } from 'fs'
import db from './db.js'

db.exec(`
  CREATE TABLE IF NOT EXISTS lince_historial (
    id      INTEGER PRIMARY KEY,
    job_id  INTEGER UNIQUE,
    titulo  TEXT,
    archivo TEXT,
    pagina  TEXT,
    fecha   TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS lince_historial_claves (
    clave        TEXT NOT NULL,
    historial_id INTEGER NOT NULL REFERENCES lince_historial(id) ON DELETE CASCADE,
    PRIMARY KEY (clave, historial_id)
  );
  CREATE INDEX IF NOT EXISTS idx_lince_hist_clave ON lince_historial_claves(clave);
`)

const RASTREO = /^(utm_\w+|fbclid|gclid|si|feature|pp|t|start|index|list|ref|ref_src|source)$/i
const MEDIO = /\.(mp4|webm|mkv|mov|m4v|m4a|mp3|flv|ts|m3u8|mpd|ogv|aac|opus)$/i

function url(u) {
  try { return new URL(u) } catch { return null }
}

/** Página o URL pedida: host sin www, ruta y query sin rastreo ni orden. */
export function claveUrl(u) {
  const x = url(u)
  if (!x) return null
  const params = [...x.searchParams].filter(([k]) => !RASTREO.test(k)).sort(([a], [b]) => a.localeCompare(b))
  const q = new URLSearchParams(params).toString()
  return `u:${x.hostname.replace(/^www\./, '').toLowerCase()}${x.pathname.replace(/\/$/, '')}${q ? '?' + q : ''}`
}

/** Medio (archivo, HLS, DASH): sin query, porque ahí suele ir el token firmado. */
export function claveMedio(u) {
  const x = url(u)
  if (!x || !MEDIO.test(x.pathname)) return null
  return `m:${x.hostname.replace(/^www\./, '').toLowerCase()}${x.pathname}`
}

export function clavePagina(u) {
  const c = claveUrl(u)
  return c && 'p:' + c.slice(2)
}

// El extractor genérico inventa el id con el nombre del archivo («video», «index»):
// dos sitios distintos chocarían. Para él valen las claves de URL.
export const claveId = (extractor, id) =>
  (extractor && id != null && !/^generic$/i.test(extractor) ? `id:${String(extractor).toLowerCase()}:${id}` : null)

function info(fila) {
  if (!fila) return null
  return {
    id: fila.id,
    fecha: fila.fecha,
    titulo: fila.titulo,
    archivo: fila.archivo,
    existe: Boolean(fila.archivo && existsSync(fila.archivo)),
  }
}

const _buscar = db.prepare(`
  SELECT h.* FROM lince_historial_claves c JOIN lince_historial h ON h.id = c.historial_id
  WHERE c.clave = ? ORDER BY h.fecha DESC LIMIT 1
`)

/** La descarga más reciente que coincida con alguna de las claves (o null). */
export function buscar(claves) {
  let mejor = null
  for (const c of new Set(claves.filter(Boolean))) {
    const f = _buscar.get(c)
    if (f && (!mejor || f.fecha > mejor.fecha)) mejor = f
  }
  return info(mejor)
}

const _apuntar = db.transaction(({ jobId, titulo, archivo, pagina, fecha, claves }) => {
  // La cola reutiliza ids tras «Limpiar terminadas»: una entrada vieja con este
  // job_id y otro archivo es otra descarga, y sin soltarla la nueva no se apuntaría.
  db.prepare('UPDATE lince_historial SET job_id = NULL WHERE job_id = ? AND archivo IS NOT ?').run(jobId, archivo)
  const r = db.prepare(`INSERT INTO lince_historial (job_id, titulo, archivo, pagina, fecha) VALUES (?, ?, ?, ?, ?)
                        ON CONFLICT(job_id) DO NOTHING`).run(jobId, titulo, archivo, pagina, fecha)
  if (!r.changes) return
  const id = Number(r.lastInsertRowid)
  const meter = db.prepare('INSERT OR IGNORE INTO lince_historial_claves (clave, historial_id) VALUES (?, ?)')
  for (const c of new Set(claves.filter(Boolean))) meter.run(c, id)
})

/**
 * Apunta una descarga terminada. `meta` es lo que yt-dlp dejó en el .info.json
 * (extractor_key, id, webpage_url, title), si lo hay.
 */
export function apuntar({ jobId, url: pedida, pagina, titulo, archivo, meta = null, fecha = new Date().toISOString() }) {
  _apuntar({
    jobId,
    titulo: meta?.title ?? titulo ?? null,
    archivo,
    pagina: pagina ?? null,
    fecha,
    claves: [
      claveUrl(pedida), claveMedio(pedida),
      meta && claveUrl(meta.webpage_url), meta && claveMedio(meta.url),
      meta && claveId(meta.extractor_key ?? meta.extractor, meta.id),
      pagina && clavePagina(pagina),
    ],
  })
}

export function porId(id) {
  return info(db.prepare('SELECT * FROM lince_historial WHERE id = ?').get(id))
}

export function olvidar(id) {
  return db.prepare('DELETE FROM lince_historial WHERE id = ?').run(id).changes
}

/** Para `/historial/consultar`: los medios detectados y la página de la pestaña. */
export function consultar({ urls = [], pagina = null }) {
  const out = {}
  for (const u of urls.slice(0, 100)) {
    if (typeof u !== 'string') continue
    const i = buscar([claveMedio(u), claveUrl(u)])
    if (i) out[u] = i
  }
  return { pagina: pagina ? buscar([clavePagina(pagina)]) : null, urls: out }
}

/** Marca el resultado de /analizar con lo ya descargado. */
export function anotar(resp, pedida) {
  if (resp.tipo === 'video') {
    const v = resp.video
    v.descargado = buscar([v.clave, claveUrl(pedida), claveUrl(v.url), claveMedio(pedida)])
  } else if (resp.tipo === 'lista') {
    for (const e of resp.entradas) e.descargado = buscar([e.clave, claveUrl(e.url), claveMedio(e.url)])
  }
  return resp
}

// Lo que se bajó antes de existir el historial sale de los jobs terminados.
// Idempotente: job_id es único.
try {
  const viejos = db.prepare(`SELECT id, payload, result, finished_at FROM jobs
                             WHERE type = 'lince_download' AND status = 'done'`).all()
  for (const j of viejos) {
    const p = JSON.parse(j.payload ?? '{}')
    const r = JSON.parse(j.result ?? '{}')
    if (p.url && r.archivo) apuntar({ jobId: j.id, url: p.url, pagina: p.pagina, titulo: p.titulo, archivo: r.archivo, fecha: j.finished_at ?? undefined })
  }
} catch (e) {
  console.error('[lince] no se pudo cargar el historial desde la cola:', e.message)
}
