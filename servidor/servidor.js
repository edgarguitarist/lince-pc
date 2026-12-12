/**
 * Lince para PC: servidor local de descargas para la extensión.
 * Escucha solo en 127.0.0.1; la cola corre en este mismo proceso.
 */
// yt-dlp usa este ejecutable como runtime JS (desafío de YouTube): compilado
// con `bun build --compile`, esta variable hace que se comporte como `bun`.
process.env.BUN_BE_BUN = '1'

import { Hono } from 'hono'
import { ARCHIVO_TOKEN, BIN, CARPETA, CONCURRENCIA, PUERTO, TOKEN, VERSION } from './src/config.js'
import { asegurarBinarios } from './src/binarios.js'
import { claimNextJob, completeJob, failJob, pruneOldJobs, recoverStuckJobs, setJobProgress } from './src/jobs.js'
import { TIPO } from './src/cola.js'
import { bajarLince } from './src/descarga.js'
import rutas from './src/rutas.js'

const app = new Hono()
app.use('*', async (c, next) => {
  await next()
  c.header('Access-Control-Allow-Origin', '*')
  c.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
  c.header('Access-Control-Allow-Headers', 'Content-Type, X-Lince-Token')
})
app.options('*', c => c.body(null, 204))
app.route('/', rutas)

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function carril(n) {
  while (true) {
    const job = claimNextJob(TIPO)
    if (!job) { await sleep(1000); continue }
    try {
      const payload = JSON.parse(job.payload || '{}')
      completeJob(job.id, await bajarLince(payload, job, { ponerProgreso: p => setJobProgress(job.id, p) }))
      console.log(`[lince:${n}] ✓ #${job.id}`)
    } catch (e) {
      failJob(job.id, e)
      console.error(`[lince:${n}] ✗ #${job.id}: ${e.message}`)
    }
  }
}

try {
  Bun.serve({ hostname: '127.0.0.1', port: PUERTO, fetch: app.fetch, idleTimeout: 255 })
} catch (e) {
  console.error(`No pude abrir el puerto ${PUERTO}: ¿Lince ya está abierto? (${e.message})`)
  process.exit(1)
}

console.log(`Lince ${VERSION} — http://127.0.0.1:${PUERTO}`)
console.log(`Descargas en: ${CARPETA}`)
console.log(`Token para la extensión: ${TOKEN}   (guardado en ${ARCHIVO_TOKEN})`)

await asegurarBinarios()
console.log(`yt-dlp: ${BIN.ytdlp ?? 'FALTA'}\nffmpeg: ${BIN.ffmpeg ?? 'FALTA'}\naria2c: ${BIN.aria2c ?? 'FALTA'}`)

const recuperadas = recoverStuckJobs()
if (recuperadas) console.log(`[lince] ${recuperadas} descarga(s) a medias se retoman.`)
pruneOldJobs()
for (let i = 1; i <= CONCURRENCIA; i++) carril(i)
console.log('Listo. Deja esta ventana abierta mientras descargas.')
