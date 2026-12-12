/**
 * Cómo se llama a yt-dlp: argumentos comunes, análisis (-J) y los de descarga.
 *
 * Todo va como array a spawn, sin shell. De la extensión solo llegan la URL,
 * la opción elegida y cabeceras de una lista blanca: nunca argumentos libres.
 */
import { spawn } from 'child_process'
import { writeFile, rm, mkdtemp } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import db from './db.js'
import { BIN, CONEXIONES, FRAGMENTOS } from './config.js'
import { aRespuesta } from './formatos.js'

// ── Sitios que piden impersonar a un navegador ──────────────────────────────
// Algunos revisan la huella TLS (Cloudflare y similares) y solo dejan pasar a un
// navegador real. yt-dlp lo resuelve con curl_cffi (`--impersonate`), pero
// impersonar siempre es más lento: se usa solo donde hizo falta y se recuerda,
// como hace la app Android con su plan B.

db.exec(`CREATE TABLE IF NOT EXISTS lince_sitios (
  dominio    TEXT PRIMARY KEY,
  impersonar INTEGER NOT NULL DEFAULT 0,
  visto_at   TEXT
)`)

export function dominio(url) {
  try { return new URL(url).hostname.replace(/^www\./, '') } catch { return '' }
}

export function pideImpersonar(url) {
  return Boolean(db.prepare('SELECT impersonar FROM lince_sitios WHERE dominio = ?').get(dominio(url))?.impersonar)
}

export function recordarImpersonar(url) {
  db.prepare(`INSERT INTO lince_sitios (dominio, impersonar, visto_at) VALUES (?, 1, ?)
              ON CONFLICT(dominio) DO UPDATE SET impersonar = 1, visto_at = excluded.visto_at`)
    .run(dominio(url), new Date().toISOString())
}

export const esYoutube = url => /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i.test(dominio(url))

// ── Entrada de la extensión ─────────────────────────────────────────────────

const CABECERAS_PERMITIDAS = ['Referer', 'Origin', 'User-Agent']

export function validarUrl(url) {
  let u
  try { u = new URL(String(url)) } catch { throw new ErrorLince('La URL no es válida.', 400) }
  if (!['http:', 'https:'].includes(u.protocol)) throw new ErrorLince('Solo se aceptan URLs http o https.', 400)
  return u.href
}

/** Solo las cabeceras de la lista blanca, sin saltos de línea. */
export function limpiarCabeceras(cabeceras) {
  const out = {}
  if (!cabeceras || typeof cabeceras !== 'object') return out
  for (const nombre of CABECERAS_PERMITIDAS) {
    const v = cabeceras[nombre] ?? cabeceras[nombre.toLowerCase()]
    if (typeof v === 'string' && v && !/[\r\n]/.test(v) && v.length < 2000) out[nombre] = v
  }
  return out
}

/** Las cookies de chrome.cookies, en el formato Netscape que lee yt-dlp. */
export function cookiesNetscape(cookies) {
  if (!Array.isArray(cookies) || !cookies.length) return null
  const lineas = ['# Netscape HTTP Cookie File']
  for (const c of cookies) {
    if (!c?.name || typeof c.value !== 'string' || !c.domain) continue
    if (/[\t\r\n]/.test(c.name + c.value + c.domain + (c.path ?? ''))) continue
    // hostOnly: la cookie vale solo para ese host exacto, sin el punto delante.
    const dom = c.hostOnly ? c.domain.replace(/^\./, '') : (c.domain.startsWith('.') ? c.domain : '.' + c.domain)
    lineas.push([
      dom,
      c.hostOnly ? 'FALSE' : 'TRUE',
      c.path || '/',
      c.secure ? 'TRUE' : 'FALSE',
      Math.floor(c.expirationDate ?? 0),
      c.name,
      c.value,
    ].join('\t'))
  }
  return lineas.length > 1 ? lineas.join('\n') + '\n' : null
}

export class ErrorLince extends Error {
  constructor(mensaje, status = 422) { super(mensaje); this.status = status }
}

// ── Argumentos ──────────────────────────────────────────────────────────────

/** Los que valen igual para analizar y para bajar. */
export function argsComunes({ url, cabeceras, archivoCookies, impersonar }) {
  const a = ['--no-warnings', '--no-colors', '--ignore-config', '--no-cache-dir']
  if (BIN.ffmpeg) a.push('--ffmpeg-location', BIN.ffmpeg)
  // shortcut: yt-dlp marcó bun como deprecated (issue 16766); si lo quita, bajar deno a bin/ y usar deno:<ruta>.
  a.push('--js-runtimes', `bun:${BIN.runtime}`)
  if (archivoCookies) a.push('--cookies', archivoCookies)
  for (const [k, v] of Object.entries(cabeceras ?? {})) a.push('--add-headers', `${k}:${v}`)
  if (impersonar) a.push('--impersonate', 'chrome')
  // YouTube: formatos fragmentados para que -N baje 8 trozos a la vez (aria2c
  // falla contra googlevideo; medido en la app Android).
  if (esYoutube(url)) a.push('--extractor-args', 'youtube:formats=dashy')
  return a
}

/** Selección de formato, multihilo y salida para una descarga. */
const EXT_MEDIO = /\.(mp4|webm|mkv|mov|m4v|flv|ts)$/i

/** Un título de la extensión, apto como nombre de archivo y como plantilla de yt-dlp. */
export function nombreSeguro(titulo) {
  const t = String(titulo ?? '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/[. ]+$/, '').slice(0, 120)
  return t.replace(/%/g, '%%')
}

/**
 * `directo`: la URL es un medio detectado en la red, no una página. Ahí el
 * extractor genérico saca la extensión de la URL (`remote_control.php`) y yt-dlp
 * se niega a escribir un `.php`; tampoco tiene título (sale «remote_control»).
 * Se usa el título de la pestaña y una extensión de video fija.
 *
 * `sinAria2c`: el reintento cuando aria2c falla (servidores que no aceptan
 * varias conexiones, respuestas raras): una conexión, como un navegador.
 */
export function argsDescarga({ url, opcion, subtitulos, directo = false, titulo = null, sinAria2c = false }) {
  // El id del extractor genérico es la URL entera, con su `signature=…` de
  // cientos de caracteres: sin recortarlo la ruta pasa de 260 y aria2c no
  // puede crear el archivo (error 16).
  let plantilla = '%(title).120B [%(id).30B].%(ext)s'
  const a = [
    '--no-playlist', '--no-mtime', '--newline', '--windows-filenames',
    '--embed-metadata',
    '--concurrent-fragments', String(FRAGMENTOS),
  ]
  if (directo && opcion?.tipo !== 'audio') {
    let ext = 'mp4'
    try { ext = new URL(url).pathname.match(EXT_MEDIO)?.[1]?.toLowerCase() ?? 'mp4' } catch { /* mp4 */ }
    if (ext === 'ts') ext = 'mp4'
    plantilla = `${nombreSeguro(titulo) || '%(title).120B'}.${ext}`
    a.push('--compat-options', 'allow-unsafe-ext')
  }
  a.push('-o', plantilla)

  // aria2c para HTTP directo (16 conexiones); HLS/DASH con el descargador
  // propio y fragmentos en paralelo. Ojo: nombres cortos en --downloader, con
  // `http_dash_segments` yt-dlp ignora aria2c sin avisar.
  if (BIN.aria2c && !esYoutube(url) && !sinAria2c) {
    a.push('--downloader', BIN.aria2c, '--downloader', 'dash,m3u8:native')
    // yt-dlp ya pone -x16 -s16 -k1M; esto va detrás y manda. El resumen de cada
    // segundo es de donde sale el progreso (aria2c no pinta nada sin terminal).
    a.push('--downloader-args', `aria2c:-x${CONEXIONES} -s${CONEXIONES} -k1M --summary-interval=1 --timeout=30 --connect-timeout=20 --max-tries=8 --retry-wait=3`)
  }

  const clave = String(opcion?.clave ?? '')
  if (opcion?.tipo === 'audio') {
    const formato = opcion.formato === 'm4a' ? 'm4a' : 'mp3'
    a.push('-f', formato === 'm4a' ? 'ba[ext=m4a]/ba/b' : 'ba/b', '-x', '--audio-format', formato, '--audio-quality', '0')
    a.push('--embed-thumbnail', '--convert-thumbnails', 'jpg')
  } else if (clave.startsWith('f:')) {
    const id = clave.slice(2)
    if (!/^[\w.+-]{1,60}$/.test(id)) throw new ErrorLince('Formato no válido.', 400)
    a.push('-f', `${id}+ba/${id}`, '--merge-output-format', 'mp4')
  } else {
    const alto = Number.isInteger(opcion?.alto) && opcion.alto > 0 ? opcion.alto : 0
    a.push('-f', 'bv*+ba/b')
    a.push('-S', alto ? `res:${alto},vcodec:h264,ext:mp4:m4a` : 'vcodec:h264,ext:mp4:m4a')
    a.push('--merge-output-format', 'mp4')
    const codigos = String(subtitulos?.codigos ?? '').split(',').map(s => s.trim()).filter(s => /^[\w-]{1,20}$/.test(s))
    if (codigos.length) {
      a.push(subtitulos.automaticos ? '--write-auto-subs' : '--write-subs')
      a.push('--sub-langs', codigos.join(','), '--convert-subs', 'srt', '--embed-subs')
    }
  }
  return a
}

/**
 * Solo la elección de formato (sin posproceso), para preguntarle a yt-dlp con
 * -J qué bajaría: lo usa la descarga por rangos (porRangos.js).
 */
export function selectorFormato(opcion) {
  const clave = String(opcion?.clave ?? '')
  if (opcion?.tipo === 'audio') return ['-f', opcion.formato === 'm4a' ? 'ba[ext=m4a]/ba/b' : 'ba/b']
  if (clave.startsWith('f:')) {
    const id = clave.slice(2)
    if (!/^[\w.+-]{1,60}$/.test(id)) throw new ErrorLince('Formato no válido.', 400)
    return ['-f', `${id}+ba/${id}`]
  }
  const alto = Number.isInteger(opcion?.alto) && opcion.alto > 0 ? opcion.alto : 0
  return ['-f', 'bv*+ba/b', '-S', alto ? `res:${alto},vcodec:h264,ext:mp4:m4a` : 'vcodec:h264,ext:mp4:m4a']
}

// ── Ejecutar ────────────────────────────────────────────────────────────────

/** El mensaje útil de yt-dlp, sin el prefijo ni el aviso de reportar el bug. */
export function errorLegible(stderr) {
  const lineas = String(stderr).split(/\r?\n/).filter(l => l.startsWith('ERROR:'))
  const ultima = lineas.pop()?.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, '').replace(/;?\s*please report this issue.*$/i, '').trim()
  if (!ultima) return 'yt-dlp terminó con error.'
  if (/Unsupported URL/i.test(ultima)) return 'Este sitio no está soportado por yt-dlp. Prueba con un medio detectado en la página.'
  if (/DRM/i.test(ultima)) return 'El video está protegido con DRM: no se puede bajar.'
  const negado = ultima.match(/HTTP Error (403|429|503)/i)
  if (negado) return `El sitio negó el acceso (${negado[1]}).`
  if (/Sign in|login|cookies/i.test(ultima)) return `${ultima} — inicia sesión en el sitio y vuelve a intentarlo.`
  return ultima.slice(0, 500)
}

/** Parece un bloqueo por huella TLS (lo que curl_cffi arregla). */
// Algunos sitios contestan 502/503 a lo que no parece un navegador (medido: uno
// daba 502 a yt-dlp y la lista de formatos con --impersonate).
export const pareceBloqueo = stderr => /HTTP Error (403|429|502|503)|Cloudflare|impersonat|cf-mitigated/i.test(stderr)

/**
 * Mata yt-dlp con sus hijos (el python detrás del lanzador .exe de pip, aria2c,
 * ffmpeg): kill() solo mataría al padre, y los hijos, con las tuberías aún
 * abiertas, retrasarían el 'close' hasta terminar por su cuenta.
 */
export function matarArbol(pid) {
  return new Promise(res => {
    if (!pid) return res()
    const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    k.on('close', res)
    k.on('error', res)
  })
}

export function correr(args, { timeout = 90_000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!BIN.ytdlp) return reject(new ErrorLince('No encuentro yt-dlp en esta PC.', 500))
    const p = spawn(BIN.ytdlp, args, { windowsHide: true })
    let out = '', err = ''
    p.stdout.on('data', d => { out += d })
    p.stderr.on('data', d => { err += d })
    const t = setTimeout(() => { err += '\nERROR: El análisis tardó demasiado.'; matarArbol(p.pid) }, timeout)
    p.on('error', e => { clearTimeout(t); reject(e) })
    p.on('close', code => { clearTimeout(t); resolve({ code, out, err }) })
  })
}

async function conCookies(cookies, fn) {
  const texto = cookiesNetscape(cookies)
  if (!texto) return fn(null)
  const dir = await mkdtemp(path.join(tmpdir(), 'lince-'))
  const archivo = path.join(dir, 'cookies.txt')
  await writeFile(archivo, texto)
  try { return await fn(archivo) }
  finally { await rm(dir, { recursive: true, force: true }) }
}

// ── Plan B: reproductor KVS (kt_player) ─────────────────────────────────────
// Hay sitios con ese reproductor donde el extractor genérico de yt-dlp falla
// con «Unable to extract flashvars», aunque las URLs del MP4 están en la página
// (`video_url`, `video_alt_url`, `video_alt_url2`…, cada una con su `_text` = «720p»).
// Y en sus listados responde «Unsupported URL».

const deHtml = t => t.replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

/**
 * La mejor calidad hasta 1080p (como «Alta calidad»), con la forma de una lista
 * de una entrada directa: es el camino que la extensión ya sabe bajar.
 */
// shortcut: no descifra las URLs ofuscadas (`function/0/https…`, van con license_code) ni deja elegir calidad; si un sitio las usa, portar _kvs_get_real_url de yt-dlp.
export function kvsDePagina(html, pagina) {
  const campo = k => html.match(new RegExp(`(?<![a-z_])${k}:[ \t]*'([^']*)'`))?.[1]
  const fuentes = [...html.matchAll(/\b(video_(?:alt_)?url\d*):\s*'(https?:\/\/[^']+)'/g)]
    .map(m => ({ url: m[2], alto: parseInt(campo(`${m[1]}_text`)) || 0 }))
  if (fuentes.length) return unaDirecta(html, pagina, fuentes, campo('preview_url'))
  // El `contentUrl` de los datos estructurados (JSON-LD) no se usa: en los dos
  // sitios reales donde estaba, apuntaba a un archivo que no existe (404).
  return listadoDePagina(html, pagina)
}

/** Una lista de una entrada directa con la mejor de `fuentes` ({ url, alto }) hasta 1080p. */
function unaDirecta(html, pagina, fuentes, previa = null) {
  fuentes = [...fuentes].sort((x, y) => x.alto - y.alto)
  const mejor = fuentes.filter(f => f.alto <= 1080).pop() ?? fuentes[0]
  const meta = k => html.match(new RegExp(`<meta[^>]+property="og:${k}"[^>]+content="([^"]*)"`))?.[1]
  const titulo = deHtml(meta('title') ?? html.match(/<title>([^<]*)/)?.[1] ?? '').trim()
  const miniatura = previa ?? meta('image') ?? null
  return {
    tipo: 'lista',
    titulo,
    entradas: [{
      url: mejor.url, directo: true, cabeceras: { Referer: pagina }, clave: null,
      titulo: mejor.alto ? `${titulo} (${mejor.alto}p)` : titulo,
      duracion: null,
      miniatura: /^https?:\/\//.test(miniatura ?? '') ? miniatura : null,
    }],
  }
}

/**
 * Reproductores que publican `mediaDefinition`: una lista de formatos cuya
 * `videoUrl`, si es `remote`, devuelve en JSON las calidades con su URL final.
 * Es una petición normal, la misma que hace el reproductor de la página.
 */
async function mediosRemotos(html, pagina) {
  const cruda = html.match(/mediaDefinition["']?\s*:\s*(\[[^\]]*\])/)?.[1]
  if (!cruda) return null
  try {
    const mp4 = JSON.parse(cruda).find(d => d.format === 'mp4' && /^https?:/.test(d.videoUrl ?? ''))
    if (!mp4) return null
    const calidades = !mp4.remote ? [mp4] : await (await fetch(mp4.videoUrl, {
      headers: { Referer: pagina, 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20_000),
    })).json()
    const fuentes = calidades.filter(c => /^https?:/.test(c.videoUrl ?? '')).map(c => ({ url: c.videoUrl, alto: parseInt(c.quality) || 0 }))
    return fuentes.length ? unaDirecta(html, pagina, fuentes) : null
  } catch { return null }
}

/**
 * Los agregadores no alojan videos: cada tarjeta es un enlace de salida
 * (`/out/?l=<base64>`) con la URL del otro sitio dentro, como texto de
 * MessagePack (un byte o dos de longitud y la cadena). Se lee de ahí, sin
 * seguir la redirección: una petición menos por video.
 */
export function destinoDeSalida(u) {
  for (const v of u.searchParams.values()) {
    if (v.length < 40 || !/^[\w+/=-]+$/.test(v)) continue
    const b = Buffer.from(v, 'base64')
    const i = b.indexOf('http')
    if (i < 1) continue
    const largo = b[i - 2] === 0xd9 ? b[i - 1]
      : b[i - 3] === 0xda ? b.readUInt16BE(i - 2)
        : (b[i - 1] & 0xe0) === 0xa0 ? b[i - 1] & 0x1f : 0
    const destino = b.subarray(i, i + largo).toString('utf8')
    if (/^https?:\/\/\S+$/.test(destino)) return destino
  }
  return null
}

/**
 * Un listado (canal, categoría): las tarjetas son enlaces con su miniatura
 * dentro, a `/videos/<nombre>/` del mismo sitio o de salida hacia otro. Cada
 * entrada es la página del video; al bajarla, descarga.js vuelve por aquí a
 * buscar su MP4 si hace falta.
 */
function listadoDePagina(html, pagina) {
  const entradas = new Map()
  // Las miniaturas en `data:` pesan cientos de KB y no dejan ver el resto de la etiqueta.
  const limpio = html.replace(/data:image\/[^"']{50,}/g, '')
  for (const m of limpio.matchAll(/<a\b[^>]*\bhref="([^"]+)"[^>]*>(?:\s*<(?!\/?a\b)[^>]*>)*?\s*(<img\b[^>]*>)/g)) {
    let u
    try { u = new URL(deHtml(m[1]), pagina) } catch { continue }
    const propio = u.origin === new URL(pagina).origin && /\/videos?\/(\d+\/)?[^/]+\/?$/.test(u.pathname)
    const destino = destinoDeSalida(u) ?? (propio ? u.href : null)
    if (!destino || destino === pagina || entradas.has(destino)) continue
    const attr = (k, etiqueta = m[2]) => etiqueta.match(new RegExp(`\\s${k}="([^"]*)"`))?.[1]
    const miniatura = deHtml(attr('data-original') ?? attr('data-src') ?? attr('src') ?? '')
    entradas.set(destino, {
      url: destino, directo: false, cabeceras: null, clave: null,
      titulo: deHtml(attr('alt') || attr('title', m[0]) || '').trim() || decodeURIComponent(new URL(destino).pathname.split('/').filter(Boolean).pop() ?? ''),
      duracion: null,
      miniatura: /^https?:\/\//.test(miniatura) ? miniatura : null,
    })
  }
  if (entradas.size < 2) return null
  return { tipo: 'lista', titulo: deHtml(html.match(/<title>([^<]*)/)?.[1] ?? '').trim() || 'Lista', entradas: [...entradas.values()] }
}

/** Las páginas que bajó yt-dlp (`--dump-pages` las imprime en base64, una por línea). */
export const paginasVolcadas = out => String(out).split(/\r?\n/)
  .filter(l => /^[A-Za-z0-9+/=]{200,}$/.test(l))
  .map(l => Buffer.from(l, 'base64').toString('utf8'))

// Dominios donde ya hizo falta el plan B: ahí se va directo a leer la página
// (una petición) en vez de probar antes con yt-dlp (dos o tres más por video).
try { db.exec('ALTER TABLE lince_sitios ADD COLUMN plan_b INTEGER NOT NULL DEFAULT 0') } catch { /* ya existe */ }
export const usaPlanB = url => Boolean(db.prepare('SELECT plan_b FROM lince_sitios WHERE dominio = ?').get(dominio(url))?.plan_b)
const recordarPlanB = url => db.prepare(`INSERT INTO lince_sitios (dominio, plan_b, visto_at) VALUES (?, 1, ?)
                                         ON CONFLICT(dominio) DO UPDATE SET plan_b = 1, visto_at = excluded.visto_at`)
  .run(dominio(url), new Date().toISOString())

/** Analiza una URL. Reintenta impersonando si parece un bloqueo, y lo recuerda. */
export async function analizar({ url, cookies, cabeceras }) {
  url = validarUrl(url)
  cabeceras = limpiarCabeceras(cabeceras)
  return conCookies(cookies, async (archivoCookies) => {
    const intentar = (impersonar, conCookies = true) => correr([
      ...argsComunes({ url, cabeceras, archivoCookies: conCookies ? archivoCookies : null, impersonar }),
      '-J', '--flat-playlist', '--no-playlist', '--', url,
    ])

    const porPagina = async (impersonar) => {
      const v = await correr([
        ...argsComunes({ url, cabeceras, archivoCookies, impersonar }),
        '--dump-pages', '--simulate', '--no-playlist', '--', url,
      ])
      for (const html of paginasVolcadas(v.out)) {
        const kvs = kvsDePagina(html, url) ?? await mediosRemotos(html, url)
        if (!kvs) continue
        if (impersonar) recordarImpersonar(url)
        recordarPlanB(url)
        return kvs
      }
      // Bloqueado por ráfaga: probar además con yt-dlp solo alargaría el bloqueo.
      if (usaPlanB(url) && pareceBloqueo(v.err)) throw new ErrorLince(errorLegible(v.err))
      return null
    }

    let impersonar = pideImpersonar(url)
    if (usaPlanB(url)) {
      const kvs = await porPagina(impersonar)
      if (kvs) return kvs
    }
    let r = await intentar(impersonar)
    if (r.code !== 0 && !impersonar && pareceBloqueo(r.err)) {
      impersonar = true
      r = await intentar(true)
      if (r.code === 0) recordarImpersonar(url)
    }
    // Hay sitios que atan la sesión al navegador que la abrió: con sus cookies y
    // otra huella, su extractor responde «Authorization failed» (medido; sin
    // cookies va bien). Se reintenta sin ellas.
    if (r.code !== 0 && archivoCookies) {
      const sin = await intentar(impersonar, false)
      if (sin.code === 0) r = sin
    }
    if (r.code !== 0 && /flashvars|Unsupported URL/i.test(r.err)) {
      const kvs = await porPagina(impersonar)
      if (kvs) return kvs
    }
    if (r.code !== 0) throw new ErrorLince(errorLegible(r.err))

    let info
    try { info = JSON.parse(r.out) } catch { throw new ErrorLince('yt-dlp devolvió algo que no se entiende.') }
    return aRespuesta(info, url)
  })
}
