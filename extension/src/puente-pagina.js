/**
 * Puente con la página (content script): deja que un script de la propia página
 * —por ejemplo Claude in Chrome, que ejecuta JS en la pestaña— le pida a Lince
 * analizar o bajar ESTA página. Protocolo en CONTRATO.md («Puente con la página»).
 *
 * Cualquier sitio puede mandar estos mensajes, así que de aquí al fondo solo
 * viaja el nombre de la acción: ni URLs ni opciones. La URL la pone el fondo (la
 * de la pestaña) y el puente nace apagado (interruptor en el popup).
 */
(() => {
  const ext = globalThis.browser ?? globalThis.chrome
  addEventListener('message', (e) => {
    if (e.source !== window || e.data?.lince !== 'pedir') return
    const id = e.data.id
    const responder = (r) => window.postMessage({ lince: 'respuesta', id, ...r }, '*')
    ext.runtime.sendMessage({ type: 'puente', accion: String(e.data.accion) })
      .then((r) => responder(r ?? { ok: false, error: 'Lince no respondió.' }))
      .catch((err) => responder({ ok: false, error: err?.message ?? String(err) }))
  })
})()
