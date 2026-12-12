/**
 * Las descargas son jobs `lince_download` de la cola (jobs.js): así sobreviven a
 * un reinicio (vuelven a pendientes y yt-dlp reanuda los .part). Aquí está lo
 * propio: encolar, cancelar y traducir un job al formato del contrato.
 */
import db from './db.js'
import { enqueueJob } from './jobs.js'

export const TIPO = 'lince_download'
export const CANCELADA = 'Cancelada'

// Cancelar un job en curso: la petición llega al hilo principal y yt-dlp corre
// en el worker. El worker mira esta tabla mientras baja.
db.exec('CREATE TABLE IF NOT EXISTS lince_cancelar (job_id INTEGER PRIMARY KEY)')

// Las cookies del navegador NO van en `jobs.payload`: viven aparte solo mientras
// el job está vivo y se borran al terminar.
db.exec('CREATE TABLE IF NOT EXISTS lince_cookies (job_id INTEGER PRIMARY KEY, cookies TEXT NOT NULL)')

// Arreglo de lo que ya se hubiera encolado con las cookies dentro del payload,
// y limpieza de las de jobs que ya terminaron (crash, cancelada en pendiente…).
db.transaction(() => {
  const viejas = db.prepare(`SELECT id, status, json_extract(payload, '$.cookies') AS c FROM jobs
                             WHERE type = ? AND json_extract(payload, '$.cookies') IS NOT NULL`).all(TIPO)
  const meter = db.prepare('INSERT OR IGNORE INTO lince_cookies (job_id, cookies) VALUES (?, ?)')
  for (const j of viejas) if ((j.status === 'pending' || j.status === 'running') && j.c) meter.run(j.id, j.c)
  db.prepare(`UPDATE jobs SET payload = json_remove(payload, '$.cookies')
              WHERE type = ? AND json_extract(payload, '$.cookies') IS NOT NULL`).run(TIPO)
  db.prepare(`DELETE FROM lince_cookies WHERE job_id NOT IN
              (SELECT id FROM jobs WHERE type = ? AND status IN ('pending', 'running'))`).run(TIPO)
})()

// Job y cookies en la misma transacción: el worker no puede tomar el job sin ellas.
const _encolar = db.transaction((payload) => {
  const { cookies, ...resto } = payload
  const id = enqueueJob(TIPO, { ...resto, name: resto.titulo || resto.url })
  if (Array.isArray(cookies) && cookies.length) {
    db.prepare('INSERT OR REPLACE INTO lince_cookies (job_id, cookies) VALUES (?, ?)').run(id, JSON.stringify(cookies))
  }
  return id
})

export function encolar(payload) {
  return _encolar(payload)
}

/** Las cookies que mandó la extensión para este job (o null). */
export function cookiesDe(id) {
  return parse(db.prepare('SELECT cookies FROM lince_cookies WHERE job_id = ?').get(id)?.cookies)
}

/** true si se pudo cancelar (o pedir que se cancele). */
export function pedirCancelacion(id) {
  const ahora = new Date().toISOString()
  const pendiente = db.prepare(
    "UPDATE jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ? AND type = ? AND status = 'pending'"
  ).run(CANCELADA, ahora, id, TIPO).changes
  if (pendiente) { borrarCookies(id); return true }
  const enCurso = db.prepare("SELECT 1 FROM jobs WHERE id = ? AND type = ? AND status = 'running'").get(id, TIPO)
  if (!enCurso) return false
  db.prepare('INSERT OR IGNORE INTO lince_cancelar (job_id) VALUES (?)').run(id)
  return true
}

/**
 * Vuelve a poner en cola una descarga con error o cancelada, con los mismos datos.
 * Las cookies ya no están (se borran al terminar): para la mayoría de sitios no
 * hacen falta; si sí, se vuelve a pedir desde la extensión.
 */
export function reintentar(id) {
  return db.prepare(`UPDATE jobs SET status = 'pending', error = NULL, progress = NULL, result = NULL,
                     started_at = NULL, finished_at = NULL
                     WHERE id = ? AND type = ? AND status = 'failed'`).run(id, TIPO).changes
}

export function cancelacionPedida(id) {
  return Boolean(db.prepare('SELECT 1 FROM lince_cancelar WHERE job_id = ?').get(id))
}

export function olvidarCancelacion(id) {
  db.prepare('DELETE FROM lince_cancelar WHERE job_id = ?').run(id)
}

/** Las cookies solo hacen falta mientras baja: no se quedan en la base. */
export function borrarCookies(id) {
  db.prepare('DELETE FROM lince_cookies WHERE job_id = ?').run(id)
}

const parse = s => { try { return s ? JSON.parse(s) : null } catch { return null } }

function aDescarga(j) {
  const payload = parse(j.payload) ?? {}
  const progreso = parse(j.progress)
  const result = parse(j.result)
  let estado
  if (j.status === 'pending') estado = 'pendiente'
  else if (j.status === 'running') estado = progreso?.fase === 'procesando' ? 'procesando' : 'bajando'
  else if (j.status === 'done') estado = 'lista'
  else estado = j.error === CANCELADA ? 'cancelada' : 'error'
  return {
    id: j.id,
    estado,
    titulo: payload.titulo || payload.url,
    url: payload.url,
    opcion: payload.opcion ?? null,
    progreso: j.status === 'running' && progreso ? {
      bajado: progreso.bajado ?? null,
      total: progreso.total ?? null,
      porcentaje: progreso.porcentaje ?? null,
      velocidad: progreso.velocidad ?? null,
      eta: progreso.eta ?? null,
    } : null,
    archivo: result?.archivo ?? null,
    error: estado === 'error' ? j.error : null,
    creada: j.created_at,
    terminada: j.finished_at,
  }
}

/**
 * Quita de la lista las descargas terminadas (lista, error o cancelada): borra el
 * job, no el archivo. Sin `id`, todas las terminadas. Devuelve cuántas quitó.
 */
export function quitar(id = null) {
  const porId = id == null ? '' : ' AND id = ?'
  const args = id == null ? [TIPO] : [TIPO, id]
  return db.prepare(`DELETE FROM jobs WHERE type = ? AND status IN ('done', 'failed')${porId}`).run(...args).changes
}

/**
 * Todas las que siguen vivas (en espera o bajando) más las últimas `limit`
 * terminadas. Antes era «las 30 más recientes»: con una cola larga, las que ya
 * estaban bajando —las más viejas— quedaban fuera del popup.
 */
export function listar(limit = 30) {
  const vivas = db.prepare(
    "SELECT * FROM jobs WHERE type = ? AND status IN ('pending', 'running') ORDER BY id DESC"
  ).all(TIPO)
  const terminadas = db.prepare(
    "SELECT * FROM jobs WHERE type = ? AND status IN ('done', 'failed') ORDER BY id DESC LIMIT ?"
  ).all(TIPO, Math.min(200, Math.max(1, limit)))
  // Primero lo que baja, luego lo que espera en el orden en que se va a tomar
  // (id ascendente) y al final lo terminado, lo más reciente arriba. Ordenadas
  // solo por id, 17 en espera tapaban a las 2 que bajaban.
  const rango = j => (j.status === 'running' ? 0 : j.status === 'pending' ? 1 : 2)
  return [...vivas, ...terminadas]
    .sort((a, b) => rango(a) - rango(b) || (rango(a) === 1 ? a.id - b.id : b.id - a.id))
    .map(aDescarga)
}

export function obtener(id) {
  const j = db.prepare('SELECT * FROM jobs WHERE id = ? AND type = ?').get(id, TIPO)
  return j ? aDescarga(j) : null
}
