/**
 * Arma la versión de Firefox en `dist-firefox/` (gitignoreada).
 *
 * Edge/Chrome y Firefox no aceptan el mismo `background` en Manifest V3: Chromium
 * quiere `service_worker` y avisa con error si ve `scripts`; Firefox usa
 * `scripts` (página de fondo con DOM, por eso el modo navegador corre ahí sin
 * offscreen). El manifest.json de la carpeta es el de Chromium y este script
 * copia todo cambiando solo eso.
 *
 *   node extension/firefox.mjs
 *   → about:debugging#/runtime/this-firefox → «Cargar complemento temporal» → dist-firefox/manifest.json
 */
import { cpSync, readFileSync, rmSync, writeFileSync } from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const raiz = path.dirname(fileURLToPath(import.meta.url))
const destino = path.join(raiz, 'dist-firefox')

rmSync(destino, { recursive: true, force: true })
for (const parte of ['src', 'images', 'offscreen.html']) {
  cpSync(path.join(raiz, parte), path.join(destino, parte), { recursive: true })
}

const manifest = JSON.parse(readFileSync(path.join(raiz, 'manifest.json'), 'utf8'))
manifest.background = { scripts: [manifest.background.service_worker], type: 'module' }
// Firefox no conoce `offscreen` (avisa y lo ignora): fuera, para que no ensucie.
manifest.permissions = manifest.permissions.filter(p => p !== 'offscreen')
manifest.browser_specific_settings = { gecko: { id: 'lince@edgarguitarist', strict_min_version: '128.0' } }
writeFileSync(path.join(destino, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')

console.log(`Lince para Firefox en ${destino}`)
