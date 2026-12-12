// Documento offscreen (Chrome/Edge): recibe los mensajes del puente y corre el motor.
// No tiene chrome.downloads ni chrome.declarativeNetRequest: pide ambas cosas al service worker.

import { crearGestor } from './trabajos.js';
import { crearAlmacenOpfs, limpiarHuerfanos } from './opfs.js';

const api = globalThis.chrome;
const mensaje = (tipo, datos) => ({ tipo, type: tipo, ...datos });
const leerTipo = (m) => m?.tipo ?? m?.type;

const gestor = crearGestor({
  fetch: (...a) => globalThis.fetch(...a),
  almacen: crearAlmacenOpfs(),
  emitir: (p) => { api.runtime.sendMessage(mensaje('nav:progreso', p)).catch(() => {}); },
  asegurarCabeceras: (id, url, cabeceras) => api.runtime.sendMessage(mensaje('nav:reglas', { id, url, cabeceras })),
  guardar: (datos) => api.runtime.sendMessage(mensaje('nav:guardar', datos)),
});

const limpieza = limpiarHuerfanos();

api.runtime.onMessage.addListener((m, remitente, responder) => {
  if (remitente?.id !== api.runtime.id) return false;
  switch (leerTipo(m)) {
    case 'nav:descargar':
      // Espera a la limpieza inicial: si no, podría borrar el archivo recién creado.
      limpieza.then(() => gestor.descargar({ id: m.id, medio: m.medio, nombre: m.nombre, conexiones: m.conexiones }));
      responder({ ok: true });
      return false;
    case 'nav:cancelar':
      gestor.cancelar(m.id);
      responder({ ok: true });
      return false;
    default:
      return false;
  }
});

