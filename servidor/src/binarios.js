/**
 * Al arrancar, baja a %LOCALAPPDATA%\Lince\bin lo que falte: yt-dlp, ffmpeg y
 * aria2c, de sus releases oficiales en GitHub. yt-dlp se actualiza solo una vez
 * al día (los sitios cambian y un yt-dlp viejo deja de funcionar).
 */
import { execFile } from 'child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs'
import path from 'path'
import { BIN, CARPETA_BIN, olvidarVersion } from './config.js'

const FUENTES = {
  ytdlp: { url: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe', exe: 'yt-dlp.exe' },
  ffmpeg: { url: 'https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip', exe: 'ffmpeg.exe', extra: ['ffprobe.exe'] },
  aria2c: { url: 'https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0-win-64bit-build1.zip', exe: 'aria2c.exe' },
}

const correr = (bin, args) => new Promise((resolve, reject) =>
  execFile(bin, args, { windowsHide: true, timeout: 600_000 }, (e, out) => (e ? reject(e) : resolve(out))))

/** Busca `nombre` en un árbol (los zips traen carpetas con la versión en el nombre). */
function hallar(dir, nombre) {
  for (const f of readdirSync(dir)) {
    const p = path.join(dir, f)
    if (f.toLowerCase() === nombre) return p
    if (statSync(p).isDirectory()) { const r = hallar(p, nombre); if (r) return r }
  }
  return null
}

async function bajar(clave) {
  const { url, exe, extra = [] } = FUENTES[clave]
  console.log(`[lince] bajando ${exe}…`)
  const r = await fetch(url, { redirect: 'follow' })
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`)
  const datos = Buffer.from(await r.arrayBuffer())
  const destino = path.join(CARPETA_BIN, exe)
  if (url.endsWith('.exe')) { writeFileSync(destino, datos); return destino }

  const tmp = path.join(CARPETA_BIN, `_${clave}`)
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(tmp, { recursive: true })
  const zip = path.join(tmp, 'a.zip')
  writeFileSync(zip, datos)
  await correr('tar.exe', ['-xf', zip, '-C', tmp])   // tar de Windows 10+ abre zips
  for (const n of [exe, ...extra]) {
    const p = hallar(tmp, n)
    if (!p) throw new Error(`${n} no está en ${url}`)
    copyFileSync(p, path.join(CARPETA_BIN, n))
  }
  rmSync(tmp, { recursive: true, force: true })
  return destino
}

export async function asegurarBinarios() {
  mkdirSync(CARPETA_BIN, { recursive: true })
  for (const clave of Object.keys(FUENTES)) {
    if (BIN[clave]) continue
    try { BIN[clave] = await bajar(clave) }
    catch (e) { console.error(`[lince] no pude bajar ${FUENTES[clave].exe}: ${e.message}`) }
  }
  olvidarVersion()
  actualizarYtdlp()
}

function actualizarYtdlp() {
  // Solo el que bajó Lince: uno instalado con pip o winget se actualiza por su lado.
  const propio = path.join(CARPETA_BIN, 'yt-dlp.exe')
  const marca = path.join(CARPETA_BIN, 'yt-dlp.actualizado')
  if (BIN.ytdlp !== propio) return
  if (existsSync(marca) && Date.now() - statSync(marca).mtimeMs < 86400_000) return
  correr(propio, ['-U'])
    .then(() => { writeFileSync(marca, ''); olvidarVersion() })
    .catch(e => console.error(`[lince] yt-dlp -U falló: ${e.message}`))
}
