// bun test mcp.test.js
// Habla con el servidor MCP como lo haría Claude: lo lanza, lista sus
// herramientas y llama una. Usa un servidor de Lince de mentira (LINCE_URL).
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

test('lista las herramientas y encola solo lo nuevo, con el tope de calidad', async () => {
  const pedidos = []
  const falso = http.createServer((req, res) => {
    let cuerpo = ''
    req.on('data', d => { cuerpo += d })
    req.on('end', () => {
      pedidos.push({ ruta: req.url, token: req.headers['x-lince-token'], cuerpo: cuerpo && JSON.parse(cuerpo) })
      res.setHeader('Content-Type', 'application/json')
      if (req.url === '/v2/lince/analizar') {
        return res.end(JSON.stringify({ tipo: 'lista', titulo: 'Canal', entradas: [
          { url: 'https://sitio.test/videos/uno/', titulo: 'Uno', directo: false, descargado: null },
          { url: 'https://sitio.test/videos/dos/', titulo: 'Dos', directo: false, descargado: { id: 1 } },
        ] }))
      }
      res.end(JSON.stringify({ id: 7 }))
    })
  })
  await new Promise(r => falso.listen(0, '127.0.0.1', r))

  const cliente = new Client({ name: 'prueba', version: '0' })
  await cliente.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('./main.js', import.meta.url)), 'mcp'],
    env: { ...process.env, LINCE_URL: `http://127.0.0.1:${falso.address().port}`, LINCE_TOKEN: 'secreto' },
  }))
  try {
    const { tools } = await cliente.listTools()
    assert.deepEqual(tools.map(t => t.name).sort(), ['lince_analizar', 'lince_descargar', 'lince_progreso'])

    const r = await cliente.callTool({ name: 'lince_descargar', arguments: { url: 'https://sitio.test/canal/' } })
    assert.deepEqual(JSON.parse(r.content[0].text), { titulo: 'Canal', encoladas: [{ id: 7, titulo: 'Uno' }], saltados: ['Dos'], fallos: [] })
    const bajada = pedidos.find(p => p.ruta === '/v2/lince/descargar')
    assert.equal(bajada.token, 'secreto')
    assert.deepEqual(bajada.cuerpo.opcion, { clave: 'v:1080', tipo: 'video', alto: 1080 })

    const mal = await cliente.callTool({ name: 'lince_analizar', arguments: { url: 'no-es-url' } })
    assert.equal(mal.isError, true)
  } finally {
    await cliente.close()
    falso.close()
  }
})
