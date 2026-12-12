/**
 * Service worker de Lince (módulo ES; en Firefox corre como página de fondo).
 *
 * Único punto de contacto con el servidor: el popup manda mensajes y este responde
 * `{ ok: true, data }` o `{ ok: false, error, codigo }`.
 */
import { ext, api, ErrorApi } from './comun.js'
import { iniciarDetector, medios } from './detector.js'
import { descargarEnNavegador, cancelarEnNavegador, alProgresoNavegador, trabajosActivos } from './navegador/puente.js'

iniciarDetector()

// --- menú contextual -----------------------------------------------------------

function crearMenu() {
  ext.contextMenus.removeAll(() => {
    ext.contextMenus.create({
      id: 'lince-descargar',
      title: 'Descargar con Lince',
      contexts: ['link', 'video', 'audio', 'page'],
    // Leer lastError lo da por visto: si onInstalled y onStartup chocan, el
    // «duplicate id» no sale como «Unchecked runtime.lastError».
    }, () => void ext.runtime.lastError)
  })
}

ext.runtime.onInstalled.addListener(crearMenu)
ext.runtime.onStartup.addListener(crearMenu)

/** Qué URL analizar según dónde se hizo clic. */
function urlDelClic(info) {
  if (info.linkUrl) return info.linkUrl
  const origen = info.srcUrl
  if ((info.mediaType === 'video' || info.mediaType === 'audio' || origen) && origen && !origen.startsWith('blob:')) {
    return origen
  }
  return info.pageUrl
}

ext.contextMenus.onClicked.addListener((info, tab) => {
  const url = urlDelClic(info)
  if (!url) return
  const tabId = tab?.id ?? -1
  // openPopup va en el mismo tic que el clic: en Firefox solo vale dentro del gesto
  // del usuario, y un `await` antes lo pierde (siempre caía a la ventana aparte).
  // El set sale antes que openPopup, así que el popup ya lo encuentra al leer.
  const guardado = Promise.resolve(ext.storage.session.set({ pendiente: { url, desde: 'menu', tabId } })).catch(() => {})
  // El resultado se maneja en el acto (true/false): si openPopup falla mientras
  // se espera `guardado`, una promesa rechazada sin manejador salía como
  // «Uncaught (in promise) Could not find an active browser window».
  let abierto
  try {
    abierto = ext.action.openPopup ? Promise.resolve(ext.action.openPopup()).then(() => true, () => false) : Promise.resolve(false)
  } catch { abierto = Promise.resolve(false) }
  ;(async () => {
    await guardado
    if (!(await abierto)) {
      // Sin openPopup (o sin ventana enfocada): una ventana emergente aparte.
      try { await ext.storage.session.remove('pendiente') } catch { /* nada */ }
      const destino = `src/popup/popup.html?url=${encodeURIComponent(url)}&tab=${tabId}`
      await ext.windows.create({ url: ext.runtime.getURL(destino), type: 'popup', width: 420, height: 640 })
    }
  })().catch((e) => console.warn('[lince] no se pudo abrir el popup:', e?.message ?? e))
})

// --- cookies y cabeceras -----------------------------------------------------------

async function cookiesDe(urls) {
  const vistas = new Map()
  for (const url of urls) {
    if (!url || !/^https?:/i.test(url)) continue
    try {
      for (const c of await ext.cookies.getAll({ url })) {
        vistas.set(`${c.name}|${c.domain}|${c.path}`, c)
      }
    } catch { /* URL sin permiso o mal formada */ }
  }
  return [...vistas.values()]
}

// --- descargas del modo navegador ------------------------------------------------------

let colaNav = Promise.resolve()
function conNav(fn) {
  const r = colaNav.then(fn)
  colaNav = r.catch(() => {})
  return r
}

async function leerNav() {
  const { navDescargas = {} } = await ext.storage.session.get('navDescargas')
  return navDescargas
}

async function siguienteIdNav() {
  const { navSeq = 0 } = await ext.storage.session.get('navSeq')
  await ext.storage.session.set({ navSeq: navSeq + 1 })
  return `n${navSeq + 1}`
}

const TERMINALES = ['lista', 'error', 'cancelada']

/** `{ soloSiViva }`: no pisar un estado final (un progreso que llega tarde tras cancelar). */
function actualizarNav(id, cambios, { soloSiViva = false } = {}) {
  return conNav(async () => {
    const todas = await leerNav()
    const actual = todas[id]
    if (!actual) return
    if (soloSiViva && TERMINALES.includes(actual.estado)) return
    todas[id] = { ...actual, ...cambios }
    await ext.storage.session.set({ navDescargas: todas })
  })
}

alProgresoNavegador((p) => {
  if (!p?.id) return
  const terminal = TERMINALES.includes(p.estado)
  const porcentaje = p.total > 0 ? Math.min(100, (p.bajado / p.total) * 100) : null
  actualizarNav(p.id, {
    estado: p.estado,
    progreso: {
      bajado: p.bajado ?? 0,
      total: p.total ?? null,
      porcentaje: p.estado === 'lista' ? 100 : porcentaje,
      velocidad: p.velocidad ?? null,
      eta: p.total > 0 && p.velocidad > 0 ? Math.round((p.total - p.bajado) / p.velocidad) : null,
    },
    error: p.error ?? null,
    archivo: p.archivo ?? null,
    terminada: terminal ? new Date().toISOString() : null,
  }, { soloSiViva: true })
})

// Al arrancar el fondo: lo que figura «bajando» sin motor que lo esté bajando
// se quedó huérfano (fondo de Firefox reiniciado, offscreen caído). Sin esto
// la fila se quedaría para siempre con la barra en marcha.
conNav(async () => {
  const activos = await trabajosActivos()
  if (!activos) return
  const todas = await leerNav()
  let cambio = false
  for (const d of Object.values(todas)) {
    if (TERMINALES.includes(d.estado) || activos.includes(d.id)) continue
    todas[d.id] = { ...d, estado: 'error', error: 'La descarga se interrumpió (se reinició el motor de la extensión).', terminada: new Date().toISOString() }
    cambio = true
  }
  if (cambio) await ext.storage.session.set({ navDescargas: todas })
}).catch(() => {})

function nombreSeguro(titulo, url) {
  let base = (titulo ?? '').trim()
  if (!base) {
    try { base = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '') } catch { base = '' }
    base = base.replace(/\.[a-z0-9]{2,4}$/i, '')
  }
  base = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
  return base || 'lince'
}

async function bajarEnNavegador(medio) {
  const id = await siguienteIdNav()
  const nombre = nombreSeguro(medio.titulo, medio.url)
  await conNav(async () => {
    const todas = await leerNav()
    todas[id] = {
      id, estado: 'pendiente', titulo: nombre, url: medio.url, opcion: { tipo: medio.tipo },
      progreso: { bajado: 0, total: medio.tam ?? null, porcentaje: null, velocidad: null, eta: null },
      archivo: null, error: null, creada: new Date().toISOString(), terminada: null, origen: 'navegador',
    }
    await ext.storage.session.set({ navDescargas: todas })
  })
  // No esperamos a que termine: el progreso llega por alProgresoNavegador.
  Promise.resolve(descargarEnNavegador(id, medio, nombre)).catch((err) => {
    actualizarNav(id, { estado: 'error', error: err?.message ?? String(err), terminada: new Date().toISOString() })
  })
  return { id }
}

// --- acciones del popup ---------------------------------------------------------------------

async function estado() {
  try {
    const datos = await api.estado()
    return { conectado: true, ...datos }
  } catch (err) {
    return { conectado: false, error: err.message, codigo: err.codigo ?? 'red' }
  }
}

async function cabecerasYCookies(medio, urlExtra) {
  const cookies = await cookiesDe([medio?.url, medio?.pagina, urlExtra])
  let cabeceras = medio?.cabeceras ?? undefined
  // Con cookies va también el User-Agent de este navegador: muchos sitios atan la
  // sesión a él, y con el de yt-dlp la rechazan («Authorization failed»).
  if (cookies?.length && !cabeceras?.['User-Agent'] && globalThis.navigator?.userAgent) {
    cabeceras = { ...(cabeceras ?? {}), 'User-Agent': navigator.userAgent }
  }
  return { cookies, cabeceras }
}

// --- miniaturas (caché por URL en storage.session) -----------------------------------------

const MAX_MINIATURAS = 60
const MINIATURA_NULA = { imagen: null, duracion: null, ancho: null, alto: null }

let colaMini = Promise.resolve()
function conMini(fn) {
  const r = colaMini.then(fn)
  colaMini = r.catch(() => {})
  return r
}

async function leerMini() {
  try { return (await ext.storage.session.get('miniaturas')).miniaturas ?? {} } catch { return {} }
}

function guardarMini(url, dato) {
  return conMini(async () => {
    const todas = await leerMini()
    todas[url] = { ...dato, t: Date.now() }
    const urls = Object.keys(todas)
    if (urls.length > MAX_MINIATURAS) {
      urls.sort((a, b) => todas[a].t - todas[b].t)
      for (const u of urls.slice(0, urls.length - MAX_MINIATURAS)) delete todas[u]
    }
    try { await ext.storage.session.set({ miniaturas: todas }) } catch { /* cupo o sin session */ }
  })
}

const miniEnVuelo = new Map()

/** Fotograma + duración + tamaño del medio. Nunca lanza: sin servidor responde `imagen: null`. */
async function miniatura({ medio, url, cabeceras }) {
  const u = url ?? medio?.url
  if (!u) return MINIATURA_NULA
  const cab = cabeceras ?? medio?.cabeceras
  const guardada = (await leerMini())[u]
  if (guardada) { const { t: _t, ...dato } = guardada; return dato }
  if (miniEnVuelo.has(u)) return miniEnVuelo.get(u)
  const pedido = (async () => {
    try {
      const r = await api.miniatura({ url: u, cabeceras: cab })
      const dato = {
        imagen: typeof r?.imagen === 'string' ? r.imagen : null,
        duracion: Number.isFinite(r?.duracion) ? r.duracion : null,
        ancho: Number.isFinite(r?.ancho) ? r.ancho : null,
        alto: Number.isFinite(r?.alto) ? r.alto : null,
      }
      if (dato.imagen || dato.duracion != null) await guardarMini(u, dato)
      return dato
    } catch {
      return MINIATURA_NULA
    } finally {
      miniEnVuelo.delete(u)
    }
  })()
  miniEnVuelo.set(u, pedido)
  return pedido
}

/** URL de la página de donde sale la descarga: la dada, la del medio detectado o la de la pestaña. */
async function paginaDe({ pagina, medio, tabId, url }) {
  const web = (u) => (typeof u === 'string' && /^https?:/i.test(u) ? u : '')
  let p = web(pagina) || web(medio?.pagina)
  if (!p && tabId != null && tabId >= 0) {
    try { p = web((await ext.tabs.get(tabId))?.url) } catch { /* la pestaña ya no existe */ }
  }
  return p || (medio ? '' : web(url))
}

const EN_CURSO_NAV = ['pendiente', 'bajando', 'procesando']

const ACCIONES = {
  estado,
  miniatura,

  async analizar({ url, tabId, directo, medio }) {
    const { cookies, cabeceras } = await cabecerasYCookies(medio, url)
    const cuerpo = { url, cookies }
    if (cabeceras) cuerpo.cabeceras = cabeceras
    if (directo) cuerpo.directo = true
    return api.analizar(cuerpo)
  },

  async descargar({ url, opcion, titulo, subtitulos, directo, medio, cabeceras, tabId, pagina }) {
    const extra = await cabecerasYCookies(medio, url)
    const cuerpo = { url, opcion, cookies: extra.cookies }
    if (titulo) cuerpo.titulo = titulo
    if (subtitulos) cuerpo.subtitulos = subtitulos
    if (directo) cuerpo.directo = true
    const pag = await paginaDe({ pagina, medio, tabId, url })
    if (pag) cuerpo.pagina = pag
    const cab = cabeceras ?? extra.cabeceras
    if (cab) cuerpo.cabeceras = cab
    return api.descargar(cuerpo)
  },

  /**
   * Lo pide un script de la página por `puente-pagina.js`. La página no elige nada:
   * la URL es la de su pestaña y la calidad, la mejor hasta 1080p. Por eso lo peor
   * que puede hacer un sitio es bajarte sus propios videos, y solo si lo encendiste.
   */
  async puente({ accion }, remitente) {
    const tab = remitente?.tab
    if (tab?.id == null || !/^https?:/i.test(tab.url ?? '')) throw new ErrorApi('El puente solo responde a una pestaña web.')
    if (!(await ext.storage.local.get('puente')).puente) throw new ErrorApi('El puente de Lince está apagado: se enciende en el popup de la extensión.', 'puente')
    if (accion !== 'analizar' && accion !== 'descargar') throw new ErrorApi('Acción desconocida: usa «analizar» o «descargar».')

    const a = await ACCIONES.analizar({ url: tab.url, tabId: tab.id })
    const videos = a.tipo === 'lista' ? a.entradas : [{ ...a.video, url: a.video.url || tab.url }]
    const resumen = {
      titulo: a.tipo === 'lista' ? a.titulo : a.video.titulo,
      videos: videos.map((v) => ({ titulo: v.titulo, descargado: Boolean(v.descargado) })),
    }
    if (accion === 'analizar') return resumen

    const opcion = { clave: 'v:1080', tipo: 'video', alto: 1080 }
    let encoladas = 0
    const fallos = []
    for (const v of videos) {
      if (v.descargado) continue
      try {
        await ACCIONES.descargar({ url: v.url, opcion, titulo: v.titulo, tabId: tab.id, ...(v.directo ? { directo: true, cabeceras: v.cabeceras } : {}) })
        encoladas++
      } catch (err) { fallos.push(err.message) }
    }
    return { ...resumen, encoladas, fallos }
  },

  /** Sin servidor (o con error) no hay historial: respuesta vacía, nunca un error. */
  async historial({ urls, pagina }) {
    try {
      const r = await api.historialConsultar({ urls: urls ?? [], pagina })
      return { pagina: r?.pagina ?? null, urls: r?.urls ?? {} }
    } catch {
      return { pagina: null, urls: {} }
    }
  },

  async historialMostrar({ id }) { return api.historialMostrar(id) },
  async historialOlvidar({ id }) { return api.historialOlvidar(id) },

  async descargas() {
    let servidor = []
    let errorServidor = null
    try {
      servidor = (await api.descargas(30)).descargas ?? []
    } catch (err) {
      errorServidor = err.message
    }
    const nav = Object.values(await leerNav())
    // Mismo orden que el servidor: bajando, en espera (en el orden en que se van a
    // tomar) y terminadas (las más recientes arriba).
    const rango = (d) => (d.estado === 'bajando' || d.estado === 'procesando' ? 0 : d.estado === 'pendiente' ? 1 : 2)
    const todas = [...nav, ...servidor].sort((a, b) => rango(a) - rango(b) ||
      (rango(a) === 1 ? String(a.creada).localeCompare(String(b.creada)) : String(b.creada).localeCompare(String(a.creada))))
    return { descargas: todas, errorServidor }
  },

  async reintentar({ id }) {
    if (String(id).startsWith('n')) throw new ErrorApi('Las descargas del navegador se reintentan bajando de nuevo el medio.')
    return api.reintentar(id)
  },

  async cancelar({ id }) {
    if (String(id).startsWith('n')) {
      await cancelarEnNavegador(id)
      // soloSiViva: si justo terminó («lista»), el archivo ya está en Descargas; no mentir.
      await actualizarNav(id, { estado: 'cancelada', terminada: new Date().toISOString() }, { soloSiViva: true })
      return { ok: true }
    }
    return api.cancelar(id)
  },

  // Quitar de la lista solo lo terminado; los archivos no se tocan.
  async quitar({ id }) {
    if (String(id).startsWith('n')) {
      const todas = await leerNav()
      if (todas[id] && !EN_CURSO_NAV.includes(todas[id].estado)) {
        delete todas[id]
        await ext.storage.session.set({ navDescargas: todas })
      }
      return { ok: true }
    }
    return api.quitar(id)
  },

  async limpiar() {
    const todas = await leerNav()
    for (const [id, d] of Object.entries(todas)) if (!EN_CURSO_NAV.includes(d.estado)) delete todas[id]
    await ext.storage.session.set({ navDescargas: todas })
    try { await api.limpiar() } catch { /* sin servidor: solo las del navegador */ }
    return { ok: true }
  },

  async mostrar({ id }) {
    if (String(id).startsWith('n')) throw new ErrorApi('Las descargas del navegador están en tu carpeta de Descargas.')
    return api.mostrar(id)
  },

  async medios({ tabId }) {
    return { medios: tabId >= 0 ? await medios(tabId) : [] }
  },

  /** `modo`: 'servidor', 'navegador' o ausente (servidor si responde, si no navegador). */
  async descargarMedio({ medio, modo, tabId }) {
    let usar = modo
    if (usar !== 'navegador') {
      const st = await estado()
      if (st.conectado && st.autenticado !== false) usar = 'servidor'
      else if (usar === 'servidor') throw new ErrorApi(st.error || 'El servidor no está disponible.', st.codigo)
      else usar = 'navegador'
    }

    if (usar === 'servidor') {
      const { cookies } = await cabecerasYCookies(medio)
      const cuerpo = {
        url: medio.url,
        opcion: { clave: 'v:0', tipo: medio.mime?.startsWith('audio/') ? 'audio' : 'video', alto: 0 },
        titulo: medio.titulo || undefined,
        directo: true,
        cookies,
        cabeceras: medio.cabeceras,
      }
      const pag = await paginaDe({ medio, tabId })
      if (pag) cuerpo.pagina = pag
      const r = await api.descargar(cuerpo)
      return { id: r.id, modo: 'servidor' }
    }
    const r = await bajarEnNavegador(medio)
    return { id: r.id, modo: 'navegador' }
  },
}

ext.runtime.onMessage.addListener((mensaje, remitente, responder) => {
  const accion = Object.hasOwn(ACCIONES, mensaje?.type ?? '') ? ACCIONES[mensaje.type] : null
  if (!accion) return false // no es para nosotros (p. ej. los nav:* del motor)

  Promise.resolve()
    .then(() => accion(mensaje, remitente))
    .then((data) => responder({ ok: true, data }))
    .catch((err) => responder({ ok: false, error: err?.message ?? String(err), codigo: err?.codigo ?? 'api' }))
  return true
})
