/**
 * Utilidades compartidas por el service worker y el popup.
 * Módulo ES. `ext` es `browser` en Firefox y `chrome` en Chrome/Edge (ambos devuelven promesas en MV3).
 */

export const ext = globalThis.browser ?? globalThis.chrome

export const SERVIDOR = 'http://127.0.0.1:4321'

/** Error con un código para que el popup distinga «falta el token» de «no hay servidor». */
export class ErrorApi extends Error {
  constructor(mensaje, codigo = 'api', estado = 0) {
    super(mensaje)
    this.codigo = codigo
    this.estado = estado
  }
}

export async function leerToken() {
  try {
    const { token } = await ext.storage.local.get('token')
    return (token ?? '').trim()
  } catch {
    return ''
  }
}

export async function guardarToken(token) {
  await ext.storage.local.set({ token: String(token ?? '').trim() })
}

/** Una petición al servidor. `ms` es el tiempo máximo; pasado eso se aborta con un mensaje legible. */
async function pedir(metodo, ruta, { cuerpo, ms = 10_000 } = {}) {
  const control = new AbortController()
  const temporizador = setTimeout(() => control.abort(), ms)
  const token = await leerToken()
  const cabeceras = { 'X-Lince-Token': token }
  if (cuerpo !== undefined) cabeceras['Content-Type'] = 'application/json'

  let res
  try {
    res = await fetch(SERVIDOR + ruta, {
      method: metodo,
      headers: cabeceras,
      body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
      signal: control.signal,
    })
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new ErrorApi(`El servidor tardó más de ${Math.round(ms / 1000)} s en responder.`, 'tiempo')
    }
    throw new ErrorApi('No se pudo conectar con el servidor de Lince (127.0.0.1:4321).', 'red')
  } finally {
    clearTimeout(temporizador)
  }

  let datos = null
  try { datos = await res.json() } catch { /* cuerpo vacío o no JSON */ }

  if (!res.ok) {
    if (res.status === 401 || datos?.error === 'token') {
      throw new ErrorApi(
        token
          ? 'El servidor rechazó el token. Copia el que muestra la ventana de lince.exe.'
          : 'Falta el token del servidor.',
        'token', 401,
      )
    }
    if (res.status === 403) {
      throw new ErrorApi('El servidor rechazó el origen de la petición.', 'origen', 403)
    }
    throw new ErrorApi(datos?.error || `El servidor respondió ${res.status}.`, 'api', res.status)
  }
  return datos
}

export const api = {
  estado: () => pedir('GET', '/v2/lince/estado', { ms: 2500 }),
  analizar: (cuerpo) => pedir('POST', '/v2/lince/analizar', { cuerpo, ms: 90_000 }),
  descargar: (cuerpo) => pedir('POST', '/v2/lince/descargar', { cuerpo, ms: 20_000 }),
  miniatura: ({ url, cabeceras }) =>
    pedir('POST', '/v2/lince/miniatura', { cuerpo: { url, ...(cabeceras ? { cabeceras } : {}) }, ms: 20_000 }),
  descargas: (limit = 30) =>
    pedir('GET', `/v2/lince/descargas?limit=${encodeURIComponent(limit)}`, { ms: 5000 }),
  cancelar: (id) => pedir('POST', `/v2/lince/descargas/${encodeURIComponent(id)}/cancelar`, { ms: 8000 }),
  reintentar: (id) => pedir('POST', `/v2/lince/descargas/${encodeURIComponent(id)}/reintentar`, { ms: 8000 }),
  mostrar: (id) => pedir('POST', `/v2/lince/descargas/${encodeURIComponent(id)}/mostrar`, { ms: 8000 }),
  // Quitar de la lista (no borra el archivo)
  quitar: (id) => pedir('DELETE', `/v2/lince/descargas/${encodeURIComponent(id)}`, { ms: 8000 }),
  limpiar: () => pedir('POST', '/v2/lince/descargas/limpiar', { ms: 8000 }),
  // Historial de lo ya descargado (sobrevive a «Limpiar terminadas»)
  historialConsultar: ({ urls, pagina }) =>
    pedir('POST', '/v2/lince/historial/consultar', { cuerpo: { urls: urls ?? [], ...(pagina ? { pagina } : {}) }, ms: 8000 }),
  historialMostrar: (id) => pedir('POST', `/v2/lince/historial/${encodeURIComponent(id)}/mostrar`, { ms: 8000 }),
  historialOlvidar: (id) => pedir('DELETE', `/v2/lince/historial/${encodeURIComponent(id)}`, { ms: 8000 }),
}

/** 1536 → «1,5 KB». Sin dato → cadena vacía. */
export function tamTexto(bytes) {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return ''
  const unidades = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = bytes
  while (v >= 1024 && i < unidades.length - 1) { v /= 1024; i++ }
  const texto = v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)
  return `${texto.replace('.', ',')} ${unidades[i]}`
}

/** 3725 → «1:02:05»; 75 → «1:15». */
export function duracionTexto(segundos) {
  if (segundos == null || !Number.isFinite(segundos) || segundos < 0) return ''
  const t = Math.round(segundos)
  const h = Math.floor(t / 3600)
  const m = Math.floor((t % 3600) / 60)
  const s = t % 60
  const dos = (n) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${dos(m)}:${dos(s)}` : `${m}:${dos(s)}`
}

export function velocidadTexto(bytesPorSegundo) {
  const t = tamTexto(bytesPorSegundo)
  return t ? `${t}/s` : ''
}

/** 90 → «1 min 30 s». */
export function etaTexto(segundos) {
  if (segundos == null || !Number.isFinite(segundos) || segundos < 0) return ''
  const t = Math.round(segundos)
  if (t < 60) return `${t} s`
  if (t < 3600) return `${Math.floor(t / 60)} min ${t % 60} s`
  return `${Math.floor(t / 3600)} h ${Math.floor((t % 3600) / 60)} min`
}
