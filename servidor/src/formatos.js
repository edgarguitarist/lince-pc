/**
 * Del JSON de `yt-dlp -J` a lo que muestra la hoja de la extensión.
 *
 * Es la misma lógica de la app Android (Modelo.kt): dos opciones rápidas
 * —hasta 480p y la mejor hasta 1080p— y «más formatos» con todas las alturas
 * más MP3 y M4A. A igual altura se prefiere MP4/M4A, y el tamaño estimado de
 * un video sin audio suma el mejor audio suelto, que es lo que bajará `-S`.
 */
import { claveId } from './historial.js'

const tieneVideo = f => f.vcodec !== 'none' && (f.vcodec != null || f.height != null)
const tieneAudio = f => f.acodec !== 'none'
const soloAudio = f => f.vcodec === 'none' && tieneAudio(f)
const prefMp4 = f => (f.ext === 'mp4' || f.ext === 'm4a') ? 1 : 0
const tamDe = f => f.filesize ?? f.filesize_approx ?? null

function mejorPor(lista, ...claves) {
  let mejor = null
  for (const f of lista) {
    if (!mejor) { mejor = f; continue }
    for (const k of claves) {
      const a = k(f), b = k(mejor)
      if (a > b) { mejor = f; break }
      if (a < b) break
    }
  }
  return mejor
}

function alturas(formatos) {
  return [...new Set(formatos.filter(tieneVideo).map(f => f.height).filter(h => h > 0))].sort((a, b) => a - b)
}

function mejorAudio(formatos) {
  return mejorPor(formatos.filter(soloAudio), prefMp4, f => tamDe(f) ?? 0)
}

function tamVideo(formatos, alto) {
  const v = mejorPor(formatos.filter(f => tieneVideo(f) && f.height === alto), prefMp4, f => tamDe(f) ?? 0)
  const tv = v && tamDe(v)
  if (!tv) return null
  return tieneAudio(v) ? tv : tv + (tamDe(mejorAudio(formatos) ?? {}) ?? 0)
}

const opVideo = (alto, tam) => ({ clave: `v:${alto}`, tipo: 'video', alto, tam: tam ?? null })
const opAudio = (formato, tam) => ({ clave: `a:${formato}`, tipo: 'audio', formato, tam: tam ?? null })

export function opcionesRapidas(formatos) {
  const hs = alturas(formatos)
  if (!hs.length) return [{ etiqueta: 'Mejor calidad', opcion: opVideo(0, null) }]
  const rapido = hs.filter(h => h <= 480).pop() ?? hs[0]
  const alta = hs.filter(h => h <= 1080).pop() ?? hs[hs.length - 1]
  const out = [{ etiqueta: `Rápido (${rapido}p)`, opcion: opVideo(rapido, tamVideo(formatos, rapido)) }]
  if (alta !== rapido) out.push({ etiqueta: `Alta calidad (${alta}p)`, opcion: opVideo(alta, tamVideo(formatos, alta)) })
  return out
}

export function todasLasOpciones(formatos) {
  const tamA = tamDe(mejorAudio(formatos) ?? {})
  const hayAudio = formatos.some(tieneAudio)
  return [
    ...alturas(formatos).reverse().map(h => ({ etiqueta: `${h}p`, opcion: opVideo(h, tamVideo(formatos, h)) })),
    ...(hayAudio ? [
      { etiqueta: 'MP3 (audio)', opcion: opAudio('mp3', tamA) },
      { etiqueta: 'M4A (audio)', opcion: opAudio('m4a', tamA) },
    ] : []),
  ]
}

function subtitulos(info) {
  const out = []
  const nombre = (lista, codigo) => lista?.find(s => s.name)?.name ?? codigo
  for (const [codigo, lista] of Object.entries(info.subtitles ?? {})) {
    if (codigo === 'live_chat') continue
    out.push({ codigo, nombre: nombre(lista, codigo), automatico: false })
  }
  // Automáticos: YouTube ofrece cientos de traducciones; solo los útiles.
  const utiles = new Set(['es', 'en', info.language].filter(Boolean))
  for (const [codigo, lista] of Object.entries(info.automatic_captions ?? {})) {
    const base = codigo.replace(/-orig$/, '')
    if (!utiles.has(base) && !codigo.endsWith('-orig')) continue
    if (out.some(s => s.codigo === codigo)) continue
    out.push({ codigo, nombre: nombre(lista, codigo), automatico: true })
  }
  return out
}

/** `info` es el JSON de yt-dlp; `url` la pedida. */
export function aRespuesta(info, url) {
  if (info._type === 'playlist' || info._type === 'multi_video') {
    return {
      tipo: 'lista',
      titulo: info.title ?? 'Lista',
      entradas: (info.entries ?? []).filter(Boolean).map(e => {
        // El extractor genérico, en una página con varios <video>, da cada uno
        // como entrada con `url` = el medio y `webpage_url` = la página: hay que
        // bajar `url` (con la página de Referer), o todas bajarían la página.
        const directo = /^https?:\/\//.test(e.url ?? '') && e.webpage_url && e.url !== e.webpage_url
        return {
        url: directo ? e.url : (e.webpage_url ?? e.url),
        directo: Boolean(directo),
        cabeceras: directo ? { Referer: e.http_headers?.Referer ?? e.webpage_url } : null,
        clave: claveId(e.ie_key ?? e.extractor_key, e.id),
        titulo: e.title ?? e.id ?? '',
        duracion: e.duration ?? null,
        miniatura: e.thumbnail ?? e.thumbnails?.at(-1)?.url ?? null,
      }}).filter(e => /^https?:\/\//.test(e.url ?? '')),
    }
  }

  // Un video de un solo formato (MP4 directo) no trae `formats`: es él mismo.
  const crudos = info.formats?.length ? info.formats : [info]
  const formatos = crudos.filter(f => f.format_id != null && f.protocol !== 'mhtml')

  return {
    tipo: 'video',
    video: {
      url: info.webpage_url ?? url,
      clave: claveId(info.extractor_key ?? info.extractor, info.id),
      titulo: info.title ?? '',
      miniatura: info.thumbnail ?? null,
      duracion: info.duration ?? null,
      autor: info.uploader ?? info.channel ?? null,
      sitio: info.extractor_key ?? info.extractor ?? null,
      formatos: formatos.map(f => ({
        id: String(f.format_id),
        ext: f.ext ?? null,
        alto: f.height ?? null,
        vcodec: f.vcodec ?? null,
        acodec: f.acodec ?? null,
        tam: tamDe(f),
        protocolo: f.protocol ?? null,
      })),
      subtitulos: subtitulos(info),
      rapidas: opcionesRapidas(formatos),
      todas: todasLasOpciones(formatos),
    },
  }
}
