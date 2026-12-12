// node --test src/lince/ytdlp.test.js
import test from 'node:test'
import assert from 'node:assert/strict'
import { destinoDeSalida, kvsDePagina, paginasVolcadas } from './ytdlp.js'

test('agregador: el destino sale del enlace de salida, con cadena corta o larga', () => {
  const salida = (destino) => {
    const cab = destino.length < 32 ? [0xa0 | destino.length] : destino.length < 256 ? [0xd9, destino.length] : [0xda, destino.length >> 8, destino.length & 255]
    const l = Buffer.concat([Buffer.from([0xdc, 0, 18, 28]), Buffer.from(cab), Buffer.from(destino), Buffer.from([0xcd, 8, 0x65, 0xa2, 0x74, 0x63])]).toString('base64')
    return new URL(`https://agregador.test/out/?l=${encodeURIComponent(l)}&c=2e9836cdbda8bf19&v=3`)
  }
  for (const d of ['https://a.test/v/1', 'https://otro.test/video/285358/un-nombre-largo/?utm_source=tt', `https://otro.test/v/${'x'.repeat(300)}`]) {
    assert.equal(destinoDeSalida(salida(d)), d)
  }
  assert.equal(destinoDeSalida(new URL('https://sitio.test/videos/uno/?pagina=2')), null)

  const tarjeta = d => `<a class="i" href="${salida(d).href.replace(/&/g, '&amp;')}" title="T ${d.at(-1)}"><img src="https://m.test/${d.at(-1)}.jpg"></a>`
  const r = kvsDePagina(`<title>Agregador</title>${tarjeta('https://a.test/v/1')}${tarjeta('https://b.test/video/2')}`, 'https://agregador.test/estrella/x')
  assert.deepEqual(r.entradas.map(e => [e.url, e.titulo, e.miniatura]), [
    ['https://a.test/v/1', 'T 1', 'https://m.test/1.jpg'],
    ['https://b.test/video/2', 'T 2', 'https://m.test/2.jpg'],
  ])
})

const pagina = 'https://sitio.test/videos/uno/'
const html = `<title>Sitio</title><meta property="og:title" content="Uno &amp; dos">
<meta property="og:image" content="https://sitio.test/p.jpg">
<script>var t80 = { video_id: '5',
  video_url: 'https://sitio.test/get_file/1/a/5_360p.mp4/?t=1', video_url_text: '360p',
  video_alt_url: 'https://sitio.test/get_file/1/b/5.mp4/?t=2', video_alt_url_text: '480p',
  video_alt_url2: 'https://sitio.test/get_file/1/c/5_1080p.mp4/?t=3', video_alt_url2_text: '1080p',
  video_alt_url3: 'https://sitio.test/get_file/1/d/5_2160p.mp4/?t=4', video_alt_url3_text: '2160p' };</script>`

test('KVS: la mejor calidad hasta 1080p, como entrada directa con la página de Referer', () => {
  const r = kvsDePagina(html, pagina)
  assert.equal(r.tipo, 'lista')
  assert.deepEqual(r.entradas, [{
    url: 'https://sitio.test/get_file/1/c/5_1080p.mp4/?t=3', directo: true, cabeceras: { Referer: pagina },
    clave: null, titulo: 'Uno & dos (1080p)', duracion: null, miniatura: 'https://sitio.test/p.jpg',
  }])
})

test('KVS: sin URLs legibles (listado, u ofuscadas) no inventa nada', () => {
  assert.equal(kvsDePagina('<div id="kt_player"></div>', pagina), null)
  assert.equal(kvsDePagina("video_url: 'function/0/https://sitio.test/get_file/x.mp4/'", pagina), null)
})

test('KVS: un listado da las páginas de sus videos, sin repetir ni salir del sitio', () => {
  const tarjeta = (href, alt) => `<a class="c" href="${href}"><div><img class="t" src="data:image/jpg;base64,${'A'.repeat(80)}" data-original="https://sitio.test/m.jpg?a=1&amp;b=2" alt="${alt}"></div></a>`
  const lista = `<title>Canal</title><a href="https://sitio.test/videos/">Videos</a>
    ${tarjeta('https://sitio.test/videos/uno/', 'Uno')}${tarjeta('/videos/22/dos/', 'Dos')}
    ${tarjeta('https://sitio.test/videos/uno/', 'Uno')}${tarjeta('https://otro.test/videos/tres/', 'Tres')}`
  const r = kvsDePagina(lista, 'https://sitio.test/canal/')
  assert.equal(r.titulo, 'Canal')
  assert.deepEqual(r.entradas.map(e => [e.url, e.titulo, e.directo, e.miniatura]), [
    ['https://sitio.test/videos/uno/', 'Uno', false, 'https://sitio.test/m.jpg?a=1&b=2'],
    ['https://sitio.test/videos/22/dos/', 'Dos', false, 'https://sitio.test/m.jpg?a=1&b=2'],
  ])
})

test('paginasVolcadas: solo las líneas en base64', () => {
  const b64 = Buffer.from(html).toString('base64')
  assert.deepEqual(paginasVolcadas(`[generic] Dumping request to ${pagina}\n${b64}\nERROR: x`), [html])
})
