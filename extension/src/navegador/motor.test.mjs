// Pruebas del motor con un servidor HTTP local. Ejecutar: node --test extension/src/navegador/motor.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { descargarMedio, crearProgreso, analizarM3u8, sanear, Cancelada, ErrorLince, MB } from './motor.js';

const RAIZ_TMP = path.join(process.env.LOCALAPPDATA ?? os.tmpdir(), 'Temp', 'claude', 'lince-motor');
let tmp;
let servidor;
let base;

// ───────── almacén de Node (en lugar de OPFS) ─────────
function crearAlmacenNode(dir) {
  const creados = [];
  return {
    creados,
    async crear(nombre) {
      const ruta = path.join(dir, `${crypto.randomUUID()}-${nombre}`);
      const fh = await fs.open(ruta, 'w+');
      let cerrado = false;
      const a = {
        ruta,
        escribir: async (pos, datos) => { await fh.write(datos, 0, datos.length, pos); },
        cerrar: async () => { if (!cerrado) { cerrado = true; await fh.close(); } },
        abortar: async () => { if (!cerrado) { cerrado = true; await fh.close(); } await fs.rm(ruta, { force: true }); },
        url: async () => ruta,
        borrar: async () => { await fs.rm(ruta, { force: true }); },
      };
      creados.push(a);
      return a;
    },
  };
}

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// ───────── contenido de prueba ─────────
const ARCHIVO = crypto.randomBytes(40 * MB);
const PEQUENO = crypto.randomBytes(3 * MB);
const SEG_TS = Array.from({ length: 30 }, (_, i) => Buffer.concat([Buffer.from([0x47, i]), crypto.randomBytes(188 * 20 + (i % 7) * 13)]));
const SEG_BAJA = Array.from({ length: 5 }, () => crypto.randomBytes(500));
const CLAVE = crypto.randomBytes(16);
const IV_EXPLICITO = crypto.randomBytes(16);
const INIT_MP4 = crypto.randomBytes(777);
const SEG_FMP4 = Array.from({ length: 12 }, () => crypto.randomBytes(30000 + Math.floor(Math.random() * 5000)));
const SECUENCIA_INICIAL = 5;

function cifrar(datos, iv) {
  const c = crypto.createCipheriv('aes-128-cbc', CLAVE, iv);
  return Buffer.concat([c.update(datos), c.final()]);
}
const ivDeSecuencia = (n) => { const b = Buffer.alloc(16); b.writeBigUInt64BE(BigInt(n), 8); return b; };

const SEG_AES_SEQ = SEG_FMP4.slice(0, 6).map((d, i) => cifrar(d, ivDeSecuencia(SECUENCIA_INICIAL + i)));
const SEG_AES_IV = SEG_FMP4.slice(6).map((d) => cifrar(d, IV_EXPLICITO));

// ───────── servidor ─────────
const estado = {
  simultaneas: 0, maxSimultaneas: 0, total: 0,
  cabeceras: [], intentosFlaky: new Map(),
  bytesPorSegundoPorConexion: 0, // 0 = sin límite
  retrasoSegmentosMs: 0, latenciaMs: 0,
};

function enviar(res, buf, { rangos = true, status = 200, extra = {} } = {}) {
  res.writeHead(status, { 'Content-Length': buf.length, 'Content-Type': 'application/octet-stream', ...extra });
  const limite = estado.bytesPorSegundoPorConexion;
  if (!limite) { res.end(buf); return; }
  const pieza = 64 * 1024;
  let p = 0;
  const tic = () => {
    if (res.destroyed || res.writableEnded) return;
    res.write(buf.subarray(p, p + pieza));
    p += pieza;
    if (p >= buf.length) res.end();
    else setTimeout(tic, (pieza / limite) * 1000);
  };
  tic();
}

function servirConRango(req, res, buf, { rangos = true, flaky = false } = {}) {
  estado.simultaneas++;
  estado.total++;
  estado.maxSimultaneas = Math.max(estado.maxSimultaneas, estado.simultaneas);
  res.on('close', () => { estado.simultaneas--; });
  estado.cabeceras.push({ url: req.url, referer: req.headers.referer, origin: req.headers.origin, ua: req.headers['user-agent'], range: req.headers.range });
  if (estado.latenciaMs) return setTimeout(() => responder(req, res, buf, rangos, flaky), estado.latenciaMs);
  responder(req, res, buf, rangos, flaky);
}

function responder(req, res, buf, rangos, flaky) {
  const r = req.headers.range;
  if (!rangos || !r) {
    res.setHeader?.('Accept-Ranges', rangos ? 'bytes' : 'none');
    return enviar(res, buf);
  }
  const m = /bytes=(\d+)-(\d*)/.exec(r);
  const ini = Number(m[1]);
  const fin = Math.min(buf.length - 1, m[2] ? Number(m[2]) : buf.length - 1);
  if (flaky) {
    const k = r;
    const n = (estado.intentosFlaky.get(k) ?? 0) + 1;
    estado.intentosFlaky.set(k, n);
    if (n === 1 && ini > 0) { res.writeHead(503); res.end(); return; }
  }
  enviar(res, buf.subarray(ini, fin + 1), {
    status: 206,
    extra: { 'Content-Range': `bytes ${ini}-${fin}/${buf.length}`, 'Accept-Ranges': 'bytes' },
  });
}

function m3u8(res, texto) {
  res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
  res.end(texto);
}

function manejador(req, res) {
  const ruta = new URL(req.url, 'http://x').pathname;
  if (ruta === '/archivo.mp4') return servirConRango(req, res, ARCHIVO);
  if (ruta === '/flaky.mp4') return servirConRango(req, res, ARCHIVO, { flaky: true });
  if (ruta === '/sinrango.mp4') return servirConRango(req, res, PEQUENO, { rangos: false });
  if (ruta === '/hls/maestro.m3u8') {
    return m3u8(res, [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360', 'baja.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080', 'alta.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720', 'media.m3u8',
    ].join('\n'));
  }
  if (ruta === '/hls/baja.m3u8') {
    return m3u8(res, ['#EXTM3U', '#EXT-X-TARGETDURATION:4', ...SEG_BAJA.flatMap((_, i) => ['#EXTINF:4,', `baja${i}.ts`]), '#EXT-X-ENDLIST'].join('\n'));
  }
  if (ruta === '/hls/alta.m3u8') {
    return m3u8(res, ['#EXTM3U', '#EXT-X-TARGETDURATION:4', ...SEG_TS.flatMap((_, i) => ['#EXTINF:4,', `s/alta${i}.ts`]), '#EXT-X-ENDLIST'].join('\n'));
  }
  let m = /^\/hls\/baja(\d+)\.ts$/.exec(ruta);
  if (m) return servirConRango(req, res, SEG_BAJA[Number(m[1])], { rangos: false });
  m = /^\/hls\/s\/alta(\d+)\.ts$/.exec(ruta);
  if (m) {
    const i = Number(m[1]);
    // retrasos desiguales: los segmentos terminan desordenados
    const espera = estado.retrasoSegmentosMs ? ((i * 7919) % 11) * estado.retrasoSegmentosMs : 0;
    return setTimeout(() => servirConRango(req, res, SEG_TS[i], { rangos: false }), espera);
  }
  if (ruta === '/hls/aes.m3u8') {
    return m3u8(res, [
      '#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${SECUENCIA_INICIAL}`,
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXT-X-KEY:METHOD=AES-128,URI="clave.key"',
      ...SEG_AES_SEQ.flatMap((_, i) => ['#EXTINF:4,', `c/seq${i}.m4s`]),
      `#EXT-X-KEY:METHOD=AES-128,URI="clave.key",IV=0x${IV_EXPLICITO.toString('hex')}`,
      ...SEG_AES_IV.flatMap((_, i) => ['#EXTINF:4,', `c/iv${i}.m4s`]),
      '#EXT-X-ENDLIST',
    ].join('\n'));
  }
  if (ruta === '/hls/clave.key') return servirConRango(req, res, CLAVE, { rangos: false });
  if (ruta === '/hls/init.mp4') return servirConRango(req, res, INIT_MP4, { rangos: false });
  m = /^\/hls\/c\/seq(\d+)\.m4s$/.exec(ruta);
  if (m) return servirConRango(req, res, SEG_AES_SEQ[Number(m[1])], { rangos: false });
  m = /^\/hls\/c\/iv(\d+)\.m4s$/.exec(ruta);
  if (m) return servirConRango(req, res, SEG_AES_IV[Number(m[1])], { rangos: false });
  if (ruta === '/hls/audio.m3u8') {
    return m3u8(res, [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="es",DEFAULT=YES,URI="solo-audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,AUDIO="aud"', 'alta.m3u8',
    ].join('\n'));
  }
  if (ruta === '/hls/drm.m3u8') {
    return m3u8(res, ['#EXTM3U', '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"', '#EXTINF:4,', 's/alta0.ts', '#EXT-X-ENDLIST'].join('\n'));
  }
  if (ruta === '/hls/directo.m3u8') {
    return m3u8(res, ['#EXTM3U', '#EXTINF:4,', 's/alta0.ts'].join('\n'));
  }
  res.writeHead(404);
  res.end();
}

before(async () => {
  await fs.mkdir(RAIZ_TMP, { recursive: true });
  tmp = await fs.mkdtemp(path.join(RAIZ_TMP, 'prueba-'));
  servidor = http.createServer(manejador);
  await new Promise((ok) => servidor.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${servidor.address().port}`;
});

after(async () => {
  servidor.closeAllConnections?.();
  await new Promise((ok) => servidor.close(ok));
  await fs.rm(tmp, { recursive: true, force: true });
  try { await fs.rmdir(RAIZ_TMP); } catch { /* otra prueba lo usa o no está vacío */ }
});

function reiniciarEstado() {
  Object.assign(estado, { simultaneas: 0, maxSimultaneas: 0, total: 0, cabeceras: [], intentosFlaky: new Map(), bytesPorSegundoPorConexion: 0, retrasoSegmentosMs: 0, latenciaMs: 0 });
}

async function bajar(medio, extra = {}) {
  const almacen = crearAlmacenNode(tmp);
  const emisiones = [];
  const progreso = crearProgreso({ emitir: (d) => emisiones.push(d) });
  const ctl = new AbortController();
  const hosts = [];
  const t0 = Date.now();
  const promesa = descargarMedio({
    medio: { cabeceras: {}, ...medio }, nombre: 'prueba', fetch: globalThis.fetch, almacen, progreso, senal: ctl.signal,
    asegurarCabeceras: async (u) => { hosts.push(new URL(u).host); },
    esperaBaseMs: 20,
    ...extra,
  });
  return { almacen, emisiones, progreso, ctl, hosts, promesa, t0 };
}

const leer = (r) => fs.readFile(r.archivo.ruta);

// ───────── pruebas ─────────

test('archivo con Range: bytes idénticos y varias conexiones simultáneas', async () => {
  reiniciarEstado();
  estado.latenciaMs = 50;
  const b = await bajar({ tipo: 'archivo', url: `${base}/archivo.mp4`, tam: ARCHIVO.length }, { conexiones: 8 });
  const r = await b.promesa;
  assert.equal(r.ext, 'mp4');
  assert.equal(r.tam, ARCHIVO.length);
  assert.equal(sha(await leer(r)), sha(ARCHIVO));
  assert.ok(estado.maxSimultaneas > 1, `conexiones simultáneas: ${estado.maxSimultaneas}`);
  assert.ok(estado.maxSimultaneas <= 8, `no más de 8: ${estado.maxSimultaneas}`);
  assert.equal(b.progreso.datos('x').bajado, ARCHIVO.length);
  assert.deepEqual([...new Set(b.hosts)], [new URL(base).host]);
  console.log(`  [a] conexiones máximas simultáneas: ${estado.maxSimultaneas}`);
});

test('archivo con Range: un trozo falla una vez (503) y se reintenta', async () => {
  reiniciarEstado();
  const b = await bajar({ tipo: 'archivo', url: `${base}/flaky.mp4` }, { conexiones: 4 });
  const r = await b.promesa;
  assert.equal(sha(await leer(r)), sha(ARCHIVO));
  assert.equal(b.progreso.datos('x').bajado, ARCHIVO.length, 'los reintentos no duplican el progreso');
});

test('archivo sin Range: una sola conexión en streaming, bytes idénticos', async () => {
  reiniciarEstado();
  const b = await bajar({ tipo: 'archivo', url: `${base}/sinrango.mp4` });
  const r = await b.promesa;
  assert.equal(sha(await leer(r)), sha(PEQUENO));
  assert.equal(estado.maxSimultaneas, 1);
});

test('velocidad: 8 conexiones frente a 1 con límite por conexión', async () => {
  const resultados = {};
  for (const n of [1, 8]) {
    reiniciarEstado();
    estado.bytesPorSegundoPorConexion = 16 * MB; // el CDN limita cada conexión
    const b = await bajar({ tipo: 'archivo', url: `${base}/archivo.mp4`, tam: ARCHIVO.length }, { conexiones: n });
    const r = await b.promesa;
    const seg = (Date.now() - b.t0) / 1000;
    assert.equal(sha(await leer(r)), sha(ARCHIVO));
    resultados[n] = ARCHIVO.length / MB * 8 / seg;
    console.log(`  ${n} conexión(es): ${seg.toFixed(2)} s → ${resultados[n].toFixed(0)} Mbit/s (máx. simultáneas ${estado.maxSimultaneas})`);
  }
  assert.ok(resultados[8] > resultados[1] * 2, 'con 8 conexiones debe ser al menos el doble de rápido');
});

test('progreso: emisiones espaciadas ≥ ~500 ms y velocidad con media móvil', async () => {
  reiniciarEstado();
  estado.bytesPorSegundoPorConexion = 8 * MB;
  const b = await bajar({ tipo: 'archivo', url: `${base}/archivo.mp4`, tam: ARCHIVO.length }, { conexiones: 2 });
  await b.promesa;
  assert.ok(b.emisiones.length >= 3, `emisiones: ${b.emisiones.length}`);
  assert.ok(b.emisiones.every((e) => e.estado === 'bajando'));
  assert.ok(b.emisiones.at(-1).velocidad > 0);
  assert.ok(b.emisiones.length <= Math.ceil((Date.now() - b.t0) / 480) + 1, 'no más de una emisión cada ~500 ms');
});

test('cancelación: corta todas las conexiones y borra lo parcial', async () => {
  reiniciarEstado();
  estado.bytesPorSegundoPorConexion = 2 * MB;
  const b = await bajar({ tipo: 'archivo', url: `${base}/archivo.mp4`, tam: ARCHIVO.length }, { conexiones: 8 });
  setTimeout(() => b.ctl.abort(), 400);
  await assert.rejects(b.promesa, (e) => e instanceof Cancelada);
  await new Promise((ok) => setTimeout(ok, 200));
  assert.equal(estado.simultaneas, 0, 'el servidor ya no tiene conexiones abiertas');
  const ruta = b.almacen.creados[0].ruta;
  await assert.rejects(fs.access(ruta), 'el archivo parcial se borró');
});

test('cabeceras: se mandan por fetch cuando se pide (Node)', async () => {
  reiniciarEstado();
  const b = await bajar({
    tipo: 'archivo', url: `${base}/sinrango.mp4`,
    cabeceras: { Referer: 'https://sitio.example/pagina', Origin: 'https://sitio.example', 'User-Agent': 'UA-Lince' },
  }, { enviarCabeceras: true });
  await b.promesa;
  assert.equal(estado.cabeceras[0].referer, 'https://sitio.example/pagina');
  assert.equal(estado.cabeceras[0].ua, 'UA-Lince');
});

test('HLS maestro: elige la variante de mayor BANDWIDTH y escribe 30 segmentos en orden', async () => {
  reiniciarEstado();
  estado.retrasoSegmentosMs = 15; // llegan desordenados
  estado.latenciaMs = 40;
  const b = await bajar({ tipo: 'hls', url: `${base}/hls/maestro.m3u8` }, { conexiones: 8 });
  const r = await b.promesa;
  assert.equal(r.ext, 'ts');
  assert.equal(sha(await leer(r)), sha(Buffer.concat(SEG_TS)));
  assert.ok(estado.maxSimultaneas > 1, `segmentos en paralelo: ${estado.maxSimultaneas}`);
  console.log(`  [c] segmentos simultáneos máximos: ${estado.maxSimultaneas}`);
});

test('HLS AES-128 (IV por secuencia y IV explícito) + EXT-X-MAP: descifra y antepone el init', async () => {
  reiniciarEstado();
  const b = await bajar({ tipo: 'hls', url: `${base}/hls/aes.m3u8` }, { conexiones: 4 });
  const r = await b.promesa;
  assert.equal(r.ext, 'mp4');
  assert.equal(sha(await leer(r)), sha(Buffer.concat([INIT_MP4, ...SEG_FMP4])));
});

test('HLS: cancelar a mitad borra lo parcial', async () => {
  reiniciarEstado();
  estado.latenciaMs = 100;
  const b = await bajar({ tipo: 'hls', url: `${base}/hls/alta.m3u8` }, { conexiones: 4 });
  setTimeout(() => b.ctl.abort(), 300);
  await assert.rejects(b.promesa, (e) => e instanceof Cancelada);
  await assert.rejects(fs.access(b.almacen.creados[0].ruta));
});

test('errores claros: audio aparte, DRM, directo, DASH', async () => {
  reiniciarEstado();
  const casos = [
    [{ tipo: 'hls', url: `${base}/hls/audio.m3u8` }, /audio va aparte: usa el servidor/],
    [{ tipo: 'hls', url: `${base}/hls/drm.m3u8` }, /DRM/],
    [{ tipo: 'hls', url: `${base}/hls/directo.m3u8` }, /directo/],
    [{ tipo: 'dash', url: `${base}/x.mpd` }, /DASH necesita el servidor/],
    [{ tipo: 'archivo', url: `${base}/no-existe.mp4` }, /404/],
  ];
  for (const [medio, patron] of casos) {
    const b = await bajar(medio);
    await assert.rejects(b.promesa, (e) => e instanceof ErrorLince && patron.test(e.message), String(medio.url));
  }
});

test('analizarM3u8: BYTERANGE, claves y rutas relativas', () => {
  const l = analizarM3u8([
    '#EXTM3U', '#EXT-X-KEY:METHOD=NONE',
    '#EXTINF:4,', '#EXT-X-BYTERANGE:100@0', 'a/todo.ts',
    '#EXTINF:4,', '#EXT-X-BYTERANGE:50', 'a/todo.ts',
    '#EXT-X-ENDLIST',
  ].join('\n'), 'https://h.example/v/lista.m3u8');
  assert.equal(l.segmentos[0].url, 'https://h.example/v/a/todo.ts');
  assert.deepEqual(l.segmentos.map((s) => s.rango), [{ ini: 0, fin: 99 }, { ini: 100, fin: 149 }]);
  assert.throws(() => analizarM3u8('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="x"\n#EXTINF:1,\na.ts', 'https://h/x.m3u8'), /DRM/);
});

test('sanear: nombres de archivo seguros', () => {
  assert.equal(sanear('Mi: video/final?*'), 'Mi video final');
  assert.equal(sanear('  ..  '), 'descarga');
  assert.equal(sanear('CON'), '_CON');
  assert.ok(sanear('x'.repeat(300)).length <= 120);
});
