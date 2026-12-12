#!/usr/bin/env node
/**
 * Servidor MCP de Lince (`lince.exe mcp`): le da a un cliente MCP (Claude Code,
 * Claude Desktop…) herramientas para analizar y bajar con lince.exe (:4321).
 * lince.exe tiene que estar abierto aparte: este proceso solo le habla por HTTP.
 *
 * Es un proceso aparte que el cliente lanza y con el que habla por stdin/stdout
 * en JSON-RPC. Por eso aquí NO se usa console.log: stdout es el canal del
 * protocolo y una línea suelta lo rompe. Para depurar, console.error.
 *
 * No pasa por la extensión: llama a las rutas /v2/lince/* igual que ella
 * (CONTRATO.md), pero sin las cookies del navegador.
 */
import { readFileSync } from 'fs'
import path from 'path'
import { DATOS } from './src/rutas-datos.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const BASE = process.env.LINCE_URL ?? `http://127.0.0.1:${parseInt(process.env.LINCE_PORT, 10) || 4321}`
const token = () => process.env.LINCE_TOKEN ?? readFileSync(path.join(DATOS, 'token.txt'), 'utf8').trim()

async function lince(ruta, cuerpo) {
  let r
  try {
    r = await fetch(`${BASE}/v2/lince${ruta}`, {
      method: cuerpo ? 'POST' : 'GET',
      headers: { 'X-Lince-Token': token(), 'Content-Type': 'application/json' },
      body: cuerpo && JSON.stringify(cuerpo),
      signal: AbortSignal.timeout(300_000),
    })
  } catch (e) {
    throw new Error(`El servidor de Lince no responde en ${BASE} (${e.message}).`)
  }
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error === 'token' ? 'El token de Lince no es válido.' : (j.error ?? `HTTP ${r.status}`))
  return j
}

/** Un análisis (video o lista) como lista pareja de videos. */
export function videosDe(a, url) {
  return a.tipo === 'lista' ? a.entradas : [{ ...a.video, url: a.video.url || url }]
}

const tituloDe = a => (a.tipo === 'lista' ? a.titulo : a.video.titulo)
// Lo que devuelve una herramienta: bloques de contenido. Aquí, un texto con JSON.
const texto = dato => ({ content: [{ type: 'text', text: JSON.stringify(dato, null, 1) }] })

const server = new McpServer({ name: 'lince', version: '1.1.0' })

// La descripción y el esquema de cada herramienta son lo que lee el modelo para
// decidir cuándo y cómo llamarla: son parte de la interfaz, no un comentario.
server.registerTool('lince_analizar', {
  description: 'Analiza una página con Lince y dice qué videos tiene (uno o una lista), sin bajar nada. `descargado` indica los que ya se bajaron antes.',
  inputSchema: { url: z.string().url().describe('La página del video, del canal o del listado') },
}, async ({ url }) => {
  const a = await lince('/analizar', { url })
  return texto({ titulo: tituloDe(a), videos: videosDe(a, url).map(v => ({ titulo: v.titulo, url: v.directo ? url : v.url, descargado: Boolean(v.descargado) })) })
})

server.registerTool('lince_descargar', {
  description: 'Pone en la cola de Lince todos los videos de una página (o el video, si es uno), en la mejor calidad hasta `alto_max`. Devuelve los ids para seguirlos con lince_progreso. Los archivos quedan en la carpeta de descargas de Lince.',
  inputSchema: {
    url: z.string().url().describe('La página del video, del canal o del listado'),
    alto_max: z.number().int().positive().default(1080).describe('Tope de resolución en píxeles de alto'),
    solo_nuevos: z.boolean().default(true).describe('Saltar los que Lince ya bajó antes'),
  },
}, async ({ url, alto_max, solo_nuevos }) => {
  const a = await lince('/analizar', { url })
  const opcion = { clave: `v:${alto_max}`, tipo: 'video', alto: alto_max }
  const encoladas = [], saltados = [], fallos = []
  for (const v of videosDe(a, url)) {
    if (solo_nuevos && v.descargado) { saltados.push(v.titulo); continue }
    try {
      const { id } = await lince('/descargar', {
        url: v.url, opcion, titulo: v.titulo, pagina: v.directo ? url : v.url,
        ...(v.directo ? { directo: true, cabeceras: v.cabeceras } : {}),
      })
      encoladas.push({ id, titulo: v.titulo })
    } catch (e) { fallos.push({ titulo: v.titulo, error: e.message }) }
  }
  return texto({ titulo: tituloDe(a), encoladas, saltados, fallos })
})

server.registerTool('lince_progreso', {
  description: 'Estado de las descargas de Lince: pendiente, bajando (con porcentaje), lista (con la ruta del archivo) o error. Sin `ids` devuelve las 30 más recientes.',
  inputSchema: { ids: z.array(z.number().int()).optional().describe('Los ids que devolvió lince_descargar') },
}, async ({ ids }) => {
  const { descargas } = await lince(`/descargas?limit=${ids?.length ? 200 : 30}`)
  return texto(descargas.filter(d => !ids?.length || ids.includes(d.id)).map(d => ({
    id: d.id, estado: d.estado, titulo: d.titulo,
    porcentaje: d.progreso?.porcentaje ?? null, archivo: d.archivo ?? null, error: d.error ?? null,
  })))
})

await server.connect(new StdioServerTransport())
