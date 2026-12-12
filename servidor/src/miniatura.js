/**
 * Un fotograma de un medio detectado, con su duración y tamaño.
 *
 * Sirve para distinguir el video de la publicidad en la lista de detectados: un
 * anuncio dura 15-30 s y el video de verdad, minutos. ffmpeg abre igual un MP4,
 * un HLS o un DASH, y le pasamos las cabeceras con las que el navegador lo pidió
 * (muchos CDN no sirven sin el Referer de la página).
 */
import { spawn } from 'child_process'
import { BIN } from './config.js'
import { limpiarCabeceras, matarArbol, validarUrl } from './ytdlp.js'

const MAX_CACHE = 200
const A_LA_VEZ = 3
const TIMEOUT_MS = 20_000

const cache = new Map()   // url → resultado (orden de inserción = antigüedad)
const enCurso = new Map() // url → promesa, para no lanzar dos ffmpeg por la misma URL
let activos = 0
const espera = []

async function turno() {
  if (activos < A_LA_VEZ) { activos++; return }
  await new Promise(res => espera.push(res))
  activos++
}
function soltar() {
  activos--
  espera.shift()?.()
}

/** `Duration: 00:12:34.56` y `Video: h264 …, 640x360` de lo que ffmpeg imprime al abrir la entrada. */
export function leerInfo(stderr) {
  const d = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
  const v = stderr.match(/Stream #[^\n]*Video:[^\n]*?\b(\d{2,5})x(\d{2,5})\b/)
  return {
    duracion: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : null,
    ancho: v ? Number(v[1]) : null,
    alto: v ? Number(v[2]) : null,
  }
}

function ffmpeg(url, cabeceras, segundo) {
  return new Promise((resolve) => {
    const texto = Object.entries(cabeceras).filter(([k]) => k !== 'User-Agent').map(([k, v]) => `${k}: ${v}\r\n`).join('')
    const args = [
      '-hide_banner', '-nostdin',
      // Solo red: una lista HLS maliciosa no puede apuntar a file:///.
      '-protocol_whitelist', 'http,https,tcp,tls,crypto,httpproxy',
      '-rw_timeout', '10000000',
      ...(cabeceras['User-Agent'] ? ['-user_agent', cabeceras['User-Agent']] : []),
      ...(texto ? ['-headers', texto] : []),
      // -ss antes de -i: salta por el índice sin decodificar desde el principio.
      ...(segundo ? ['-ss', String(segundo)] : []),
      '-i', url,
      '-frames:v', '1', '-an', '-sn',
      '-vf', 'scale=320:-2',
      '-q:v', '5', '-f', 'mjpeg', 'pipe:1',
    ]
    const p = spawn(BIN.ffmpeg, args, { windowsHide: true })
    const trozos = []
    let err = ''
    p.stdout.on('data', d => trozos.push(d))
    p.stderr.on('data', d => { if (err.length < 20000) err += d })
    const t = setTimeout(() => matarArbol(p.pid), TIMEOUT_MS)
    p.on('error', () => { clearTimeout(t); resolve({ jpeg: null, err }) })
    p.on('close', () => {
      clearTimeout(t)
      const jpeg = Buffer.concat(trozos)
      resolve({ jpeg: jpeg.length > 100 ? jpeg : null, err })
    })
  })
}

async function sacar(url, cabeceras) {
  await turno()
  try {
    // A los 2 s ya pasó el negro del arranque; si el medio es más corto (o el
    // salto falla) se reintenta con el primer fotograma.
    let r = await ffmpeg(url, cabeceras, 2)
    if (!r.jpeg) r = await ffmpeg(url, cabeceras, 0)
    const info = leerInfo(r.err)
    // Un JPEG de pocos KB es un fotograma casi negro o liso (intro, fundido):
    // no dice nada. Con la duración ya conocida se prueba más adentro.
    if ((!r.jpeg || r.jpeg.length < 5000) && info.duracion > 20) {
      const otro = await ffmpeg(url, cabeceras, Math.round(Math.min(300, info.duracion * 0.15)))
      if (otro.jpeg && otro.jpeg.length > (r.jpeg?.length ?? 0)) r = otro
    }
    return {
      imagen: r.jpeg ? `data:image/jpeg;base64,${r.jpeg.toString('base64')}` : null,
      ...info,
    }
  } finally {
    soltar()
  }
}

export async function miniatura({ url, cabeceras }) {
  url = validarUrl(url)
  cabeceras = limpiarCabeceras(cabeceras)
  if (!BIN.ffmpeg) return { imagen: null, duracion: null, ancho: null, alto: null }

  if (cache.has(url)) return cache.get(url)
  if (enCurso.has(url)) return enCurso.get(url)

  const promesa = sacar(url, cabeceras).then((res) => {
    // Solo se guarda lo que salió: un fallo puede ser pasajero (CDN lento).
    if (res.imagen) {
      cache.set(url, res)
      if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value)
    }
    return res
  }).finally(() => enCurso.delete(url))
  enCurso.set(url, promesa)
  return promesa
}
