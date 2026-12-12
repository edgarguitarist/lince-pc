/**
 * Detector de medios: mira las respuestas de red de todas las pestañas (iframes incluidos)
 * y se queda con los manifiestos HLS/DASH y los archivos de video/audio sueltos.
 *
 * El service worker de MV3 muere a los pocos segundos de inactividad, así que la lista
 * por pestaña vive en `storage.session`; la memoria es solo una caché.
 */
import { ext } from './comun.js'

const MAX_POR_PESTANA = 50
const TAM_MINIMO = 300 * 1024
const EXT_ARCHIVO = new Set(['mp4', 'webm', 'mkv', 'mov', 'm4a', 'mp3', 'flv'])
const EXT_SEGMENTO = new Set([
  'ts', 'm4s', 'vtt', 'srt', 'key', 'jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'ico',
  'js', 'css', 'json', 'woff', 'woff2',
])
const MIME_HLS = ['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl']
const MIME_DASH = ['application/dash+xml']
const CABECERAS_UTILES = { referer: 'Referer', origin: 'Origin', 'user-agent': 'User-Agent' }

/**
 * Función pura (se prueba en Node): ¿qué es esta respuesta?
 * @returns {{tipo:'hls'|'dash'|'archivo', mime:string, tam:number|null}|null}
 */
export function clasificar({ url, mime = '', tam = null, estado = 200 }) {
  let ruta
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    ruta = u.pathname.toLowerCase()
  } catch { return null }

  const tipoMime = String(mime).split(';')[0].trim().toLowerCase()
  const punto = ruta.lastIndexOf('.')
  const extension = punto >= 0 ? ruta.slice(punto + 1) : ''
  const base = { mime: tipoMime, tam: tam > 0 ? tam : null }

  if (MIME_HLS.includes(tipoMime) || extension === 'm3u8') return { tipo: 'hls', ...base, tam: null }
  if (MIME_DASH.includes(tipoMime) || extension === 'mpd') return { tipo: 'dash', ...base, tam: null }

  // Segmentos y recursos sueltos: nunca son «el video».
  if (EXT_SEGMENTO.has(extension)) return null
  if (tipoMime === 'video/mp2t' || tipoMime === 'video/iso.segment' || tipoMime === 'audio/aac') return null
  if (estado === 204 || estado === 304) return null

  const esMedio = tipoMime.startsWith('video/') || tipoMime.startsWith('audio/') || EXT_ARCHIVO.has(extension)
  if (!esMedio) return null
  if (base.tam !== null && base.tam < TAM_MINIMO) return null
  return { tipo: 'archivo', ...base }
}

/** Clave de deduplicación: la URL sin query ni hash. */
export function claveUrl(url) {
  try {
    const u = new URL(url)
    return u.origin + u.pathname
  } catch { return url }
}

function directorio(url) {
  const k = claveUrl(url)
  return k.slice(0, k.lastIndexOf('/') + 1)
}

/** Un mp4/m4a numerado junto a una lista HLS ya vista es un segmento, no un archivo. */
export function pareceSegmentoHls(url, lista) {
  const dir = directorio(url)
  const nombre = claveUrl(url).slice(dir.length).toLowerCase()
  if (!/(seg|frag|chunk|init|\d{3,})/.test(nombre)) return false
  return lista.some((m) => m.tipo === 'hls' && dir.startsWith(directorio(m.url)))
}

// --- estado por pestaña ----------------------------------------------------

const cache = new Map() // tabId → { pagina, lista }
let cargada = null
let cola = Promise.resolve()

function cargar() {
  cargada ??= (async () => {
    try {
      const { medios = {} } = await ext.storage.session.get('medios')
      for (const [id, datos] of Object.entries(medios)) cache.set(Number(id), datos)
    } catch { /* sin storage.session: solo memoria */ }
  })()
  return cargada
}

function guardar() {
  const volcado = Object.fromEntries(cache)
  return Promise.resolve(ext.storage.session.set({ medios: volcado })).catch(() => {})
}

/** Serializa las mutaciones para que dos eventos seguidos no se pisen. */
function mutar(fn) {
  cola = cola.then(async () => { await cargar(); await fn() }).catch(() => {})
  return cola
}

function pintarInsignia(tabId) {
  const n = cache.get(tabId)?.lista.length ?? 0
  // Son promesas: un try/catch no las atrapa. Edge pide medios desde pestañas
  // precargadas (prerender) o ya cerradas, y cada una dejaba un «Uncaught (in
  // promise) No tab with id» en la página de errores de la extensión.
  const callar = (p) => { Promise.resolve(p).catch(() => {}) }
  try {
    callar(ext.action.setBadgeText({ tabId, text: n ? String(n) : '' }))
    if (n) {
      callar(ext.action.setBadgeBackgroundColor({ tabId, color: '#FFD400' }))
      callar(ext.action.setBadgeTextColor?.({ tabId, color: '#000000' }))
    }
  } catch { /* API ausente o síncrona que lanza */ }
}

export async function medios(tabId) {
  await cola
  await cargar()
  return [...(cache.get(tabId)?.lista ?? [])].sort((a, b) => b.visto - a.visto)
}

// --- cabeceras de petición ---------------------------------------------------

const cabecerasPorPeticion = new Map() // requestId → { Referer, Origin, User-Agent }

function alEnviarCabeceras(det) {
  if (det.tabId < 0) return
  const guardadas = {}
  for (const c of det.requestHeaders ?? []) {
    const nombre = CABECERAS_UTILES[c.name.toLowerCase()]
    if (nombre && c.value) guardadas[nombre] = c.value
  }
  cabecerasPorPeticion.set(det.requestId, guardadas)
  // Una petición que nunca termina no debe dejar basura para siempre.
  if (cabecerasPorPeticion.size > 500) cabecerasPorPeticion.delete(cabecerasPorPeticion.keys().next().value)
}

function cabecera(det, nombre) {
  return det.responseHeaders?.find((c) => c.name.toLowerCase() === nombre)?.value ?? ''
}

/** Tamaño real: Content-Range («bytes 0-99/12345») manda sobre Content-Length cuando es un 206. */
function tamanoRespuesta(det) {
  const rango = cabecera(det, 'content-range')
  const total = rango.match(/\/(\d+)\s*$/)
  if (total) return Number(total[1])
  const largo = Number(cabecera(det, 'content-length'))
  return Number.isFinite(largo) && largo > 0 ? largo : null
}

function alRecibirCabeceras(det) {
  if (det.tabId < 0 || det.statusCode >= 400) return
  const clase = clasificar({
    url: det.url,
    mime: cabecera(det, 'content-type'),
    tam: tamanoRespuesta(det),
    estado: det.statusCode,
  })
  if (!clase) return
  const cabeceras = { ...(cabecerasPorPeticion.get(det.requestId) ?? {}) }
  cabecerasPorPeticion.delete(det.requestId)
  registrar(det.tabId, det.url, clase, cabeceras)
}

async function registrar(tabId, url, clase, cabeceras) {
  let pestana = null
  try { pestana = await ext.tabs.get(tabId) } catch { return }
  await mutar(() => {
    const dato = cache.get(tabId) ?? { pagina: pestana.url ?? '', lista: [] }
    dato.pagina = pestana.url ?? dato.pagina
    cache.set(tabId, dato)

    const clave = claveUrl(url)
    const previo = dato.lista.find((m) => claveUrl(m.url) === clave)
    if (previo) {
      // Mismo archivo en otro rango/query: nos quedamos con el tamaño total más grande conocido.
      if (clase.tam && clase.tam > (previo.tam ?? 0)) previo.tam = clase.tam
      previo.visto = Date.now()
      return guardar()
    }
    if (clase.tipo === 'archivo' && pareceSegmentoHls(url, dato.lista)) return

    if (!cabeceras['User-Agent']) cabeceras['User-Agent'] = globalThis.navigator?.userAgent ?? ''
    if (!cabeceras.Referer && dato.pagina) cabeceras.Referer = dato.pagina
    dato.lista.push({
      url, tipo: clase.tipo, mime: clase.mime, tam: clase.tam, cabeceras,
      tabId, pagina: dato.pagina, titulo: pestana.title ?? '', visto: Date.now(),
    })
    if (dato.lista.length > MAX_POR_PESTANA) {
      dato.lista.sort((a, b) => b.visto - a.visto)
      dato.lista.length = MAX_POR_PESTANA
    }
    pintarInsignia(tabId)
    return guardar()
  })
}

function olvidar(tabId) {
  return mutar(() => {
    if (!cache.delete(tabId)) return
    pintarInsignia(tabId)
    return guardar()
  })
}

function sinHash(url) {
  return (url ?? '').split('#')[0]
}

// --- arranque ------------------------------------------------------------------

export function iniciarDetector() {
  const wr = ext.webRequest
  if (!wr) return
  const filtro = { urls: ['<all_urls>'] }

  // Chrome exige 'extraHeaders' para ver Referer/Origin; en Firefox esa opción no existe y pasarla lanza.
  const extras = []
  const opciones = globalThis.chrome?.webRequest?.OnSendHeadersOptions
  if (opciones?.EXTRA_HEADERS) extras.push('extraHeaders')

  wr.onSendHeaders.addListener(alEnviarCabeceras, filtro, ['requestHeaders', ...extras])
  wr.onHeadersReceived.addListener(alRecibirCabeceras, filtro, ['responseHeaders'])
  wr.onCompleted.addListener((d) => cabecerasPorPeticion.delete(d.requestId), filtro)
  wr.onErrorOccurred.addListener((d) => cabecerasPorPeticion.delete(d.requestId), filtro)

  ext.tabs.onUpdated.addListener((tabId, cambio) => {
    // Solo cuando el marco principal va a otra página (un cambio de #hash no cuenta).
    if (!cambio.url) return
    mutar(async () => {
      const dato = cache.get(tabId)
      if (dato && sinHash(dato.pagina) === sinHash(cambio.url)) return
      if (dato) { cache.delete(tabId); pintarInsignia(tabId); await guardar() }
    })
  })
  ext.tabs.onRemoved.addListener((tabId) => { olvidar(tabId) })
}
