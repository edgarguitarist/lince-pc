/**
 * Configuración de Lince: carpeta de destino, token y dónde están los binarios.
 * Todo se puede cambiar con variables de entorno (ver README).
 */
import { execFile, execFileSync } from 'child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { randomBytes } from 'crypto'
import os from 'os'
import path from 'path'
import { DATOS } from './rutas-datos.js'

export const VERSION = '1.1.0'
export const PUERTO = parseInt(process.env.LINCE_PORT, 10) || 4321

export const CARPETA = process.env.LINCE_FOLDER || path.join(os.homedir(), 'Downloads', 'Lince')

/** Descargas a la vez (cada una ya abre 8-16 conexiones). */
export const CONCURRENCIA = Math.min(4, Math.max(1, parseInt(process.env.LINCE_CONCURRENCY, 10) || 2))

/** Conexiones por archivo (aria2c) y fragmentos a la vez (HLS/DASH). */
export const CONEXIONES = Math.min(16, Math.max(1, parseInt(process.env.LINCE_CONNECTIONS, 10) || 16))
export const FRAGMENTOS = Math.min(16, Math.max(1, parseInt(process.env.LINCE_FRAGMENTS, 10) || 8))

// ── Token ───────────────────────────────────────────────────────────────────
// De LINCE_TOKEN o de token.txt en la carpeta de datos. Se genera la primera
// vez y se pega una sola vez en la extensión.

mkdirSync(DATOS, { recursive: true })
export const ARCHIVO_TOKEN = path.join(DATOS, 'token.txt')

function cargarToken() {
  if (process.env.LINCE_TOKEN) return process.env.LINCE_TOKEN.trim()
  try {
    const t = readFileSync(ARCHIVO_TOKEN, 'utf8').trim()
    if (t) return t
  } catch { /* no existe: se crea */ }
  const nuevo = randomBytes(24).toString('base64url')
  writeFileSync(ARCHIVO_TOKEN, nuevo + '\n')
  return nuevo
}

export const TOKEN = cargarToken()

// ── Binarios ────────────────────────────────────────────────────────────────
// Variable de entorno, luego la carpeta bin de Lince (donde binarios.js baja lo
// que falte) y luego el PATH.

export const CARPETA_BIN = path.join(DATOS, 'bin')

function donde(nombre) {
  try {
    const salida = execFileSync('where.exe', [nombre], { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
    return salida.split(/\r?\n/).map(s => s.trim()).find(Boolean) || null
  } catch {
    return null
  }
}

export function buscar(nombre, variable) {
  for (const c of [process.env[variable], path.join(CARPETA_BIN, `${nombre}.exe`)]) if (c && existsSync(c)) return c
  return donde(nombre)
}

export const BIN = {
  ytdlp: buscar('yt-dlp', 'LINCE_YTDLP'),
  aria2c: buscar('aria2c', 'LINCE_ARIA2C'),
  ffmpeg: buscar('ffmpeg', 'LINCE_FFMPEG'),
  // Opcional: un Python con curl_cffi para la descarga multihilo de sitios que
  // piden hacerse pasar por Chrome (rangos.py). Sin él, esos sitios bajan con
  // yt-dlp a una conexión.
  python: process.env.LINCE_PYTHON && existsSync(process.env.LINCE_PYTHON) ? process.env.LINCE_PYTHON : null,
  // El desafío JS de YouTube lo resuelve yt-dlp con un runtime externo: este
  // mismo ejecutable (Bun; compilado, con BUN_BE_BUN=1 se comporta como bun).
  runtime: process.execPath,
}

// Asíncrono para no congelar /estado; un fallo no se recuerda.
let _versionYtdlp = null
export function versionYtdlp() {
  _versionYtdlp ??= new Promise(resolve => {
    if (!BIN.ytdlp) return resolve(null)
    execFile(BIN.ytdlp, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 20000 },
      (err, salida) => resolve(err ? null : String(salida).trim() || null))
  }).then(v => { if (v == null) _versionYtdlp = null; return v })
  return _versionYtdlp
}
export const olvidarVersion = () => { _versionYtdlp = null }
