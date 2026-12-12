// Gestor de trabajos del modo navegador: une el motor con el entorno (almacén, reglas, guardado).
// Lo usan el documento offscreen (Chrome/Edge) y el puente directamente (Firefox).
//
// Inyectados:
//   fetch, almacen            → ver motor.js
//   emitir(p)                 → recibe { id, estado, bajado, total, velocidad, error?, archivo? }
//   asegurarCabeceras(id, url, cabeceras) → prepara las reglas dNR del host de `url`
//   guardar({ id, url, filename }) → Promise<{ ok, archivo?, error? }>; baja el blob a Descargas

import { Cancelada, ErrorLince, crearProgreso, descargarMedio, sanear } from './motor.js';

const LATIDO_MS = 5000; // reemite el estado: mantiene vivo al service worker de Chrome

function mensajeLegible(e) {
  if (e instanceof ErrorLince) return e.message;
  const txt = String(e?.message ?? e);
  if (/quota/i.test(txt) || e?.name === 'QuotaExceededError') return 'No hay espacio en disco para la descarga';
  return `Error en la descarga: ${txt}`;
}

export function crearGestor({ fetch, almacen, emitir, asegurarCabeceras, guardar, opciones = {} }) {
  const activos = new Map(); // id → AbortController
  const canceladas = new Set(); // canceladas antes de empezar (p. ej. durante la limpieza inicial del offscreen)

  async function ejecutar(id, medio, nombre, conexiones, ctl) {
    const progreso = crearProgreso({ emitir: (d) => emitir({ id, ...d }) });
    const final = (estado, extra = {}) => {
      const d = progreso.datos(estado);
      progreso.cerrar();
      emitir({ id, ...d, velocidad: estado === 'lista' ? 0 : d.velocidad, ...extra });
    };
    const latido = setInterval(() => progreso.emitirYa('bajando'), LATIDO_MS);
    let archivo = null;
    try {
      progreso.emitirYa('bajando');
      const r = await descargarMedio({
        ...opciones,
        medio, nombre, conexiones, fetch, almacen, progreso,
        senal: ctl.signal,
        asegurarCabeceras: (url) => asegurarCabeceras?.(id, url, medio.cabeceras ?? {}),
      });
      archivo = r.archivo;
      clearInterval(latido);
      const latidoGuardado = setInterval(() => progreso.emitirYa('procesando'), LATIDO_MS);
      progreso.emitirYa('procesando');
      let res;
      try {
        const url = await archivo.url();
        res = await guardar({ id, url, filename: `Lince/${sanear(nombre)}.${r.ext}` });
      } finally {
        clearInterval(latidoGuardado);
      }
      if (res?.ok) final('lista', { archivo: res.archivo ?? undefined });
      else final('error', { error: res?.error ?? 'No se pudo guardar el archivo en Descargas' });
    } catch (e) {
      if (e instanceof Cancelada || ctl.signal.aborted) final('cancelada');
      else final('error', { error: mensajeLegible(e) });
    } finally {
      clearInterval(latido);
      try { await archivo?.borrar(); } catch { /* ya borrado */ }
      activos.delete(id);
    }
  }

  return {
    descargar({ id, medio, nombre, conexiones = 8 }) {
      if (activos.has(id)) return;
      if (canceladas.delete(id)) { emitir({ id, estado: 'cancelada', bajado: 0, total: null, velocidad: 0 }); return; }
      const ctl = new AbortController();
      activos.set(id, ctl);
      ejecutar(id, medio, nombre, conexiones, ctl);
    },
    cancelar(id) {
      const ctl = activos.get(id);
      if (ctl) ctl.abort();
      else canceladas.add(id);
    },
    activos: () => [...activos.keys()],
  };
}
