// Puente entre el background y el motor del modo navegador.
//
// Chrome/Edge: el background es un service worker sin DOM → el motor corre en un documento
//   offscreen (offscreen.html) y se habla con él por runtime.sendMessage.
// Firefox: el background es una página con DOM → el motor corre aquí mismo.
//
// Mensajes (todos llevan `type` y `tipo` iguales):
//   nav:descargar  puente → motor   { id, medio, nombre, conexiones }
//   nav:cancelar   puente → motor   { id }
//   nav:progreso   motor  → puente  { id, estado, bajado, total, velocidad, error?, archivo? }
//   nav:reglas     motor  → puente  { id, url, cabeceras }   instala la regla dNR del host de `url`
//   nav:guardar    motor  → puente  { id, url, filename }    chrome.downloads; responde al terminar
//                                                            { ok, archivo?, error? }

import { crearGestor } from './trabajos.js';
import { crearAlmacenOpfs, limpiarHuerfanos } from './opfs.js';

// En Firefox, `browser` (promesas seguras); `chrome` allí puede ir solo con callbacks.
const api = globalThis.browser ?? globalThis.chrome;
const DIRECTO = !api.offscreen; // Firefox: sin offscreen, pero con DOM en el background

const mensaje = (tipo, datos) => ({ tipo, type: tipo, ...datos });
const leerTipo = (m) => m?.tipo ?? m?.type;
const esFinal = (estado) => estado === 'lista' || estado === 'error' || estado === 'cancelada';

// ───────────────────────── progreso ─────────────────────────

const oyentes = new Set();

export function alProgresoNavegador(fn) {
  oyentes.add(fn);
  return () => oyentes.delete(fn);
}

function avisar(p) {
  for (const fn of oyentes) {
    try { fn(p); } catch (e) { console.warn('[lince] oyente de progreso:', e); }
  }
  if (esFinal(p.estado)) quitarReglas(p.id).catch(() => {});
}

// ───────────────────────── reglas dNR (cabeceras) ─────────────────────────
// fetch no puede poner Referer/Origin: se añaden con reglas de sesión por host mientras dura la descarga.
// El mapa id → reglas se guarda también en storage.session por si el service worker se reinicia.

let mapa = null; // { [id]: { hosts: [], reglas: [] } }
let cola = Promise.resolve();

function enCola(fn) {
  const p = cola.catch(() => {}).then(fn);
  cola = p;
  return p;
}

async function cargarMapa() {
  if (!mapa) {
    try { mapa = (await api.storage.session.get('navReglas')).navReglas ?? {}; } catch { mapa = {}; }
  }
  return mapa;
}

async function guardarMapa() {
  try { await api.storage.session.set({ navReglas: mapa }); } catch { /* solo es respaldo */ }
}

function agregarHost(id, url, cabeceras) {
  return enCola(async () => {
    let host;
    try { host = new URL(url).hostname; } catch { return; }
    const m = await cargarMapa();
    const ent = m[id] ??= { hosts: [], reglas: [] };
    if (ent.hosts.includes(host)) return;
    ent.hosts.push(host);
    const requestHeaders = [];
    for (const nombre of ['Referer', 'Origin', 'User-Agent']) {
      const v = cabeceras?.[nombre] ?? cabeceras?.[nombre.toLowerCase()];
      if (v) requestHeaders.push({ header: nombre, operation: 'set', value: String(v) });
    }
    if (requestHeaders.length) {
      const existentes = await api.declarativeNetRequest.getSessionRules();
      const rid = Math.max(100000, ...existentes.map((r) => r.id)) + 1;
      await api.declarativeNetRequest.updateSessionRules({
        addRules: [{
          id: rid,
          priority: 1,
          action: { type: 'modifyHeaders', requestHeaders },
          condition: {
            requestDomains: [host],
            initiatorDomains: [new URL(api.runtime.getURL('')).hostname], // solo peticiones de la propia extensión
            resourceTypes: ['xmlhttprequest', 'other'],
          },
        }],
      });
      ent.reglas.push(rid);
    }
    await guardarMapa();
  });
}

function quitarReglas(id) {
  return enCola(async () => {
    const m = await cargarMapa();
    const ent = m[id];
    if (!ent) return;
    delete m[id];
    if (ent.reglas.length) await api.declarativeNetRequest.updateSessionRules({ removeRuleIds: ent.reglas });
    await guardarMapa();
  });
}

// ───────────────────────── guardar en Descargas ─────────────────────────

function guardarEnDisco({ url, filename }) {
  return new Promise((resolver) => {
    let did = null;
    let hecho = false;
    const fin = async (ok, error) => {
      if (hecho) return;
      hecho = true;
      api.downloads.onChanged.removeListener(oyente);
      if (!ok) return resolver({ ok: false, error });
      let archivo = null;
      try { archivo = (await api.downloads.search({ id: did }))[0]?.filename ?? null; } catch { /* no es grave */ }
      resolver({ ok: true, archivo, descarga: did });
    };
    const mirar = (estado, err) => {
      if (estado === 'complete') fin(true);
      else if (estado === 'interrupted') fin(false, `La copia a Descargas se interrumpió (${err ?? 'cancelada'})`);
    };
    const oyente = (d) => { if (d.id === did) mirar(d.state?.current, d.error?.current); };
    api.downloads.onChanged.addListener(oyente);
    Promise.resolve(api.downloads.download({ url, filename, saveAs: false, conflictAction: 'uniquify' }))
      .then(async (n) => {
        did = n;
        const [item] = await api.downloads.search({ id: n });
        if (item) mirar(item.state, item.error); // por si terminó antes de registrar el oyente
      })
      .catch((e) => fin(false, `No se pudo guardar en Descargas: ${e?.message ?? e}`));
  });
}

// ───────────────────────── motor ─────────────────────────

let gestorLocal = null; // solo Firefox
let limpiezaLocal = null; // restos de OPFS de una sesión anterior; antes del primer trabajo, nunca durante
function gestorDirecto() {
  gestorLocal ??= crearGestor({
    fetch: (...a) => globalThis.fetch(...a),
    almacen: crearAlmacenOpfs(),
    emitir: avisar,
    asegurarCabeceras: agregarHost,
    guardar: guardarEnDisco,
  });
  return gestorLocal;
}

let creandoOffscreen = null;

async function hayOffscreen() {
  if (api.runtime.getContexts) {
    const ctx = await api.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    return ctx.length > 0;
  }
  return api.offscreen.hasDocument();
}

function asegurarOffscreen() {
  creandoOffscreen ??= (async () => {
    if (!(await hayOffscreen())) {
      await api.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['BLOBS'],
        justification: 'Descargar medios en varias conexiones, guardarlos en OPFS y pasarlos a Descargas como blob.',
      });
    }
  })().finally(() => { creandoOffscreen = null; });
  return creandoOffscreen;
}

async function enviarAlMotor(datos) {
  let ultimo;
  for (let i = 0; i < 5; i++) { // el documento puede tardar un instante en escuchar
    try {
      const r = await api.runtime.sendMessage(datos);
      if (r?.ok) return;
      ultimo = new Error('El motor no respondió');
    } catch (e) { ultimo = e; }
    await new Promise((ok) => setTimeout(ok, 150));
  }
  throw ultimo;
}

// ───────────────────────── interfaz pública ─────────────────────────

/** Acepta el trabajo y devuelve; el avance llega por alProgresoNavegador. */
export async function descargarEnNavegador(id, medio, nombre, { conexiones = 8 } = {}) {
  await agregarHost(id, medio.url, medio.cabeceras ?? {});
  try {
    if (DIRECTO) {
      await (limpiezaLocal ??= limpiarHuerfanos());
      gestorDirecto().descargar({ id, medio, nombre, conexiones });
    } else {
      await asegurarOffscreen();
      await enviarAlMotor(mensaje('nav:descargar', { id, medio, nombre, conexiones }));
    }
  } catch (e) {
    await quitarReglas(id).catch(() => {});
    throw e;
  }
}

/**
 * Ids que el motor está bajando de verdad, o null si no se puede saber.
 * Sirve para dar por interrumpidas las descargas que quedaron «bajando» en
 * storage.session cuando el motor ya no existe (fondo de Firefox reiniciado,
 * documento offscreen cerrado o caído).
 */
export async function trabajosActivos() {
  if (DIRECTO) return gestorLocal ? gestorLocal.activos() : [];
  try { return (await hayOffscreen()) ? null : []; } catch { return null; }
}

export async function cancelarEnNavegador(id) {
  if (DIRECTO) { gestorDirecto().cancelar(id); return; }
  try {
    if (await hayOffscreen()) { await api.runtime.sendMessage(mensaje('nav:cancelar', { id })); return; }
  } catch { /* sin motor: se da por cancelada */ }
  avisar({ id, estado: 'cancelada', bajado: 0, total: null, velocidad: 0 });
}

// Listener registrado en la carga del módulo (obligatorio en un service worker).
api.runtime.onMessage.addListener((m, remitente, responder) => {
  if (remitente?.id !== api.runtime.id) return false;
  switch (leerTipo(m)) {
    case 'nav:progreso': {
      const { tipo, type, ...p } = m;
      avisar(p);
      return false;
    }
    case 'nav:reglas':
      agregarHost(m.id, m.url, m.cabeceras).then(() => responder({ ok: true }), (e) => responder({ ok: false, error: String(e?.message ?? e) }));
      return true;
    case 'nav:guardar':
      guardarEnDisco(m).then(responder);
      return true;
    default:
      return false;
  }
});
