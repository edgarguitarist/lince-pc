// Motor del «modo navegador»: lógica pura, sin chrome.*.
// Todo lo que toca el entorno llega inyectado:
//   fetch    → el fetch global (navegador o Node)
//   almacen  → dónde se escribe (OPFS en el navegador, un archivo temporal en Node)
//   asegurarCabeceras(url) → hook para que el puente prepare las reglas dNR del host
//
// Interfaz del almacén:
//   almacen.crear(nombre) → Promise<Archivo>
//   Archivo: { escribir(pos, Uint8Array), cerrar(), abortar() /* cierra y borra */,
//              url() /* Promise<string> con la URL para chrome.downloads */, borrar() }

export const MB = 1024 * 1024;

export const POR_DEFECTO = {
  conexiones: 8,
  tamTrozo: 4 * MB,       // tamaño de cada trozo de un archivo directo
  umbralRangos: 8 * MB,   // por debajo de esto no vale la pena partir
  reintentos: 3,
  esperaBaseMs: 500,      // backoff: 500, 1000, 2000…
};

export class ErrorLince extends Error {
  constructor(mensaje, { fatal = false } = {}) {
    super(mensaje);
    this.name = 'ErrorLince';
    this.fatal = fatal;
  }
}

export class Cancelada extends Error {
  constructor() {
    super('Descarga cancelada');
    this.name = 'Cancelada';
  }
}

// ───────────────────────── utilidades ─────────────────────────

export function sanear(nombre) {
  let s = String(nombre ?? '')
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|[. ]+$/g, '');
  if (s.length > 120) s = s.slice(0, 120).trim();
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = `_${s}`;
  return s || 'descarga';
}

const EXT_CONOCIDAS = new Set(['mp4', 'm4v', 'webm', 'mkv', 'mov', 'avi', 'flv', 'ts', 'mp3', 'm4a', 'aac', 'ogg', 'opus', 'wav', 'flac']);
const MIME_A_EXT = {
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/x-matroska': 'mkv', 'video/quicktime': 'mov',
  'video/mp2t': 'ts', 'video/x-flv': 'flv', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac',
  'audio/ogg': 'ogg', 'audio/webm': 'webm', 'audio/wav': 'wav', 'audio/flac': 'flac',
};

export function extensionDeMedio(medio) {
  try {
    const m = /\.([a-z0-9]{2,4})$/i.exec(new URL(medio.url).pathname);
    if (m && EXT_CONOCIDAS.has(m[1].toLowerCase())) return m[1].toLowerCase();
  } catch { /* URL rara: seguimos con el mime */ }
  const mime = String(medio.mime ?? '').split(';')[0].trim().toLowerCase();
  if (MIME_A_EXT[mime]) return MIME_A_EXT[mime];
  if (mime.startsWith('audio/')) return 'm4a';
  return 'mp4';
}

function esperar(ms, senal) {
  return new Promise((ok, no) => {
    if (senal?.aborted) return no(new Cancelada());
    const t = setTimeout(ok, ms);
    senal?.addEventListener('abort', () => { clearTimeout(t); no(new Cancelada()); }, { once: true });
  });
}

async function conReintentos(fn, ctx) {
  let ultimo;
  for (let i = 0; i <= ctx.reintentos; i++) {
    if (ctx.senal.aborted) throw new Cancelada();
    try {
      return await fn(i);
    } catch (e) {
      if (ctx.senal.aborted || e instanceof Cancelada) throw new Cancelada();
      if (e.fatal) throw e;
      ultimo = e;
      if (i < ctx.reintentos) await esperar(ctx.esperaBaseMs * 2 ** i, ctx.senal);
    }
  }
  throw ultimo;
}

async function pedir(ctx, url, { rango } = {}) {
  const cabeceras = {};
  if (ctx.enviarCabeceras) Object.assign(cabeceras, ctx.medio.cabeceras ?? {});
  if (rango) cabeceras.Range = rango;
  let r;
  try {
    r = await ctx.fetch(url, { headers: cabeceras, signal: ctx.senal, credentials: 'include', cache: 'no-store', redirect: 'follow' });
  } catch {
    if (ctx.senal.aborted) throw new Cancelada();
    let host = url;
    try { host = new URL(url).host; } catch { /* nada */ }
    throw new ErrorLince(`No se pudo conectar con ${host}`);
  }
  if (!r.ok) {
    try { await r.body?.cancel(); } catch { /* nada */ }
    const e = new ErrorLince(`El servidor respondió ${r.status}`);
    e.fatal = r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429;
    throw e;
  }
  return r;
}

async function leerPorPartes(respuesta, alLeer) {
  if (!respuesta.body) {
    const datos = new Uint8Array(await respuesta.arrayBuffer());
    if (datos.length) await alLeer(datos);
    return;
  }
  const lector = respuesta.body.getReader();
  try {
    for (;;) {
      const { done, value } = await lector.read();
      if (done) break;
      if (value?.length) await alLeer(value);
    }
  } finally {
    try { lector.releaseLock(); } catch { /* nada */ }
  }
}

async function leerCompleto(respuesta, alContar) {
  const trozos = [];
  let largo = 0;
  await leerPorPartes(respuesta, (v) => { trozos.push(v); largo += v.length; alContar?.(v.length); });
  const salida = new Uint8Array(largo);
  let p = 0;
  for (const t of trozos) { salida.set(t, p); p += t.length; }
  return salida;
}

// ───────────────────────── progreso ─────────────────────────

// Emite como mucho cada `cadaMs`; la velocidad es una media móvil de `ventanaMs`.
export function crearProgreso({ emitir, ahora = () => Date.now(), cadaMs = 500, ventanaMs = 3000 }) {
  let bajado = 0;
  let total = null;
  let ultimaEmision = 0;
  let ultimaMuestra = 0;
  let cerrado = false;
  const muestras = [{ t: ahora(), b: 0 }];

  function velocidad() {
    const t = ahora();
    while (muestras.length > 1 && t - muestras[0].t > ventanaMs) muestras.shift();
    const a = muestras[0];
    const dt = (t - a.t) / 1000;
    return dt >= 0.2 ? Math.max(0, Math.round((bajado - a.b) / dt)) : 0;
  }

  const p = {
    avanzar(n) {
      bajado = Math.max(0, bajado + n);
      const t = ahora();
      if (t - ultimaMuestra >= 100) { muestras.push({ t, b: bajado }); ultimaMuestra = t; }
      if (t - ultimaEmision >= cadaMs) p.emitirYa('bajando');
    },
    fijarTotal(t) { total = t; },
    datos(estado) { return { estado, bajado, total, velocidad: velocidad() }; },
    emitirYa(estado, extra = {}) {
      if (cerrado) return;
      ultimaEmision = ahora();
      emitir({ ...p.datos(estado), ...extra });
    },
    cerrar() { cerrado = true; },
  };
  return p;
}

// ───────────────────────── archivo directo ─────────────────────────

async function sondear(ctx, url) {
  return conReintentos(async () => {
    const r = await pedir(ctx, url, { rango: 'bytes=0-0' });
    if (r.status === 206) {
      const m = /bytes\s+\d+-\d+\/(\d+|\*)/i.exec(r.headers.get('content-range') ?? '');
      try { await r.body?.cancel(); } catch { /* nada */ }
      const total = m && m[1] !== '*' ? Number(m[1]) : null;
      return { rangos: total != null, total, respuesta: null };
    }
    const len = r.headers.get('content-length');
    const comprimido = !!r.headers.get('content-encoding');
    return { rangos: false, total: len && !comprimido ? Number(len) : null, respuesta: r };
  }, ctx);
}

async function bajarEnTrozos(ctx, archivo, total) {
  const tam = ctx.tamTrozo;
  const n = Math.ceil(total / tam);
  const ctl = new AbortController();
  const alAbortar = () => ctl.abort();
  ctx.senal.addEventListener('abort', alAbortar, { once: true });
  const sub = { ...ctx, senal: ctl.signal };
  let siguiente = 0;
  let primerError = null;

  async function bajarTrozo(i) {
    const ini = i * tam;
    const fin = Math.min(total, ini + tam) - 1;
    let pos = ini;
    await conReintentos(async () => {
      if (pos > fin) return;
      const r = await pedir(sub, ctx.medio.url, { rango: `bytes=${pos}-${fin}` });
      if (r.status !== 206) {
        try { await r.body?.cancel(); } catch { /* nada */ }
        throw new ErrorLince('El servidor dejó de aceptar descargas por rangos', { fatal: true });
      }
      const m = /bytes\s+(\d+)-/i.exec(r.headers.get('content-range') ?? '');
      if (m && Number(m[1]) !== pos) throw new ErrorLince('El servidor devolvió otro tramo del archivo');
      await leerPorPartes(r, async (datos) => {
        const resto = fin + 1 - pos;
        if (datos.length > resto) datos = datos.subarray(0, resto);
        if (!datos.length) return;
        await archivo.escribir(pos, datos);
        pos += datos.length;
        ctx.progreso.avanzar(datos.length);
      });
      if (pos <= fin) throw new ErrorLince('El trozo llegó incompleto');
    }, sub);
  }

  async function trabajador() {
    for (;;) {
      const i = siguiente++;
      if (i >= n) return;
      await bajarTrozo(i);
    }
  }

  const lanzar = () => trabajador().catch((e) => {
    primerError ??= e; // la causa real va antes que los Cancelada que provoca el abort
    ctl.abort();
    throw e;
  });

  try {
    await Promise.allSettled(Array.from({ length: Math.min(ctx.conexiones, n) }, lanzar));
  } finally {
    ctx.senal.removeEventListener('abort', alAbortar);
  }
  if (ctx.senal.aborted) throw new Cancelada();
  if (primerError) throw primerError;
}

async function bajarFlujo(ctx, archivo, sonda) {
  let primera = sonda.respuesta;
  await conReintentos(async () => {
    let esteIntento = 0;
    try {
      const r = primera ?? await pedir(ctx, ctx.medio.url);
      primera = null;
      let pos = 0;
      await leerPorPartes(r, async (datos) => {
        await archivo.escribir(pos, datos);
        pos += datos.length;
        esteIntento += datos.length;
        ctx.progreso.avanzar(datos.length);
      });
      if (sonda.total != null && pos !== sonda.total) throw new ErrorLince('El archivo llegó incompleto');
    } catch (e) {
      ctx.progreso.avanzar(-esteIntento); // el intento siguiente empieza de cero
      throw e;
    }
  }, ctx);
}

async function bajarArchivo(ctx) {
  const { medio } = ctx;
  const sonda = await sondear(ctx, medio.url);
  const total = sonda.total ?? medio.tam ?? null;
  ctx.progreso.fijarTotal(total);
  const ext = extensionDeMedio(medio);
  const archivo = ctx.archivo = await ctx.almacen.crear(`${ctx.base}.${ext}`);
  if (sonda.rangos && total > ctx.umbralRangos) {
    await bajarEnTrozos(ctx, archivo, total);
  } else {
    await bajarFlujo(ctx, archivo, sonda);
  }
  await archivo.cerrar();
  return { archivo, ext, tam: total ?? 0 };
}

// ───────────────────────── HLS ─────────────────────────

function atributos(texto) {
  const salida = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m;
  while ((m = re.exec(texto))) salida[m[1]] = m[3] !== undefined ? m[3] : m[2];
  return salida;
}

const MSG_DRM = 'Este medio está protegido con DRM y no se puede bajar desde el navegador';

function ivDeHex(hex) {
  const limpio = hex.replace(/^0x/i, '').padStart(32, '0');
  const iv = new Uint8Array(16);
  for (let i = 0; i < 16; i++) iv[i] = parseInt(limpio.substr(i * 2, 2), 16);
  return iv;
}

function ivDeSecuencia(n) {
  const iv = new Uint8Array(16);
  new DataView(iv.buffer).setBigUint64(8, BigInt(n));
  return iv;
}

// Lista maestra → { tipo:'maestro', variantes, medios }; lista de medios → { tipo:'medios', segmentos, finalizada }.
export function analizarM3u8(texto, base) {
  const lineas = texto.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lineas[0]?.startsWith('#EXTM3U')) throw new ErrorLince('La lista HLS no es válida', { fatal: true });
  const abs = (u) => new URL(u, base).href;

  if (lineas.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    const variantes = [];
    const medios = [];
    for (let i = 0; i < lineas.length; i++) {
      const l = lineas[i];
      if (l.startsWith('#EXT-X-STREAM-INF:')) {
        const a = atributos(l.slice(18));
        let j = i + 1;
        while (j < lineas.length && lineas[j].startsWith('#')) j++;
        if (j >= lineas.length) break;
        const [ancho, alto] = (a.RESOLUTION ?? '').split('x').map(Number);
        variantes.push({
          url: abs(lineas[j]),
          bandwidth: Number(a.BANDWIDTH) || Number(a['AVERAGE-BANDWIDTH']) || 0,
          area: (ancho || 0) * (alto || 0),
          audio: a.AUDIO ?? null,
        });
        i = j;
      } else if (l.startsWith('#EXT-X-MEDIA:')) {
        medios.push(atributos(l.slice(13)));
      }
    }
    return { tipo: 'maestro', variantes, medios };
  }

  const segmentos = [];
  let secuencia = 0;
  let clave = null;
  let mapa = null;
  let dur = null;
  let rango = null;
  const finPorUrl = new Map();
  let finalizada = false;

  for (const l of lineas) {
    if (!l.startsWith('#')) {
      const url = abs(l);
      let r = null;
      if (rango) {
        const ini = rango.ini ?? finPorUrl.get(url) ?? 0;
        r = { ini, fin: ini + rango.largo - 1 };
        finPorUrl.set(url, r.fin + 1);
      }
      segmentos.push({ url, dur, rango: r, secuencia: secuencia++, clave, mapa });
      dur = null;
      rango = null;
    } else if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      secuencia = Number(l.slice(22)) || 0;
    } else if (l.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      if (l.slice(21).trim() === 'VOD') finalizada = true;
    } else if (l.startsWith('#EXT-X-ENDLIST')) {
      finalizada = true;
    } else if (l.startsWith('#EXTINF:')) {
      dur = parseFloat(l.slice(8));
    } else if (l.startsWith('#EXT-X-BYTERANGE:')) {
      const [largo, ini] = l.slice(17).split('@');
      rango = { largo: Number(largo), ini: ini !== undefined ? Number(ini) : null };
    } else if (l.startsWith('#EXT-X-KEY:')) {
      const a = atributos(l.slice(11));
      const metodo = (a.METHOD ?? 'NONE').toUpperCase();
      if (metodo === 'NONE') { clave = null; continue; }
      if (metodo !== 'AES-128') throw new ErrorLince(MSG_DRM, { fatal: true });
      if (a.KEYFORMAT && a.KEYFORMAT !== 'identity') throw new ErrorLince(MSG_DRM, { fatal: true });
      if (!a.URI) throw new ErrorLince('La lista HLS cifrada no indica dónde está la clave', { fatal: true });
      clave = { uri: abs(a.URI), iv: a.IV ? ivDeHex(a.IV) : null };
    } else if (l.startsWith('#EXT-X-MAP:')) {
      const a = atributos(l.slice(11));
      let r = null;
      if (a.BYTERANGE) {
        const [largo, ini] = a.BYTERANGE.split('@');
        const i0 = Number(ini ?? 0);
        r = { ini: i0, fin: i0 + Number(largo) - 1 };
      }
      mapa = { url: abs(a.URI), rango: r, clave };
    }
  }
  return { tipo: 'medios', segmentos, finalizada };
}

function elegirVariante(maestro) {
  const v = [...maestro.variantes].sort((a, b) => (b.bandwidth - a.bandwidth) || (b.area - a.area))[0];
  if (!v) throw new ErrorLince('La lista maestra HLS no tiene variantes', { fatal: true });
  if (v.audio && maestro.medios.some((m) => m.TYPE === 'AUDIO' && m['GROUP-ID'] === v.audio && m.URI)) {
    throw new ErrorLince('El audio va aparte: usa el servidor', { fatal: true });
  }
  return v;
}

function extensionHls(lista) {
  if (lista.segmentos.some((s) => s.mapa)) return 'mp4';
  const e = /\.([a-z0-9]+)$/i.exec(new URL(lista.segmentos[0].url).pathname)?.[1]?.toLowerCase();
  if (e === 'm4s' || e === 'mp4' || e === 'cmfv') return 'mp4';
  if (e === 'cmfa') return 'm4a';
  if (e === 'aac' || e === 'mp3') return e;
  return 'ts';
}

async function bajarHls(ctx) {
  let url = ctx.medio.url;
  let lista = null;
  for (let prof = 0; prof < 3 && !lista; prof++) {
    await ctx.asegurarCabeceras?.(url);
    const texto = await conReintentos(async () => (await pedir(ctx, url)).text(), ctx);
    const analizada = analizarM3u8(texto, url);
    if (analizada.tipo === 'maestro') url = elegirVariante(analizada).url;
    else lista = analizada;
  }
  if (!lista) throw new ErrorLince('La lista HLS tiene demasiados niveles', { fatal: true });
  if (!lista.segmentos.length) throw new ErrorLince('La lista HLS no tiene segmentos', { fatal: true });
  if (!lista.finalizada) throw new ErrorLince('Es una transmisión en directo (sin final): usa el servidor', { fatal: true });

  // Tareas en orden de escritura: el init de fMP4 va antes del primer segmento que lo usa.
  const tareas = [];
  let mapaEscrito = null;
  for (const s of lista.segmentos) {
    if (s.mapa && s.mapa !== mapaEscrito) {
      tareas.push({ url: s.mapa.url, rango: s.mapa.rango, clave: s.mapa.clave?.iv ? s.mapa.clave : null, secuencia: s.secuencia, init: true });
      mapaEscrito = s.mapa;
    }
    tareas.push({ ...s, init: false });
  }
  const nSegs = lista.segmentos.length;

  const hosts = new Set();
  for (const t of tareas) {
    for (const u of [t.url, t.clave?.uri]) {
      if (!u) continue;
      const h = new URL(u).host;
      if (hosts.has(h)) continue;
      hosts.add(h);
      await ctx.asegurarCabeceras?.(u);
    }
  }

  const ext = extensionHls(lista);
  const archivo = ctx.archivo = await ctx.almacen.crear(`${ctx.base}.${ext}`);

  // Un fallo en cualquier hilo corta a todos: sub-controlador ligado a la señal externa.
  const ctl = new AbortController();
  const alAbortar = () => ctl.abort();
  ctx.senal.addEventListener('abort', alAbortar, { once: true });
  const sub = { ...ctx, senal: ctl.signal };

  const claves = new Map(); // uri → Promise<CryptoKey>
  function obtenerClave(uri) {
    if (!claves.has(uri)) {
      const p = (async () => {
        const bytes = await conReintentos(async () => leerCompleto(await pedir(sub, uri)), sub);
        if (bytes.length !== 16) throw new ErrorLince('La clave de cifrado HLS no es válida', { fatal: true });
        return ctx.crypto.subtle.importKey('raw', bytes, 'AES-CBC', false, ['decrypt']);
      })();
      p.catch(() => claves.delete(uri));
      claves.set(uri, p);
    }
    return claves.get(uri);
  }

  let segsBajados = 0;
  let bytesSegs = 0;

  async function bajarTarea(t) {
    let datos = await conReintentos(async () => {
      let contados = 0;
      try {
        const r = await pedir(sub, t.url, t.rango ? { rango: `bytes=${t.rango.ini}-${t.rango.fin}` } : {});
        return await leerCompleto(r, (n) => { contados += n; ctx.progreso.avanzar(n); });
      } catch (e) {
        ctx.progreso.avanzar(-contados);
        throw e;
      }
    }, sub);
    if (t.clave) {
      const k = await obtenerClave(t.clave.uri);
      const iv = t.clave.iv ?? ivDeSecuencia(t.secuencia);
      try {
        datos = new Uint8Array(await ctx.crypto.subtle.decrypt({ name: 'AES-CBC', iv }, k, datos));
      } catch {
        throw new ErrorLince('No se pudo descifrar un segmento (clave o IV incorrectos)', { fatal: true });
      }
    }
    if (!t.init) {
      segsBajados++;
      bytesSegs += datos.length;
      ctx.progreso.fijarTotal(Math.round(bytesSegs / segsBajados * nSegs));
    }
    return datos;
  }

  // Cola ordenada: se baja en paralelo y se escribe en orden, con ventana para acotar la memoria.
  const ventana = Math.max(ctx.conexiones * 2, 4);
  const listos = new Map();
  const esperando = [];
  let tomar = 0;
  let escribir = 0;
  let pos = 0;
  let vaciando = Promise.resolve();
  let primerError = null;

  const despertar = () => { while (esperando.length) esperando.shift()(); };
  const esperarAvance = () => new Promise((ok, no) => {
    if (ctl.signal.aborted) return no(new Cancelada());
    esperando.push(ok);
    ctl.signal.addEventListener('abort', () => no(new Cancelada()), { once: true });
  });
  const vaciar = () => {
    vaciando = vaciando.then(async () => {
      while (listos.has(escribir)) {
        const d = listos.get(escribir);
        listos.delete(escribir);
        await archivo.escribir(pos, d);
        pos += d.length;
        escribir++;
      }
      despertar();
    });
    return vaciando;
  };

  async function trabajador() {
    for (;;) {
      if (ctl.signal.aborted) throw new Cancelada();
      const i = tomar;
      if (i >= tareas.length) return;
      if (i >= escribir + ventana) { await esperarAvance(); continue; }
      tomar++;
      listos.set(i, await bajarTarea(tareas[i]));
      await vaciar();
    }
  }

  try {
    await Promise.allSettled(Array.from({ length: Math.min(ctx.conexiones, tareas.length) }, () =>
      trabajador().catch((e) => { primerError ??= e; ctl.abort(); despertar(); throw e; })));
  } finally {
    ctx.senal.removeEventListener('abort', alAbortar);
  }
  if (ctx.senal.aborted) throw new Cancelada();
  if (primerError) throw primerError;
  await vaciando;
  await archivo.cerrar();
  return { archivo, ext, tam: pos };
}

// ───────────────────────── entrada ─────────────────────────

// Baja un medio detectado y lo deja cerrado en el almacén. No guarda en Descargas (eso lo hace el gestor).
// Opciones: medio, nombre, fetch, almacen, senal (AbortSignal), progreso (crearProgreso),
//           asegurarCabeceras?, conexiones?, enviarCabeceras? (Node: manda Referer etc. por fetch)
// Devuelve { archivo, ext, tam }. Lanza Cancelada o ErrorLince (mensaje legible) y borra lo parcial.
export async function descargarMedio(opciones) {
  const ctx = {
    ...POR_DEFECTO,
    enviarCabeceras: false,
    crypto: globalThis.crypto,
    ...opciones,
    archivo: null,
  };
  if (!ctx.fetch || !ctx.almacen || !ctx.senal || !ctx.progreso || !ctx.medio) {
    throw new Error('descargarMedio: faltan fetch, almacen, senal, progreso o medio');
  }
  ctx.base = sanear(ctx.nombre);
  try {
    if (ctx.senal.aborted) throw new Cancelada();
    if (ctx.medio.tipo === 'dash') throw new ErrorLince('DASH necesita el servidor (une audio y video con ffmpeg)', { fatal: true });
    if (!/^https?:/i.test(ctx.medio.url ?? '')) throw new ErrorLince('La URL del medio no es http(s)', { fatal: true });
    if (ctx.medio.tipo === 'hls') return await bajarHls(ctx);
    await ctx.asegurarCabeceras?.(ctx.medio.url);
    return await bajarArchivo(ctx);
  } catch (e) {
    try { await ctx.archivo?.abortar(); } catch { /* nada */ }
    if (e instanceof Cancelada || ctx.senal.aborted) throw new Cancelada();
    throw e;
  }
}
