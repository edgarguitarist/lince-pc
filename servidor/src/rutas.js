/**
 * Lince: descargas de cualquier sitio con yt-dlp (contrato en extension/CONTRATO.md).
 *
 * Estas rutas lanzan procesos, así que van cerradas: token en `X-Lince-Token` y,
 * si la petición trae Origin, solo la extensión o el propio servidor. Sin eso
 * cualquier página web que abras podría pedirle descargas a localhost:4321.
 */
import { Hono } from 'hono'
import { spawn } from 'child_process'
import { timingSafeEqual } from 'crypto'
import { BIN, CARPETA, TOKEN, VERSION, versionYtdlp } from './config.js'
import { ErrorLince, analizar, limpiarCabeceras, validarUrl } from './ytdlp.js'
import { encolar, listar, obtener, pedirCancelacion, quitar, reintentar } from './cola.js'
import { miniatura } from './miniatura.js'
import { anotar, consultar, olvidar, porId } from './historial.js'

const router = new Hono()

function tokenValido(c) {
  const dado = Buffer.from(c.req.header('X-Lince-Token') ?? '')
  const bueno = Buffer.from(TOKEN)
  return dado.length === bueno.length && timingSafeEqual(dado, bueno)
}

function origenPermitido(c) {
  const origen = c.req.header('Origin')
  if (!origen) return true   // curl, la extensión en algunos contextos
  if (/^(chrome|moz|ms-browser)-extension:\/\//.test(origen)) return true
  try { return new URL(origen).host === c.req.header('Host') } catch { return false }
}

router.use('/v2/lince/*', async (c, next) => {
  if (c.req.method === 'OPTIONS') return next()
  if (!origenPermitido(c)) return c.json({ error: 'Origen no permitido.' }, 403)
  if (c.req.path !== '/v2/lince/estado' && !tokenValido(c)) return c.json({ error: 'token' }, 401)
  return next()
})

const fallo = (c, e) => {
  if (e instanceof ErrorLince) return c.json({ error: e.message }, e.status)
  console.error('[lince]', e)
  return c.json({ error: e.message ?? String(e) }, 500)
}

async function cuerpo(c) {
  try { return await c.req.json() } catch { throw new ErrorLince('El cuerpo no es JSON.', 400) }
}

router.get('/v2/lince/estado', async (c) => c.json({
  ok: true,
  version: VERSION,
  autenticado: tokenValido(c),
  // Como mucho 1,5 s: la extensión corta a los 2,5 s y daría el servidor por caído.
  ytdlp: await Promise.race([versionYtdlp(), new Promise(r => setTimeout(r, 1500, null))]),
  aria2c: Boolean(BIN.aria2c),
  ffmpeg: Boolean(BIN.ffmpeg),
  carpeta: tokenValido(c) ? CARPETA : null,
}))

router.post('/v2/lince/analizar', async (c) => {
  try {
    const { url, cookies, cabeceras } = await cuerpo(c)
    return c.json(anotar(await analizar({ url, cookies, cabeceras }), url))
  } catch (e) { return fallo(c, e) }
})

router.post('/v2/lince/descargar', async (c) => {
  try {
    const b = await cuerpo(c)
    const opcion = b.opcion && typeof b.opcion === 'object' ? b.opcion : { clave: 'v:0', tipo: 'video', alto: 0 }
    const id = encolar({
      url: validarUrl(b.url),
      opcion: {
        clave: String(opcion.clave ?? ''),
        tipo: opcion.tipo === 'audio' ? 'audio' : 'video',
        alto: Number.isInteger(opcion.alto) ? opcion.alto : 0,
        formato: opcion.formato === 'm4a' ? 'm4a' : (opcion.tipo === 'audio' ? 'mp3' : undefined),
        tam: Number.isFinite(opcion.tam) ? opcion.tam : null,
      },
      titulo: typeof b.titulo === 'string' ? b.titulo.slice(0, 300) : null,
      subtitulos: b.subtitulos && typeof b.subtitulos === 'object'
        ? { codigos: String(b.subtitulos.codigos ?? ''), automaticos: Boolean(b.subtitulos.automaticos) }
        : null,
      directo: Boolean(b.directo),
      pagina: typeof b.pagina === 'string' && /^https?:\/\//.test(b.pagina) ? b.pagina.slice(0, 4000) : null,
      cookies: Array.isArray(b.cookies) ? b.cookies.slice(0, 300) : null,
      cabeceras: limpiarCabeceras(b.cabeceras),
    })
    return c.json({ id })
  } catch (e) { return fallo(c, e) }
})

router.post('/v2/lince/miniatura', async (c) => {
  try {
    const { url, cabeceras } = await cuerpo(c)
    return c.json(await miniatura({ url, cabeceras }))
  } catch (e) { return fallo(c, e) }
})

// ── Historial («ya lo descargué») ───────────────────────────────────────────

router.post('/v2/lince/historial/consultar', async (c) => {
  try {
    const { urls, pagina } = await cuerpo(c)
    return c.json(consultar({ urls: Array.isArray(urls) ? urls : [], pagina: typeof pagina === 'string' ? pagina : null }))
  } catch (e) { return fallo(c, e) }
})

router.post('/v2/lince/historial/:id/mostrar', (c) => {
  const h = porId(Number(c.req.param('id')))
  if (!h?.existe) return c.json({ error: 'El archivo ya no está en el disco.' }, 404)
  spawn('explorer.exe', [`/select,"${h.archivo}"`], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' }).unref()
  return c.json({ ok: true })
})

router.delete('/v2/lince/historial/:id', (c) => {
  return olvidar(Number(c.req.param('id'))) ? c.json({ ok: true }) : c.json({ error: 'No está en el historial.' }, 404)
})

router.get('/v2/lince/descargas', (c) => {
  return c.json({ descargas: listar(Number(c.req.query('limit')) || 30) })
})

// Limpiar la lista: los archivos se quedan donde están.
router.post('/v2/lince/descargas/limpiar', (c) => c.json({ quitadas: quitar() }))

router.delete('/v2/lince/descargas/:id', (c) => {
  const n = quitar(Number(c.req.param('id')))
  return n ? c.json({ ok: true }) : c.json({ error: 'Esa descarga no existe o sigue en curso.' }, 409)
})

router.get('/v2/lince/descargas/:id', (c) => {
  const d = obtener(Number(c.req.param('id')))
  return d ? c.json(d) : c.json({ error: 'No existe esa descarga.' }, 404)
})

router.post('/v2/lince/descargas/:id/cancelar', (c) => {
  const ok = pedirCancelacion(Number(c.req.param('id')))
  return ok ? c.json({ ok: true }) : c.json({ error: 'Esa descarga ya terminó.' }, 409)
})

router.post('/v2/lince/descargas/:id/reintentar', (c) => {
  return reintentar(Number(c.req.param('id'))) ? c.json({ ok: true }) : c.json({ error: 'Solo se reintenta una descarga con error o cancelada.' }, 409)
})

router.post('/v2/lince/descargas/:id/mostrar', (c) => {
  const d = obtener(Number(c.req.param('id')))
  if (!d?.archivo) return c.json({ error: 'Esa descarga no tiene archivo.' }, 404)
  // La ruta sale de la base (la escribió el worker), no de la petición.
  spawn('explorer.exe', [`/select,"${d.archivo}"`], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' }).unref()
  return c.json({ ok: true })
})

export default router
