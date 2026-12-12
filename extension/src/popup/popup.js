/**
 * Popup de Lince. Habla solo con el service worker (`enviar`), salvo el token, que guarda directo.
 */
import { ext, guardarToken, tamTexto, duracionTexto, velocidadTexto, etaTexto } from '../comun.js'

const $ = (id) => document.getElementById(id)
const EN_CURSO = ['pendiente', 'bajando', 'procesando']
const FALLIDA = ['error', 'cancelada']
const CALIDADES_LISTA = [
  { etiqueta: 'Rápido (480p)', opcion: { clave: 'v:480', tipo: 'video', alto: 480 } },
  { etiqueta: 'Alta calidad (1080p)', opcion: { clave: 'v:1080', tipo: 'video', alto: 1080 } },
  { etiqueta: 'MP3 (audio)', opcion: { clave: 'a:mp3', tipo: 'audio', formato: 'mp3' } },
]

const estado = {
  servidor: null,       // respuesta de `estado` (o null mientras carga)
  tabId: -1,
  tabUrl: '',
  analisis: null,       // { tipo, video | titulo, entradas }
  urlAnalizada: '',
  directo: null,        // medio que se está analizando, si viene de «Detectados»
  elegida: null,        // clave de la opción elegida
  subs: '',             // código de subtítulo elegido ('' = ninguno)
  medios: [],
  descargas: [],
  mini: new Map(),      // url -> { listo, imagen, duracion, ancho, alto, sinRespaldo }
  hist: { pagina: null, urls: {} },   // lo que el servidor recuerda de la página y de los medios detectados
}

// --- utilidades de DOM ---------------------------------------------------------------

/** h('div', {class:'x', onclick}, hijos…): nunca usa innerHTML, así que lo que venga del sitio no se interpreta. */
function h(etiqueta, atributos = {}, ...hijos) {
  const el = document.createElement(etiqueta)
  for (const [k, v] of Object.entries(atributos)) {
    if (v == null || v === false) continue
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'class') el.className = v
    else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'value') el[k] = v
    else el.setAttribute(k, v === true ? '' : v)
  }
  for (const hijo of hijos.flat()) {
    if (hijo == null || hijo === false) continue
    el.append(hijo.nodeType ? hijo : document.createTextNode(String(hijo)))
  }
  return el
}

function vaciar(el) { el.replaceChildren() }

let temporizadorAviso = null
function avisar(texto, tipo = 'error') {
  const el = $('aviso')
  clearTimeout(temporizadorAviso)
  if (!texto) { el.hidden = true; return }
  el.textContent = texto
  el.className = tipo === 'info' ? 'aviso info' : 'aviso'
  el.hidden = false
  temporizadorAviso = setTimeout(() => { el.hidden = true }, 9000)
}

async function enviar(mensaje) {
  let r
  try {
    r = await ext.runtime.sendMessage(mensaje)
  } catch (err) {
    throw new Error(err?.message || 'No se pudo hablar con el servicio de fondo de Lince.')
  }
  if (!r) throw new Error('El servicio de fondo de Lince no respondió.')
  if (!r.ok) { const e = new Error(r.error); e.codigo = r.codigo; throw e }
  return r.data
}

function acortar(url, max = 60) {
  try {
    const u = new URL(url)
    const t = u.host + u.pathname + (u.search ? '?…' : '')
    return t.length > max ? t.slice(0, max - 1) + '…' : t
  } catch { return url.slice(0, max) }
}

const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic']

/** «20 oct»; con el año si no es el actual («20 oct 2025»). */
function fechaCorta(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const base = `${d.getDate()} ${MESES[d.getMonth()]}`
  return d.getFullYear() === new Date().getFullYear() ? base : `${base} ${d.getFullYear()}`
}

const esWeb = (url) => /^https?:\/\//i.test(url ?? '')

// --- cabecera y estado del servidor -----------------------------------------------------------

function pintarEstado() {
  const pastilla = $('estado')
  const s = estado.servidor
  pastilla.title = ''
  if (!s) { pastilla.className = 'pastilla pastilla-gris'; pastilla.textContent = 'Conectando…'; return }
  if (!s.conectado) {
    pastilla.className = 'pastilla pastilla-gris'
    pastilla.textContent = 'Modo navegador'
    pastilla.title = 'El servidor en 127.0.0.1:4321 no responde'
  } else if (s.autenticado === false) {
    pastilla.className = 'pastilla pastilla-amarilla'
    pastilla.textContent = 'Falta el token'
  } else {
    pastilla.className = 'pastilla pastilla-verde'
    pastilla.textContent = 'Servidor conectado'
  }
  $('token').hidden = !(s.conectado && s.autenticado === false)
}

const servidorListo = () => estado.servidor?.conectado && estado.servidor.autenticado !== false

async function refrescarEstado() {
  try { estado.servidor = await enviar({ type: 'estado' }) }
  catch (err) { estado.servidor = { conectado: false, error: err.message } }
  pintarEstado()
  pintarBotonAnalizar()
}

// --- analizar ------------------------------------------------------------------------------------

function pintarBotonAnalizar() {
  $('btn-analizar').hidden = !(servidorListo() && esWeb(estado.tabUrl) && !estado.analisis && $('cargando').hidden)
  const el = $('url-actual')
  el.hidden = $('btn-analizar').hidden
  el.textContent = acortar(estado.tabUrl, 70)
}

async function analizar(url, medio = null) {
  if (!servidorListo()) { avisar('El análisis necesita el servidor de Lince conectado.'); return }
  avisar('')
  vaciar($('resultado'))
  estado.analisis = null
  estado.directo = medio
  estado.urlAnalizada = url
  $('cargando').hidden = false
  $('btn-analizar').hidden = true
  $('url-actual').hidden = true
  try {
    const datos = await enviar({ type: 'analizar', url, tabId: estado.tabId, directo: !!medio, medio })
    estado.analisis = datos
    if (datos.tipo === 'lista') prepararLista()
    else prepararVideo()
  } catch (err) {
    avisar(err.message)
    $('cargando').hidden = true
    pintarBotonAnalizar()
  } finally {
    $('cargando').hidden = true
  }
  pintarResultado()
}

function prepararVideo() {
  const v = estado.analisis.video
  estado.elegida = v.rapidas?.[0]?.opcion.clave ?? v.todas?.[0]?.opcion.clave ?? null
  const subs = v.subtitulos ?? []
  const es = subs.find((s) => s.codigo === 'es' && !s.automatico) ?? subs.find((s) => /^es\b/i.test(s.codigo) && !s.automatico)
    ?? subs.find((s) => /^es\b/i.test(s.codigo))
  estado.subs = es ? es.codigo : ''
}

function prepararLista() {
  for (const k of [...cajas.keys()]) if (k.startsWith('l:')) cajas.delete(k)
  // Entradas sin miniatura propia que parecen un medio: se la pedimos al servidor.
  pedirMiniaturas(estado.analisis.entradas.filter((e) => !e.miniatura && (e.directo || parecidoAMedio(e.url))).map((e) => ({ url: e.url, cabeceras: e.cabeceras })))
  estado.analisis.marcadas = new Set(estado.analisis.entradas.flatMap((e, i) => (e.descargado ? [] : [i])))
  estado.analisis.calidad = 0
}

function pintarResultado() {
  const cont = $('resultado')
  vaciar(cont)
  const a = estado.analisis
  if (!a) return
  cont.append(a.tipo === 'lista' ? hojaLista(a) : hojaVideo(a.video))
}

function tarjetaOpcion(item) {
  const elegida = item.opcion.clave === estado.elegida
  return h('button', {
    type: 'button', class: 'opcion' + (elegida ? ' elegida' : ''),
    onclick: () => { estado.elegida = item.opcion.clave; pintarResultado() },
  },
  h('span', {}, h('span', { class: 'et' }, item.etiqueta), h('span', { class: 'tam' }, tamTexto(item.opcion.tam) || ' ')),
  h('span', { class: 'marca', 'aria-hidden': 'true' }, '✓'))
}

function hojaVideo(v) {
  const todas = v.todas ?? []
  const meta = [v.autor, duracionTexto(v.duracion), v.sitio].filter(Boolean).join(' · ')
  const subs = v.subtitulos ?? []

  return h('div', { class: 'hoja' },
    h('div', { class: 'ficha' },
      v.miniatura ? h('img', { class: 'miniatura', src: v.miniatura, alt: '', referrerpolicy: 'no-referrer' }) : null,
      h('div', { class: 'ficha-info' },
        h('div', { class: 'titulo', title: v.titulo }, v.titulo || 'Sin título'),
        h('div', { class: 'meta' }, meta))),
    pastillaDescargado(v),
    h('div', { class: 'subtitulo-seccion' }, 'Calidad'),
    h('div', { class: 'opciones' }, (v.rapidas ?? []).map(tarjetaOpcion)),
    todas.length
      ? h('details', { class: 'mas' }, h('summary', {}, 'Más formatos'), h('div', { class: 'opciones' }, todas.map(tarjetaOpcion)))
      : null,
    subs.length
      ? [
        h('div', { class: 'subtitulo-seccion' }, 'Subtítulos'),
        h('div', { class: 'fila-subs' },
          h('select', { 'aria-label': 'Subtítulos', onchange: (e) => { estado.subs = e.target.value } },
            h('option', { value: '', selected: estado.subs === '' }, 'Ninguno'),
            subs.map((s) => h('option', { value: s.codigo, selected: estado.subs === s.codigo },
              `${s.nombre || s.codigo} (${s.codigo})${s.automatico ? ' · automático' : ''}`)))),
      ]
      : null,
    h('button', { type: 'button', class: 'boton boton-principal boton-ancho', onclick: () => descargarVideo(v) },
      v.descargado && v.descargado.existe !== false ? 'Descargar de nuevo' : 'Descargar'))
}

/** «✓ Ya descargado · 20 oct» con «Mostrar» (si el archivo existe) y «Olvidar». */
function pastillaDescargado(v) {
  const d = v.descargado
  if (!d) return null
  const falta = d.existe === false
  return h('div', { class: 'ya-descargado' },
    h('span', { class: 'pastilla pastilla-verde', title: d.archivo || '' },
      `✓ Ya descargado · ${fechaCorta(d.fecha)}`,
      falta ? h('span', { class: 'ya-falta' }, ' · ya no está en el disco') : null),
    falta ? null : h('button', { type: 'button', class: 'boton boton-chico', onclick: () => mostrarHistorial(d.id) }, 'Mostrar'),
    h('button', { type: 'button', class: 'enlace', onclick: () => olvidar(v) }, 'Olvidar'))
}

async function mostrarHistorial(id) {
  try { await enviar({ type: 'historialMostrar', id }) } catch (err) { avisar(err.message) }
}

async function olvidar(v) {
  const id = v.descargado?.id
  if (id == null) return
  try {
    await enviar({ type: 'historialOlvidar', id })
    v.descargado = null
    pintarResultado()
    consultarHistorial(true)
  } catch (err) { avisar(err.message) }
}

function hojaLista(a) {
  const n = a.marcadas.size
  const ya = a.entradas.filter((e) => e.descargado).length
  const repetidos = new Map()
  for (const e of a.entradas) repetidos.set(e.titulo, (repetidos.get(e.titulo) ?? 0) + 1)
  return h('div', { class: 'hoja' },
    h('div', { class: 'titulo' }, a.titulo || 'Lista'),
    h('div', { class: 'meta' }, `${a.entradas.length} elementos` + (ya ? ` · ${ya} ya descargados` : '')),
    h('ul', { class: 'entradas' }, a.entradas.map((e, i) => {
      const duracion = e.duracion ?? infoDe(e.url).duracion
      const repetido = (repetidos.get(e.titulo) ?? 0) > 1
      return h('li', { class: 'entrada' },
        h('label', {},
          h('input', {
            type: 'checkbox', checked: a.marcadas.has(i),
            onchange: (ev) => { ev.target.checked ? a.marcadas.add(i) : a.marcadas.delete(i); pintarResultado() },
          }),
          caja('l:' + i, e.url, 'mini-chica', { imagen: e.miniatura || null, duracion: e.duracion ?? null, respaldo: false }),
          h('span', { class: 'entrada-texto' },
            h('span', { class: 't', title: e.titulo },
              e.descargado ? h('span', { class: 'tilde', title: `Ya descargado · ${fechaCorta(e.descargado.fecha)}` }, '✓') : null,
              e.titulo || e.url),
            h('span', { class: 'sub' }, [duracionTexto(duracion), repetido || !e.titulo ? finalUrl(e.url, 34) : ''].filter(Boolean).join(' · ')))))
    })),
    h('div', { class: 'subtitulo-seccion' }, 'Calidad'),
    h('select', { 'aria-label': 'Calidad', onchange: (ev) => { a.calidad = Number(ev.target.value) } },
      CALIDADES_LISTA.map((c, i) => h('option', { value: i, selected: a.calidad === i }, c.etiqueta))),
    h('button', {
      type: 'button', class: 'boton boton-principal boton-ancho', disabled: n === 0,
      onclick: () => descargarLista(a),
    }, `Descargar ${n}`))
}

function buscarOpcion(v) {
  return [...(v.rapidas ?? []), ...(v.todas ?? [])].find((o) => o.opcion.clave === estado.elegida)?.opcion
}

async function descargarVideo(v) {
  const opcion = buscarOpcion(v)
  if (!opcion) { avisar('Elige una calidad.'); return }
  const cuerpo = { type: 'descargar', url: v.url || estado.urlAnalizada, opcion, titulo: v.titulo, tabId: estado.tabId }
  if (estado.directo) { cuerpo.directo = true; cuerpo.medio = estado.directo }
  if (estado.subs) {
    const sub = (v.subtitulos ?? []).find((s) => s.codigo === estado.subs)
    cuerpo.subtitulos = { codigos: estado.subs, automaticos: !!sub?.automatico }
  }
  try {
    await enviar(cuerpo)
    avisar('Descarga en cola.', 'info')
    await refrescarDescargas()
  } catch (err) { avisar(err.message) }
}

async function descargarLista(a) {
  const opcion = CALIDADES_LISTA[a.calidad].opcion
  const elegidas = [...a.marcadas].sort((x, y) => x - y).map((i) => a.entradas[i])
  let hechas = 0
  const fallos = []
  for (const e of elegidas) {
    try {
      // Un <video> de la página (extractor genérico): el medio, con la página de Referer.
      await enviar({ type: 'descargar', url: e.url, opcion, titulo: e.titulo, tabId: estado.tabId, ...(e.directo ? { directo: true, cabeceras: e.cabeceras } : {}) })
      hechas++
    } catch (err) { fallos.push(err.message) }
  }
  if (fallos.length) avisar(`Se pusieron ${hechas} en cola; ${fallos.length} fallaron: ${fallos[0]}`)
  else avisar(`${hechas} descargas en cola.`, 'info')
  await refrescarDescargas()
}

// --- miniaturas ---------------------------------------------------------------------------------------

const MAX_PARALELAS = 3
const RE_MEDIO = /\.(mp4|webm|m3u8|mpd|mkv|mov|m4v|ts|ogv|flv)(\?|#|$)/i
const RE_ANUNCIO = /\/(ads?|adv)\/|advert|banner|preroll|vast/i

const parecidoAMedio = (url) => RE_MEDIO.test(url ?? '')
const infoDe = (url) => estado.mini.get(url) ?? {}

/** ¿Parece publicidad? Con lo que se sepa: la URL, el tamaño y (cuando llega) la duración. */
function sospechoso(m, info = infoDe(m.url)) {
  if (RE_ANUNCIO.test(m.url)) return true
  if (m.tam != null && m.tam < 2 * 1024 * 1024) return true
  if (info.duracion != null && info.duracion < 60) return true
  return false
}

/** Final de la URL, que es lo que distingue dos medios del mismo sitio: «host/…/carpeta/archivo.mp4». */
function finalUrl(url, max = 52) {
  try {
    const u = new URL(url)
    const partes = u.pathname.split('/').filter(Boolean)
    const t = `${u.host}${partes.length > 2 ? '/…' : ''}/${partes.slice(-2).join('/')}`
    return t.length > max ? '…' + t.slice(-(max - 1)) : t
  } catch { return url.slice(-max) }
}

const cola = []                // { url, medio, cabeceras, sospechoso } por pedir
let pidiendo = 0
const cajas = new Map()        // clave -> { el, dur, url, img, video, datos }

/** Siguiente a pedir: primero los no sospechosos. */
function siguienteMini() {
  let i = cola.findIndex((c) => !c.sospechoso)
  if (i < 0) i = 0
  return cola.splice(i, 1)[0]
}

function bombear() {
  while (pidiendo < MAX_PARALELAS && cola.length) {
    const c = siguienteMini()
    pidiendo++
    pedirMini(c).finally(() => { pidiendo--; bombear() })
  }
}

async function pedirMini(c) {
  let dato = null
  try { dato = await enviar({ type: 'miniatura', medio: c.medio, url: c.url, cabeceras: c.cabeceras }) } catch { /* sin imagen */ }
  const previo = infoDe(c.url)
  estado.mini.set(c.url, {
    ...previo, listo: true,
    imagen: dato?.imagen ?? previo.imagen ?? null,
    duracion: dato?.duracion ?? previo.duracion ?? null,
    ancho: dato?.ancho ?? previo.ancho ?? null,
    alto: dato?.alto ?? previo.alto ?? null,
  })
  alLlegarMini(c.url)
}

/** Registra lo que hace falta pedir. Sin servidor no se pide nada: queda el respaldo del <video>. */
function pedirMiniaturas(items) {
  for (const it of items) {
    const url = it.url
    if (!url || estado.mini.has(url)) continue
    if (!servidorListo()) { estado.mini.set(url, { listo: true }); continue }
    estado.mini.set(url, { listo: false })
    cola.push({ url, medio: it.medio ?? null, cabeceras: it.medio?.cabeceras ?? it.cabeceras, sospechoso: it.medio ? sospechoso(it.medio) : false })
  }
  bombear()
}

let repintado = null
function alLlegarMini(url) {
  for (const c of cajas.values()) if (c.url === url) pintarCaja(c)
  clearTimeout(repintado)
  repintado = setTimeout(() => pintarDetectados(true), 60)   // reordenar por duración y marcar anuncios
}

/** Recuadro 16:9 con fondo, imagen o respaldo, y la duración abajo a la derecha. Se reutiliza entre repintados. */
function caja(clave, url, clase, datos) {
  let c = cajas.get(clave)
  if (!c) {
    const dur = h('span', { class: 'mini-dur', hidden: true })
    const el = h('div', { class: `mini ${clase}` }, h('span', { class: 'mini-icono', 'aria-hidden': 'true' }), dur)
    c = { el, dur, url, img: null, video: null, datos }
    cajas.set(clave, c)
  }
  c.url = url
  c.datos = datos
  pintarCaja(c)
  return c.el
}

function pintarCaja(c) {
  const { url, datos } = c
  const info = infoDe(url)
  const imagen = datos.imagen || info.imagen || null
  const texto = duracionTexto(datos.duracion ?? info.duracion ?? null)
  c.dur.hidden = !texto
  c.dur.textContent = texto

  if (imagen) {
    if (c.video) { c.video.remove(); c.video = null }
    if (!c.img) {
      const img = h('img', { alt: '', referrerpolicy: 'no-referrer' })
      img.addEventListener('error', () => { img.remove(); if (c.img === img) c.img = null; c.el.classList.remove('con-imagen') })
      c.img = img
      c.el.prepend(img)
    }
    if (c.img.getAttribute('src') !== imagen) c.img.setAttribute('src', imagen)
  } else if (c.img) { c.img.remove(); c.img = null }

  // Respaldo: sin imagen del servidor, un archivo suelto se puede mirar con <video>.
  if (!imagen && datos.respaldo && info.listo && !info.sinRespaldo && !c.video) {
    const v = h('video', { preload: 'metadata', playsinline: true })
    v.muted = true
    v.addEventListener('loadedmetadata', () => {
      const previo = { ...infoDe(url) }
      let cambio = false
      if (previo.duracion == null && Number.isFinite(v.duration) && v.duration > 0) { previo.duracion = v.duration; cambio = true }
      if (previo.ancho == null && v.videoWidth) { previo.ancho = v.videoWidth; previo.alto = v.videoHeight; cambio = true }
      if (cambio) { estado.mini.set(url, previo); alLlegarMini(url) }
    })
    v.addEventListener('error', () => {
      v.remove(); if (c.video === v) c.video = null
      c.el.classList.remove('con-imagen')
      estado.mini.set(url, { ...infoDe(url), sinRespaldo: true })
    })
    v.src = url.split('#')[0] + '#t=2'
    c.video = v
    c.el.prepend(v)
  }
  c.el.classList.toggle('con-imagen', !!(c.img || c.video))
}

// --- detectados -----------------------------------------------------------------------------------------

const ETIQUETA_TIPO = { hls: 'HLS', dash: 'DASH' }
function etiquetaMedio(m) {
  if (ETIQUETA_TIPO[m.tipo]) return ETIQUETA_TIPO[m.tipo]
  const ext = (m.url.split('?')[0].match(/\.([a-z0-9]{2,4})$/i)?.[1] ?? '').toUpperCase()
  return ext || (m.mime?.startsWith('audio/') ? 'AUDIO' : 'VIDEO')
}

/** Primero lo que no parece anuncio (por duración y luego tamaño, de mayor a menor); los sospechosos, al final. */
function ordenarMedios(medios) {
  const clave = (m) => ({ sosp: sospechoso(m), dur: infoDe(m.url).duracion ?? -1, tam: m.tam ?? -1 })
  return medios.map((m) => ({ m, k: clave(m) })).sort((a, b) =>
    (a.k.sosp - b.k.sosp) || (b.k.dur - a.k.dur) || (b.k.tam - a.k.tam)).map((x) => x.m)
}

// Plegar «Detectados»: se recuerda entre aperturas del popup (storage.local).
async function iniciarPlegado() {
  let plegado = false
  try { plegado = Boolean((await ext.storage.local.get('detectadosPlegado')).detectadosPlegado) } catch { /* sin storage */ }
  const aplicar = () => {
    $('sec-detectados').classList.toggle('plegada', plegado)
    $('plegar-detectados').setAttribute('aria-expanded', String(!plegado))
    $('plegar-detectados').title = plegado ? 'Mostrar los detectados' : 'Ocultar los detectados'
  }
  aplicar()
  $('plegar-detectados').addEventListener('click', () => {
    plegado = !plegado
    aplicar()
    Promise.resolve(ext.storage.local.set({ detectadosPlegado: plegado })).catch(() => {})
  })
}

let firmaDetectados = ''
function pintarDetectados(forzar = false) {
  const firma = JSON.stringify([servidorListo(), estado.medios.map((m) => [m.url, m.tam, m.titulo, !!estado.hist.urls[m.url]])])
  if (!forzar && firma === firmaDetectados) return
  firmaDetectados = firma
  const ul = $('detectados')
  vaciar(ul)
  $('sec-detectados').hidden = estado.medios.length === 0
  $('n-detectados').textContent = estado.medios.length ? `(${estado.medios.length})` : ''
  const ordenados = ordenarMedios(estado.medios)
  pedirMiniaturas(ordenados.map((medio) => ({ url: medio.url, medio })))
  const vivas = new Set()
  for (const m of ordenados) {
    const info = infoDe(m.url)
    const sosp = sospechoso(m, info)
    const dim = info.ancho && info.alto ? `${info.ancho}×${info.alto}` : ''
    const meta = [dim, tamTexto(m.tam)].filter(Boolean).join(' · ')
    vivas.add('d:' + m.url)
    ul.append(h('li', { class: 'item item-medio' + (sosp ? ' sospechoso' : '') },
      caja('d:' + m.url, m.url, 'mini-grande', { respaldo: m.tipo === 'archivo' }),
      h('div', { class: 'item-cuerpo' },
        h('div', { class: 'item-cab' },
          h('span', { class: 'insignia' }, etiquetaMedio(m)),
          estado.hist.urls[m.url]
            ? h('span', { class: 'pastilla-descargado', title: `Ya descargado · ${fechaCorta(estado.hist.urls[m.url].fecha)}` }, '✓ Descargado')
            : null,
          sosp ? h('span', { class: 'pastilla-anuncio', title: 'Parece publicidad por la URL, el tamaño o la duración' }, '¿anuncio?') : null),
        h('div', { class: 'item-titulo', title: m.titulo }, m.titulo || acortar(m.url, 40)),
        meta ? h('div', { class: 'meta' }, meta) : null,
        h('div', { class: 'item-url', title: m.url }, finalUrl(m.url)),
        h('div', { class: 'acciones' },
          servidorListo()
            ? h('button', { type: 'button', class: 'boton boton-texto boton-chico', onclick: () => analizar(m.url, m) }, 'Analizar')
            : null,
          h('button', { type: 'button', class: 'boton boton-chico', onclick: () => bajarMedio(m) }, 'Bajar')))))
  }
  for (const k of [...cajas.keys()]) if (k.startsWith('d:') && !vivas.has(k)) cajas.delete(k)
}

async function bajarMedio(m) {
  try {
    const r = await enviar({ type: 'descargarMedio', medio: m, tabId: estado.tabId })
    avisar(r.modo === 'servidor' ? 'Descarga en cola en el servidor.' : 'Descargando desde el navegador.', 'info')
    await refrescarDescargas()
  } catch (err) { avisar(err.message) }
}

async function refrescarMedios() {
  if (estado.tabId < 0) return
  try { estado.medios = (await enviar({ type: 'medios', tabId: estado.tabId })).medios ?? [] } catch { estado.medios = [] }
  pintarDetectados()
  consultarHistorial()
}

// --- historial («ya descargado») --------------------------------------------------------------

let firmaHistorial = ''
let secHistorial = 0

/** Una sola llamada con las URLs de los medios y la página; solo se repite si cambia el conjunto (o con `forzar`). */
async function consultarHistorial(forzar = false) {
  const urls = [...new Set(estado.medios.map((m) => m.url))].sort()
  const pagina = esWeb(estado.tabUrl) ? estado.tabUrl : ''
  const listo = !!servidorListo()
  const firma = JSON.stringify([listo, pagina, urls])
  if (!forzar && firma === firmaHistorial) return
  firmaHistorial = firma
  const mia = ++secHistorial
  let r = { pagina: null, urls: {} }
  if (listo && (pagina || urls.length)) {
    try { r = await enviar({ type: 'historial', urls, pagina }) } catch { /* sin historial */ }
  }
  if (mia !== secHistorial) return   // llegó una consulta más nueva
  estado.hist = { pagina: r?.pagina ?? null, urls: r?.urls ?? {} }
  pintarAvisoPagina()
  pintarDetectados()
}

function pintarAvisoPagina() {
  const el = $('aviso-pagina')
  const p = estado.hist.pagina
  vaciar(el)
  el.hidden = !p
  if (!p) return
  el.append(
    h('span', { class: 'aviso-pagina-texto' },
      `✓ Ya descargaste de esta página: ${p.titulo || 'un video'} · ${fechaCorta(p.fecha)}`,
      p.existe === false ? h('span', { class: 'ya-falta' }, ' · ya no está en el disco') : null),
    // append() escribe «null» si se le pasa null: por eso la lista vacía.
    ...(p.existe === false ? [] : [h('button', { type: 'button', class: 'boton boton-chico', onclick: () => mostrarHistorial(p.id) }, 'Mostrar')]))
}

// --- descargas --------------------------------------------------------------------------------------------

function pintarDescargas() {
  const ul = $('descargas')
  vaciar(ul)
  $('sec-descargas').hidden = estado.descargas.length === 0
  $('limpiar').hidden = !estado.descargas.some((d) => !EN_CURSO.includes(d.estado))
  for (const d of estado.descargas) {
    const enCurso = EN_CURSO.includes(d.estado)
    const p = d.progreso ?? {}
    const pct = p.porcentaje != null ? Math.max(0, Math.min(100, p.porcentaje)) : null
    const nav = String(d.id).startsWith('n')

    let derecha = ''
    if (d.estado === 'lista') derecha = h('span', { class: 'ok' }, 'Lista')
    else if (d.estado === 'error') derecha = h('span', { class: 'mal' }, 'Error')
    else if (d.estado === 'cancelada') derecha = 'Cancelada'
    else if (d.estado === 'procesando') derecha = 'Procesando…'
    else if (d.estado === 'pendiente') derecha = 'En espera'
    else derecha = [velocidadTexto(p.velocidad), p.eta != null ? `faltan ${etaTexto(p.eta)}` : ''].filter(Boolean).join(' · ')

    ul.append(h('li', { class: 'item' },
      h('div', { class: 'item-cab' },
        h('span', { class: 'item-titulo', title: d.titulo }, d.titulo || acortar(d.url, 40)),
        nav ? h('span', { class: 'origen' }, 'navegador') : null,
        enCurso ? null : h('button', {
          type: 'button', class: 'quitar', title: 'Quitar de la lista (el archivo se queda)',
          'aria-label': 'Quitar de la lista', onclick: () => quitar(d.id),
        }, '×')),
      enCurso || d.estado === 'lista'
        ? h('div', { class: 'barra' + (enCurso && pct == null ? ' indeterminada' : '') },
          h('i', { style: `width:${d.estado === 'lista' ? 100 : pct ?? 0}%` }))
        : null,
      h('div', { class: 'estado-linea' },
        h('span', {}, d.estado === 'error' ? (d.error || 'Falló la descarga') : [pct != null && enCurso ? `${Math.round(pct)} %` : '', tamTexto(p.total)].filter(Boolean).join(' · ')),
        h('span', {}, derecha)),
      (enCurso || (d.estado === 'lista' && !nav) || (FALLIDA.includes(d.estado) && !nav))
        ? h('div', { class: 'acciones' },
          enCurso ? h('button', { type: 'button', class: 'boton boton-texto boton-chico', onclick: () => cancelar(d.id) }, 'Cancelar') : null,
          d.estado === 'lista' && !nav ? h('button', { type: 'button', class: 'boton boton-chico', onclick: () => mostrar(d.id) }, 'Mostrar') : null,
          FALLIDA.includes(d.estado) && !nav ? h('button', { type: 'button', class: 'boton boton-chico', onclick: () => reintentar(d.id) }, 'Reintentar') : null)
        : null))
  }
}

async function reintentar(id) {
  try { await enviar({ type: 'reintentar', id }); await refrescarDescargas() } catch (err) { avisar(err.message) }
}

async function cancelar(id) {
  try { await enviar({ type: 'cancelar', id }); await refrescarDescargas() } catch (err) { avisar(err.message) }
}

async function quitar(id) {
  // Se va de la vista al instante; si el servidor no lo quita, vuelve en el próximo refresco.
  estado.descargas = estado.descargas.filter((d) => d.id !== id)
  pintarDescargas()
  try { await enviar({ type: 'quitar', id }) } catch (err) { avisar(err.message) }
  await refrescarDescargas()
}

async function limpiarTerminadas() {
  estado.descargas = estado.descargas.filter((d) => EN_CURSO.includes(d.estado))
  pintarDescargas()
  try { await enviar({ type: 'limpiar' }) } catch (err) { avisar(err.message) }
  await refrescarDescargas()
}

async function mostrar(id) {
  try { await enviar({ type: 'mostrar', id }) } catch (err) { avisar(err.message) }
}

const estadosPrevios = new Map()   // id -> estado, para notar el paso a «lista»

async function refrescarDescargas() {
  let terminoAlguna = false
  try {
    const r = await enviar({ type: 'descargas' })
    estado.descargas = r.descargas ?? []
    for (const d of estado.descargas) {
      if (d.estado === 'lista' && !String(d.id).startsWith('n') && EN_CURSO.includes(estadosPrevios.get(d.id))) terminoAlguna = true
      estadosPrevios.set(d.id, d.estado)
    }
  } catch { /* se queda la lista anterior */ }
  pintarDescargas()
  if (terminoAlguna) consultarHistorial(true)
}

/** Cada 1 s mientras algo baja; cada 4 s si no. Se reprograma solo. */
async function ciclo() {
  await Promise.all([refrescarDescargas(), refrescarMedios()])
  const hayEnCurso = estado.descargas.some((d) => EN_CURSO.includes(d.estado))
  setTimeout(ciclo, hayEnCurso ? 1000 : 4000)
}

// --- arranque -----------------------------------------------------------------------------------------------

async function iniciar() {
  $('form-token').addEventListener('submit', async (e) => {
    e.preventDefault()
    const valor = $('campo-token').value.trim()
    if (!valor) return
    await guardarToken(valor)
    $('campo-token').value = ''
    await refrescarEstado()
    if (estado.servidor?.autenticado === false) avisar('El servidor rechazó ese token.')
    else avisar('Token guardado.', 'info')
  })
  $('btn-analizar').addEventListener('click', () => analizar(estado.tabUrl))
  $('limpiar').addEventListener('click', limpiarTerminadas)
  $('puente').checked = Boolean((await ext.storage.local.get('puente')).puente)
  $('puente').addEventListener('change', (e) => ext.storage.local.set({ puente: e.target.checked }))
  iniciarPlegado()

  const params = new URLSearchParams(location.search)
  let pendiente = null
  try { pendiente = (await ext.storage.session.get('pendiente')).pendiente ?? null } catch { /* sin session */ }
  if (pendiente) { try { await ext.storage.session.remove('pendiente') } catch { /* nada */ } }

  const urlPedida = params.get('url') || pendiente?.url || ''
  const tabPedida = params.get('tab') ?? pendiente?.tabId
  if (tabPedida != null && Number(tabPedida) >= 0) {
    try {
      const t = await ext.tabs.get(Number(tabPedida))
      estado.tabId = t.id; estado.tabUrl = t.url ?? ''
    } catch { /* la pestaña ya no existe */ }
  }
  if (estado.tabId < 0) {
    try {
      const [t] = await ext.tabs.query({ active: true, currentWindow: true })
      if (t) { estado.tabId = t.id; estado.tabUrl = t.url ?? '' }
    } catch { /* sin pestañas */ }
  }

  await refrescarEstado()
  pintarBotonAnalizar()
  ciclo()

  if (urlPedida) analizar(urlPedida)
  else if (servidorListo() && esWeb(estado.tabUrl)) analizar(estado.tabUrl)
}

iniciar()
