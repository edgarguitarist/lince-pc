// Almacén sobre OPFS (Origin Private File System): los archivos viven en disco, no en memoria.
// Una sola escritura abierta por archivo (createWritable) y escrituras posicionales en ella:
// permite que varios trozos lleguen en cualquier orden. La escritura se confirma en cerrar().

const DIRECTORIO = 'lince';

async function directorio() {
  const raiz = await navigator.storage.getDirectory();
  return raiz.getDirectoryHandle(DIRECTORIO, { create: true });
}

// Borra restos de descargas anteriores (el navegador se cerró a mitad, etc.).
export async function limpiarHuerfanos() {
  try {
    const dir = await directorio();
    for await (const nombre of dir.keys()) await dir.removeEntry(nombre).catch(() => {});
  } catch { /* sin OPFS: nada que limpiar */ }
}

export function crearAlmacenOpfs() {
  return {
    async crear(nombre) {
      const dir = await directorio();
      const unico = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}-${nombre.replace(/[^\w.-]+/g, '_').slice(-80)}`;
      const manejador = await dir.getFileHandle(unico, { create: true });
      const escritura = await manejador.createWritable();
      let cerrado = false;
      let urlBlob = null;
      return {
        escribir(pos, datos) {
          return escritura.write({ type: 'write', position: pos, data: datos });
        },
        async cerrar() {
          if (cerrado) return;
          cerrado = true;
          await escritura.close();
        },
        async abortar() {
          if (!cerrado) { cerrado = true; try { await escritura.abort(); } catch { /* ya cerrado */ } }
          await this.borrar();
        },
        async url() {
          urlBlob ??= URL.createObjectURL(await manejador.getFile()); // File respaldado en disco
          return urlBlob;
        },
        async borrar() {
          if (urlBlob) { URL.revokeObjectURL(urlBlob); urlBlob = null; }
          try { await dir.removeEntry(unico); } catch { /* ya no está */ }
        },
      };
    },
  };
}
