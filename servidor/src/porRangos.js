/**
 * Descarga multihilo para sitios que piden hacerse pasar por Chrome.
 *
 * Esos sitios filtran por huella TLS también en su CDN: aria2c no pasa (código
 * 22) y yt-dlp con --impersonate pasa, pero a una sola conexión (medido: 0,6-3
 * MB/s con un MP4 de 526 MB). Aquí yt-dlp solo decide qué bajar (-J con el
 * mismo selector de formato) y cada parte —video y audio— la baja rangos.py con
 * curl_cffi: N rangos a la vez sin perder la huella. Después ffmpeg las une.
 *
 * Solo para formatos HTTP directos: HLS y DASH ya van en paralelo con el
 * descargador de yt-dlp (8 fragmentos a la vez). Devuelve null cuando no aplica
 * y quien llama sigue por el camino de siempre.
 */
import { spawn } from 'child_process'
import { writeFileSync } from 'fs'
import { rename, rm } from 'fs/promises'
import path from 'path'
import { BIN, CONEXIONES } from './config.js'
import { DATOS } from './rutas-datos.js'
import codigo from './rangos.py' with { type: 'text' }
import { argsComunes, correr, matarArbol, nombreSeguro, selectorFormato } from './ytdlp.js'

// Va incrustado en lince.exe: se escribe a la carpeta de datos para que Python lo lea.
const SCRIPT = path.join(DATOS, 'rangos.py')
let escrito = false

export function disponible() {
  if (!BIN.python || !BIN.ffmpeg) return false
  if (!escrito) { writeFileSync(SCRIPT, codigo); escrito = true }
  return true
}

const num = s => { const n = Number(s); return Number.isFinite(n) && n >= 0 ? n : null }

/** Corre un proceso leyendo stdout por líneas; lo mata si `cancelada()` se vuelve true. */
function proceso(bin, args, { onLinea = () => {}, cancelada = () => false } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { windowsHide: true })
    let resto = '', err = '', parado = false
    p.stdout.on('data', (d) => {
      const lineas = (resto + d).split(/\r?\n/)
      resto = lineas.pop()
      for (const l of lineas) if (l) onLinea(l)
    })
    p.stderr.on('data', (d) => { err = (err + d).slice(-20000) })
    const vigia = setInterval(async () => {
      if (!parado && cancelada()) { parado = true; await matarArbol(p.pid) }
    }, 700)
    p.on('error', (e) => { clearInterval(vigia); reject(e) })
    p.on('close', (code) => {
      clearInterval(vigia)
      if (resto) onLinea(resto)
      resolve({ code, err, cancelada: parado })
    })
  })
}

const ultimoError = err => String(err).split(/\r?\n/).filter(l => l.startsWith('ERROR')).pop()?.replace(/^ERROR:\s*/, '') ?? 'falló'

/**
 * `ctx`: { url, opcion, payload, tmp, archivoCookies, cabeceras, progreso(bajado, total, velocidad),
 *          procesando(), cancelada() }. Devuelve { meta } o null si no aplica.
 * Lanza Error('Cancelada') si se canceló y otros errores si algo falló a mitad.
 */
export async function bajarPorRangos(ctx) {
  const { url, opcion, payload, tmp, archivoCookies, cabeceras } = ctx
  // Los subtítulos los pide e incrusta yt-dlp: ese caso va por el camino de siempre.
  if (payload.subtitulos?.codigos) return null

  const r = await correr([
    ...argsComunes({ url, cabeceras, archivoCookies, impersonar: true }),
    ...selectorFormato(opcion),
    '-J', '--no-playlist', '--', url,
  ])
  if (r.code !== 0) return null
  let info
  try { info = JSON.parse(r.out) } catch { return null }
  const partes = info.requested_formats ?? [info]
  if (!partes.every(f => /^https?$/.test(f.protocol ?? '') && /^https?:\/\//.test(f.url ?? ''))) return null

  // ── Bajar cada parte ──────────────────────────────────────────────────────
  const estado = partes.map(f => ({ bajado: 0, total: f.filesize ?? f.filesize_approx ?? null }))
  const avisar = (velocidad) => {
    const bajado = estado.reduce((s, e) => s + e.bajado, 0)
    const total = estado.every(e => e.total) ? estado.reduce((s, e) => s + e.total, 0) : null
    ctx.progreso(bajado, total, velocidad)
  }

  const archivos = []
  for (const [i, f] of partes.entries()) {
    const destino = path.join(tmp, `parte${i}.${f.ext || 'bin'}`)
    const args = [SCRIPT, '--url', f.url, '--out', destino, '--conexiones', String(CONEXIONES), '--impersonate', 'chrome']
    // Las cabeceras que yt-dlp usaría para ese formato (Referer, Origin…), menos
    // el User-Agent: lo pone curl_cffi, coherente con la huella de Chrome.
    for (const [k, v] of Object.entries(f.http_headers ?? info.http_headers ?? {})) {
      if (/^user-agent$/i.test(k) || /[\r\n]/.test(String(v))) continue
      args.push('--header', `${k}: ${v}`)
    }
    if (archivoCookies) args.push('--cookies', archivoCookies)

    const res = await proceso(BIN.python, args, {
      cancelada: ctx.cancelada,
      onLinea: (l) => {
        const m = l.match(/^RANGOS\|(\d+)\|(\d*)\|(\d*(?:\.\d+)?)/)
        if (!m) return
        estado[i].bajado = Number(m[1])
        if (m[2]) estado[i].total = Number(m[2])
        avisar(num(m[3]))
      },
    })
    if (res.cancelada) throw new Error('Cancelada')
    if (res.code !== 0) throw new Error(`rangos.py: ${ultimoError(res.err)}`)
    archivos.push(destino)
  }

  // ── Unir / convertir ──────────────────────────────────────────────────────
  ctx.procesando()
  const base = payload.directo && nombreSeguro(payload.titulo)
    ? nombreSeguro(payload.titulo).replace(/%%/g, '%')
    : `${nombreSeguro(info.title || 'video').replace(/%%/g, '%')} [${String(info.id ?? '').slice(0, 30).replace(/[<>:"/\\|?*]/g, '')}]`

  let final
  const ff = (args) => proceso(BIN.ffmpeg, ['-hide_banner', '-nostdin', '-y', ...args], { cancelada: ctx.cancelada })
  const meta = ['-metadata', `title=${info.title ?? ''}`]
  if (opcion?.tipo === 'audio') {
    const fmt = opcion.formato === 'm4a' ? 'm4a' : 'mp3'
    final = path.join(tmp, `${base}.${fmt}`)
    const codec = fmt === 'mp3' ? ['-c:a', 'libmp3lame', '-q:a', '0']
      : (/\.m4a$/i.test(archivos[0]) ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k'])
    const res = await ff(['-i', archivos[0], '-vn', ...codec, ...meta, final])
    if (res.cancelada) throw new Error('Cancelada')
    if (res.code !== 0) throw new Error('ffmpeg no pudo convertir el audio.')
  } else if (archivos.length > 1) {
    final = path.join(tmp, `${base}.mp4`)
    const res = await ff(['-i', archivos[0], '-i', archivos[1], '-map', '0:v:0', '-map', '1:a:0',
      '-c', 'copy', '-movflags', '+faststart', ...meta, final])
    if (res.cancelada) throw new Error('Cancelada')
    if (res.code !== 0) throw new Error('ffmpeg no pudo unir video y audio.')
  } else {
    // Un medio directo servido por un script (`remote_control.php`) trae esa
    // extensión: se nombra como hace argsDescarga, por la URL pedida o mp4.
    const ext = payload.directo
      ? (url.split(/[?#]/)[0].match(/\.(mp4|webm|mkv|mov|m4v|flv)\/?$/i)?.[1]?.toLowerCase() ?? 'mp4')
      : (partes[0].ext || 'mp4')
    final = path.join(tmp, `${base}.${ext}`)
    await rename(archivos[0], final)
  }
  for (const a of archivos) if (a !== final) await rm(a, { force: true })

  return {
    meta: {
      extractor_key: info.extractor_key, extractor: info.extractor, id: info.id,
      webpage_url: info.webpage_url, url: partes[0].url, title: info.title,
    },
  }
}
