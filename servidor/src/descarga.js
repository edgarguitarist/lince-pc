/**
 * El job `lince_download`: corre yt-dlp en el worker, informa el progreso y deja
 * el archivo en la carpeta de Lince.
 *
 * Cada descarga baja a su propia carpeta temporal (`.lince-tmp/<id>`) y al
 * terminar se mueve el resultado. Así se sabe cuál es el archivo final sin
 * leer la salida de yt-dlp, el progreso se puede medir por tamaño en disco
 * cuando el descargador no lo informa, y si el servidor se reinicia a mitad el
 * job vuelve a pendientes y yt-dlp/aria2c reanudan desde lo que ya estaba.
 */
import { spawn } from 'child_process'
import { mkdir, readdir, rename, rm, stat, writeFile, copyFile, unlink } from 'fs/promises'
import path from 'path'
import { BIN, CARPETA } from './config.js'
import {
  analizar, argsComunes, argsDescarga, cookiesNetscape, errorLegible,
  limpiarCabeceras, matarArbol, pareceBloqueo, pideImpersonar, recordarImpersonar, usaPlanB, validarUrl,
} from './ytdlp.js'
import { apuntar } from './historial.js'
import { bajarPorRangos, disponible as rangosDisponible } from './porRangos.js'
import { readFile } from 'fs/promises'
import { CANCELADA, borrarCookies, cancelacionPedida, cookiesDe, olvidarCancelacion } from './cola.js'

const SOBRANTES = /\.(part|ytdl|aria2|tmp|temp)$|^cookies\.txt$|\.part-Frag\d+|\.info\.json$|\.rangos\.json$|^parte\d+\./i
const POSTPROCESO = /^\[(Merger|ExtractAudio|EmbedSubtitle|FixupM3u8|FixupM4a|FixupTimestamp|Metadata|EmbedThumbnail|VideoConvertor|VideoRemuxer|ThumbnailsConvertor|SubtitlesConvertor|MoveFiles)\]/

const PLANTILLA = 'download:LINCE|%(info.format_id)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s'

const TRABADA_MS = 120_000

const num = s => { const n = Number(s); return Number.isFinite(n) && n >= 0 ? n : null }

// Resumen de aria2c (`--summary-interval=1`): `[#8091c2 15MiB/29MiB(51%) CN:16 DL:2.3MiB ETA:6s]`.
// Con aria2c yt-dlp no informa progreso propio, y el tamaño del .part no sirve:
// con 16 trozos a la vez el archivo crece hasta el final desde el primer segundo.
const ARIA2 = /^\[#\w+ ([\d.]+)(B|KiB|MiB|GiB)\/([\d.]+)(B|KiB|MiB|GiB)(?:\(\d+%\))? CN:\d+ DL:([\d.]+)(B|KiB|MiB|GiB)(?: ETA:(\w+))?\]/
const UNIDAD = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 }
function segundos(eta) {
  if (!eta) return null
  let t = 0
  for (const [, n, u] of eta.matchAll(/(\d+)([hms])/g)) t += Number(n) * { h: 3600, m: 60, s: 1 }[u]
  return t
}

async function tamCarpeta(dir) {
  let total = 0
  for (const f of await readdir(dir).catch(() => [])) {
    if (f === 'cookies.txt') continue
    total += (await stat(path.join(dir, f)).catch(() => null))?.size ?? 0
  }
  return total
}

async function nombreLibre(destino) {
  const { dir, name, ext } = path.parse(destino)
  for (let i = 1; ; i++) {
    const candidato = i === 1 ? destino : path.join(dir, `${name} (${i})${ext}`)
    if (!(await stat(candidato).catch(() => null))) return candidato
  }
}

// Un archivo recién escrito lo retiene unos segundos el antivirus o el indexador
// de Windows: renombrarlo en ese momento da EPERM/EBUSY ("Acceso denegado").
const BLOQUEO_WIN = /WinError (5|32)\b|Acceso denegado|Access is denied|being used by another process|utilizado por otro proceso/i
const esperar = ms => new Promise(r => setTimeout(r, ms))

async function renombrar(origen, destino) {
  for (let n = 1; ; n++) {
    try { return await rename(origen, destino) }
    catch (e) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || n >= 10) throw e
      await esperar(3000)
    }
  }
}

async function mover(origen, destino) {
  try { await renombrar(origen, destino) }
  catch (e) {
    if (e.code !== 'EXDEV') throw e
    await copyFile(origen, destino)
    await unlink(origen)
  }
}

/**
 * yt-dlp unió bien las partes en `X.temp.ext` pero Windows no lo dejó renombrar
 * a `X.ext` (pasó con #2040: 816 MB tirados). Se termina ese paso aquí, con
 * reintentos, en vez de dar la descarga por fallida.
 */
async function rescatarTemp(tmp) {
  let ok = false
  for (const f of await readdir(tmp).catch(() => [])) {
    const m = f.match(/^(.*)\.temp(\.[^.]+)$/i)
    if (!m) continue
    const s = await stat(path.join(tmp, f)).catch(() => null)
    if (!s?.size) continue
    await renombrar(path.join(tmp, f), path.join(tmp, m[1] + m[2]))
    ok = true
  }
  return ok
}

/** Lo que importa del .info.json que deja yt-dlp (el de mayor tamaño, si hay varios). */
async function leerMeta(tmp) {
  const jsons = (await readdir(tmp).catch(() => [])).filter(f => f.endsWith('.info.json'))
  for (const f of jsons) {
    try {
      const j = JSON.parse(await readFile(path.join(tmp, f), 'utf8'))
      if (j._type === 'playlist') continue
      return { extractor_key: j.extractor_key, extractor: j.extractor, id: j.id, webpage_url: j.webpage_url, url: j.url, title: j.title }
    } catch { /* json roto: se sigue sin meta */ }
  }
  return null
}

const paginaValida = p => (typeof p === 'string' && /^https?:\/\//.test(p) && p.length < 4000 ? p : null)

/** Mueve lo bajado a CARPETA. Devuelve la ruta del archivo principal. */
async function recoger(tmp) {
  const archivos = []
  for (const f of await readdir(tmp)) {
    if (SOBRANTES.test(f)) continue
    const s = await stat(path.join(tmp, f))
    if (s.isFile() && s.size > 0) archivos.push({ f, size: s.size })
  }
  if (!archivos.length) throw new Error('yt-dlp terminó pero no dejó ningún archivo.')
  archivos.sort((a, b) => b.size - a.size)

  let principal = null
  for (const { f } of archivos) {
    const destino = await nombreLibre(path.join(CARPETA, f))
    await mover(path.join(tmp, f), destino)
    principal ??= destino
  }
  return principal
}

function correr(args, { onLinea, onCancelar }) {
  return new Promise((resolve, reject) => {
    const p = spawn(args[0], args.slice(1), { windowsHide: true })
    let err = ''
    let resto = ''
    const leer = (d) => {
      const texto = resto + d
      const lineas = texto.split(/\r?\n|\r/)
      resto = lineas.pop()
      for (const l of lineas) if (l) onLinea(l)
    }
    p.stdout.on('data', leer)
    p.stderr.on('data', d => { err = (err + d).slice(-20000) })
    let cancelada = false
    const vigia = setInterval(async () => {
      if (!cancelada && onCancelar()) {
        cancelada = true
        await matarArbol(p.pid)
      }
    }, 700)
    p.on('error', e => { clearInterval(vigia); reject(e) })
    p.on('close', code => {
      clearInterval(vigia)
      if (resto) onLinea(resto)
      resolve({ code, err, cancelada })
    })
  })
}

/**
 * Handler del worker. `payload` es lo que mandó la extensión (ver CONTRATO.md);
 * `ponerProgreso` escribe el progreso del job.
 */
export async function bajarLince(payload, job, opciones) {
  // Pase lo que pase (también si falla antes de empezar), las cookies y la
  // marca de cancelación no se quedan en la base.
  // El plan B del análisis (ytdlp.js): la página trae el MP4 a la vista aunque
  // su extractor falle. Se busca en el momento, porque esas URLs caducan.
  const porPlanB = async () => {
    const m = (await analizar({ url: payload.url, cookies: cookiesDe(job.id) ?? payload.cookies, cabeceras: payload.cabeceras })).entradas
    if (m?.length !== 1 || !m[0].directo) return null
    return {
      ...payload, url: m[0].url, directo: true, cabeceras: m[0].cabeceras,
      titulo: payload.titulo ?? m[0].titulo, pagina: payload.pagina ?? payload.url,
    }
  }
  const unIntento = async () => {
    // En un sitio donde ya hizo falta se va directo: intentar antes con yt-dlp son
    // varias peticiones a la página por video, y bajando una lista el sitio bloquea (403).
    const directo = !payload.directo && usaPlanB(payload.url) ? await porPlanB() : null
    try {
      return await bajar(directo ?? payload, job, opciones)
    } catch (e) {
      if (directo || payload.directo || !/flashvars|no está soportado/i.test(e.message) || cancelacionPedida(job.id)) throw e
      const medio = await porPlanB().catch(() => null)
      if (!medio) throw e
      return await bajar(medio, job, opciones)
    }
  }
  try {
    // Esos sitios bloquean por ráfagas (403/503 durante un par de minutos, medido
    // bajando una lista de 32): se espera cada vez más y se reintenta, hasta ~15 min.
    for (let n = 1; ; n++) {
      try {
        return await unIntento()
      } catch (e) {
        if (n > 6 || !/negó el acceso/.test(e.message) || !usaPlanB(payload.url) || cancelacionPedida(job.id)) throw e
        console.warn(`[lince] #${job.id}: ${e.message} Espero ${Math.min(n, 3)} min y reintento (${n}/6)`)
        for (const fin = Date.now() + Math.min(n, 3) * 60_000; Date.now() < fin;) {
          if (cancelacionPedida(job.id)) throw new Error(CANCELADA)
          await new Promise(r => setTimeout(r, 1000))
        }
      }
    }
  } finally {
    olvidarCancelacion(job.id)
    borrarCookies(job.id)
  }
}

async function bajar(payload, job, { ponerProgreso }) {
  if (!BIN.ytdlp) throw new Error('No encuentro yt-dlp en esta PC.')
  const id = job.id
  const url = validarUrl(payload.url)
  const cabeceras = limpiarCabeceras(payload.cabeceras)
  const tmp = path.join(CARPETA, '.lince-tmp', String(id))
  await mkdir(tmp, { recursive: true })

  let archivoCookies = null
  const cookies = cookiesNetscape(cookiesDe(id) ?? payload.cookies)
  if (cookies) {
    archivoCookies = path.join(tmp, 'cookies.txt')
    await writeFile(archivoCookies, cookies)
  }

  // Progreso: lo que informa yt-dlp por formato (video y audio se bajan por
  // separado y se suman) o, si calla —aria2c en algunas versiones—, lo que
  // ocupa la carpeta frente al tamaño estimado en el análisis.
  const porFormato = new Map()
  let ultimaLinea = 0
  let fase = 'bajando'
  let ultimoGuardado = 0
  let velocidad = null, eta = null
  const estimado = num(payload.opcion?.tam)

  // Vigía de descargas trabadas: aria2c puede quedarse con todas sus conexiones
  // muertas sin salir nunca (medido el 2026-10-20: 4 min sin un byte). Si en
  // TRABADA_MS no avanza lo bajado, se mata y se reintenta desde lo que había.
  let maxBajado = 0
  let ultimoAvance = Date.now()
  let trabada = false
  const guardar = (bajado, total, forzar = false) => {
    if (bajado > maxBajado) { maxBajado = bajado; ultimoAvance = Date.now() }
    const ahora = Date.now()
    if (!forzar && ahora - ultimoGuardado < 700) return
    ultimoGuardado = ahora
    const porcentaje = total ? Math.min(100, Math.round(bajado / total * 1000) / 10) : null
    ponerProgreso({ fase, bajado, total, porcentaje, velocidad, eta })
  }

  const onLinea = (l) => {
    if (l.startsWith('LINCE|')) {
      const [, formato, bajado, totalF, totalEst, vel, etaS] = l.split('|')
      porFormato.set(formato, { bajado: num(bajado) ?? 0, total: num(totalF) ?? num(totalEst) })
      velocidad = num(vel)
      eta = num(etaS)
      ultimaLinea = Date.now()
      let b = 0, t = 0, tConocido = true
      for (const v of porFormato.values()) { b += v.bajado; if (v.total) t += v.total; else tConocido = false }
      // Con video+audio separados, mientras baja el video aún no se conoce el
      // audio: el estimado del análisis ya los suma.
      const total = estimado && (porFormato.size < 2 || !tConocido) ? Math.max(estimado, t) : (t || estimado)
      guardar(b, total)
    } else if (ARIA2.test(l)) {
      const [, b, ub, t, ut, v, uv, etaS] = l.match(ARIA2)
      const total = Number(t) * UNIDAD[ut]
      if (!total) return
      velocidad = Number(v) * UNIDAD[uv]
      eta = segundos(etaS)
      ultimaLinea = Date.now()
      guardar(Number(b) * UNIDAD[ub], total)
    } else if (POSTPROCESO.test(l) && fase !== 'procesando') {
      fase = 'procesando'
      velocidad = null; eta = null
      guardar(0, null, true)
    }
  }

  const sondeo = setInterval(async () => {
    if (fase !== 'bajando') { ultimoAvance = Date.now(); return }
    if (Date.now() - ultimoAvance > TRABADA_MS) trabada = true
    if (Date.now() - ultimaLinea < 2500) return
    const bajado = await tamCarpeta(tmp)
    guardar(bajado, estimado)
  }, 1000)

  let usarCookies = true
  const intentarUnaVez = (impersonar, sinAria2c = false) => correr([
    BIN.ytdlp,
    ...argsComunes({ url, cabeceras, archivoCookies: usarCookies ? archivoCookies : null, impersonar }),
    ...argsDescarga({
      url, opcion: payload.opcion, subtitulos: payload.subtitulos,
      directo: Boolean(payload.directo), titulo: payload.titulo, sinAria2c,
    }),
    // Para el historial: el id de yt-dlp y la página canónica del video.
    '--write-info-json', '--no-clean-info-json',
    '--progress-template', PLANTILLA,
    '-P', tmp,
    '--', url,
  ], { onLinea, onCancelar: () => cancelacionPedida(id) || trabada })

  // Una trabada no es una cancelación: se reintenta (hasta 2 veces) sin aria2c,
  // que es el que se cuelga; lo que dejó a medias no le sirve a yt-dlp.
  const intentar = async (impersonar, sinAria2c = false) => {
    let r = await intentarUnaVez(impersonar, sinAria2c)
    for (let n = 1; n <= 2 && r.cancelada && trabada && !cancelacionPedida(id); n++) {
      console.warn(`[lince] #${id}: ${TRABADA_MS / 1000} s sin avanzar; reintento ${n} sin aria2c`)
      trabada = false
      ultimoAvance = Date.now()
      for (const f of await readdir(tmp).catch(() => [])) {
        if (/\.(part|aria2)$/i.test(f)) await rm(path.join(tmp, f), { force: true }).catch(() => {})
      }
      r = await intentarUnaVez(impersonar, true)
    }
    if (r.cancelada && !cancelacionPedida(id)) r = { ...r, cancelada: false, code: r.code || 1, err: r.err + `
ERROR: La descarga se trabó (${TRABADA_MS / 1000} s sin avanzar) y no se recuperó.` }
    return r
  }

  try {
    // aria2c no puede hacerse pasar por un navegador: un sitio que filtra por
    // huella TLS suele filtrar también su CDN (medido: código 22). Impersonando,
    // va el descargador de yt-dlp, que sí hereda la huella de curl_cffi.
    //
    // Y el descargador de yt-dlp impersonando va a UNA conexión: antes se prueba
    // la descarga por rangos (porRangos.js, curl_cffi con N rangos a la vez).
    let metaRangos = null
    const porRangos = async () => {
      if (!rangosDisponible()) return null
      try {
        return await bajarPorRangos({
          url, opcion: payload.opcion, payload, tmp, archivoCookies, cabeceras,
          progreso: (b, t, v) => { velocidad = v; eta = v && t ? Math.max(0, Math.round((t - b) / v)) : null; ultimaLinea = Date.now(); guardar(b, t ?? estimado) },
          procesando: () => { fase = 'procesando'; velocidad = null; eta = null; guardar(0, null, true) },
          cancelada: () => cancelacionPedida(id) || trabada,
        })
      } catch (e) {
        if (e.message === CANCELADA && cancelacionPedida(id)) throw e
        trabada = false
        ultimoAvance = Date.now()
        console.warn(`[lince] #${id}: por rangos falló (${e.message}); sigo con yt-dlp`)
        fase = 'bajando'
        for (const f of await readdir(tmp).catch(() => [])) {
          if (/^parte\d+\.|\.rangos\.json$/i.test(f)) await rm(path.join(tmp, f), { force: true }).catch(() => {})
        }
        return null
      }
    }

    let impersonar = pideImpersonar(url)
    let r = impersonar ? null : await intentar(false)
    if (r && !r.cancelada && r.code !== 0 && pareceBloqueo(r.err)) { impersonar = true; r = null }
    if (impersonar && !r) {
      metaRangos = await porRangos()
      r = metaRangos ? { code: 0, err: '' } : await intentar(true, true)
      if (r.code === 0) recordarImpersonar(url)
    }
    // aria2c falla con servidores que no aceptan varias conexiones (o responden
    // raro a los rangos): se reintenta con el descargador propio de yt-dlp. Lo
    // que aria2c dejó a medias se borra; su .part no le sirve a yt-dlp.
    if (!r.cancelada && r.code !== 0 && /aria2c exited with code/i.test(r.err)) {
      console.warn(`[lince] #${id}: ${r.err.match(/aria2c exited with code \d+/i)[0]}; reintento sin aria2c`)
      for (const f of await readdir(tmp).catch(() => [])) {
        if (/\.(part|aria2)$/i.test(f)) await rm(path.join(tmp, f), { force: true }).catch(() => {})
      }
      r = await intentar(impersonar, true)
    }
    // Como en el análisis: sesiones atadas al navegador fallan con sus cookies.
    if (!r.cancelada && r.code !== 0 && archivoCookies) {
      usarCookies = false
      r = await intentar(impersonar, impersonar || /aria2c exited with code/i.test(r.err))
    }
    // Partes dañadas (un .part reanudado que otro proceso pisó, un corte a mitad):
    // ffmpeg no puede unirlas. Se borra lo bajado y se intenta una vez desde cero.
    if (!r.cancelada && r.code !== 0 && /Postprocessing:.*(Invalid data|Error opening input)/i.test(r.err)) {
      console.warn(`[lince] #${id}: partes dañadas al unir; bajo de nuevo desde cero`)
      for (const f of await readdir(tmp).catch(() => [])) {
        if (f !== 'cookies.txt') await rm(path.join(tmp, f), { recursive: true, force: true }).catch(() => {})
      }
      fase = 'bajando'
      porFormato.clear()
      r = await intentar(impersonar, impersonar)
      if (!r.cancelada && r.code !== 0 && /aria2c exited with code/i.test(r.err)) {
        for (const f of await readdir(tmp).catch(() => [])) {
          if (/\.(part|aria2)$/i.test(f)) await rm(path.join(tmp, f), { force: true }).catch(() => {})
        }
        r = await intentar(impersonar, true)
      }
    }
    if (!r.cancelada && r.code !== 0 && BLOQUEO_WIN.test(r.err) && await rescatarTemp(tmp).catch(() => false)) {
      console.warn(`[lince] #${id}: Windows retuvo el archivo al renombrarlo; renombrado tras esperar`)
      r = { ...r, code: 0, err: '' }
    }
    if (r.cancelada) throw new Error(CANCELADA)
    if (r.code !== 0) throw new Error(errorLegible(r.err))

    const meta = metaRangos?.meta ?? await leerMeta(tmp)
    const archivo = await recoger(tmp)
    try {
      // Un medio directo no trae título propio (yt-dlp pone «remote_control»): vale el pedido.
      const conTitulo = meta && payload.directo && payload.titulo ? { ...meta, title: payload.titulo } : meta
      apuntar({ jobId: id, url, pagina: paginaValida(payload.pagina), titulo: payload.titulo, archivo, meta: conTitulo })
    } catch (e) { console.error(`[lince] no se pudo apuntar #${id} en el historial: ${e.message}`) }
    await rm(tmp, { recursive: true, force: true })
    return { archivo }
  } catch (e) {
    // Lo parcial solo sirve para reanudar tras un reinicio, no tras un fallo.
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
    throw e
  } finally {
    clearInterval(sondeo)
  }
}
