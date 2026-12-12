# Lince — contrato entre la extensión y el servidor

Lince es la extensión de descargas genéricas (cualquier sitio, YouTube incluido)
que usa el servidor local `lince.exe` (:4321) como motor: yt-dlp + aria2c + ffmpeg.
Si el servidor no está, la extensión baja ella sola lo que detecta en la red
(«modo navegador»).

```
extension/                      extensión MV3 (Chrome/Edge y Firefox), JS vanilla sin build
servidor/src/                   módulo del servidor (rutas /v2/lince/*, job lince_download)
```

## Seguridad

El servidor no tiene login y escucha en la red local. Las rutas `/v2/lince/*`
lanzan procesos, así que:

- **Token**: cabecera `X-Lince-Token`. El servidor lo toma de `LINCE_TOKEN` del
  el entorno o, si falta, lo genera la primera vez en `%LOCALAPPDATA%\Lince\token.txt`
  (gitignoreado). La extensión lo guarda en `chrome.storage.local` (`token`); se
  pega una vez en el popup. Sin token válido: `401 { error: 'token' }`.
- **Origen**: si la petición trae `Origin`, solo se aceptan `chrome-extension://`,
  `moz-extension://` y el propio servidor (mismo host que `Host`). Lo demás: 403.
  Así una página web cualquiera no puede pedirle descargas a `localhost:4321`.
- A yt-dlp solo llegan la URL (http/https), el formato elegido y cabeceras de una
  lista blanca (`Referer`, `Origin`, `User-Agent`). Nunca argumentos libres ni shell.

## Rutas

Todas devuelven JSON. Errores: `{ error: 'mensaje legible en español' }` con 4xx/5xx.

### `GET /v2/lince/estado`

No exige token (sirve para saber si el servidor está y si el token vale).

```json
{ "ok": true, "version": "0.1.0", "autenticado": true,
  "ytdlp": "2026.10.10", "aria2c": true, "ffmpeg": true,
  "carpeta": "C:\\Users\\tú\\Downloads\\Lince" }
```

### `POST /v2/lince/analizar`

```json
{ "url": "https://…",
  "cookies": [ /* objetos chrome.cookies.Cookie del sitio, opcional */ ],
  "cabeceras": { "Referer": "…", "User-Agent": "…", "Origin": "…" } }
```

Respuesta, un video:

```json
{ "tipo": "video",
  "video": {
    "url": "…", "titulo": "…", "miniatura": "…", "duracion": 123.4,
    "autor": "…", "sitio": "youtube",
    "formatos": [ { "id": "137", "ext": "mp4", "alto": 1080, "vcodec": "avc1…",
                    "acodec": "none", "tam": 123456, "protocolo": "https" } ],
    "subtitulos": [ { "codigo": "es", "nombre": "Spanish", "automatico": false } ],
    "rapidas": [ { "etiqueta": "Rápido (480p)",        "opcion": { "clave": "v:480",  "tipo": "video", "alto": 480,  "tam": 1234 } },
                 { "etiqueta": "Alta calidad (1080p)", "opcion": { "clave": "v:1080", "tipo": "video", "alto": 1080, "tam": 5678 } } ],
    "todas":   [ { "etiqueta": "720p",        "opcion": { "clave": "v:720", "tipo": "video", "alto": 720, "tam": 999 } },
                 { "etiqueta": "MP3 (audio)", "opcion": { "clave": "a:mp3", "tipo": "audio", "formato": "mp3", "tam": 111 } },
                 { "etiqueta": "M4A (audio)", "opcion": { "clave": "a:m4a", "tipo": "audio", "formato": "m4a", "tam": 111 } } ]
  } }
```

Una lista (playlist, canal):

```json
{ "tipo": "lista", "titulo": "…",
  "entradas": [ { "url": "…", "titulo": "…", "duracion": 60 } ] }
```

`opcion.alto = 0` significa «la mejor que haya» (sitios que no informan alturas).

### `POST /v2/lince/descargar`

```json
{ "url": "…", "opcion": { "clave": "v:720", "tipo": "video", "alto": 720 },
  "titulo": "…",                                  // opcional, para el nombre y la lista
  "subtitulos": { "codigos": "es,en", "automaticos": false },   // opcional, solo video
  "directo": false,   // true = la URL es el medio detectado (m3u8/mpd/mp4), no una página
  "cookies": [ … ], "cabeceras": { … } }
```

→ `{ "id": 123 }` (es el id del job `lince_download` de la cola).

### `GET /v2/lince/descargas?limit=30`

```json
{ "descargas": [ {
    "id": 123, "estado": "pendiente|bajando|procesando|lista|error|cancelada",
    "titulo": "…", "url": "…", "opcion": { … },
    "progreso": { "bajado": 1000, "total": 5000, "porcentaje": 20, "velocidad": 1234567, "eta": 12 },
    "archivo": "C:\\Users\\tú\\Downloads\\Lince\\…mp4", "error": null,
    "creada": "ISO", "terminada": "ISO|null" } ] }
```

`velocidad` en bytes/s, `eta` en segundos; cualquiera puede ser null.

### `POST /v2/lince/miniatura`

Un fotograma del medio (sirve para HLS, DASH y archivos) con su duración y
tamaño: con eso se distingue el video de la publicidad.

```json
{ "url": "…", "cabeceras": { "Referer": "…", "User-Agent": "…" } }
```

→ `{ "imagen": "data:image/jpeg;base64,…" | null, "duracion": 754.2 | null, "ancho": 640 | null, "alto": 360 | null }`

Tarda de 1 a 10 s (el servidor hace como mucho 3 a la vez y guarda en caché por
URL). Si no puede sacar el fotograma responde 200 con `imagen: null`.

Las entradas de una lista (`tipo: 'lista'`) traen también `miniatura`
(URL o null) cuando el sitio la publica.

### `GET /v2/lince/descargas/:id` → una descarga, mismo formato.

### `DELETE /v2/lince/descargas/:id` → `{ "ok": true }` (quita de la lista una terminada; el archivo se queda; 409 si sigue en curso)

### `POST /v2/lince/descargas/limpiar` → `{ "quitadas": 3 }` (quita todas las terminadas)

### `POST /v2/lince/descargas/:id/cancelar` → `{ "ok": true }`

### `POST /v2/lince/descargas/:id/reintentar` → `{ "ok": true }` (una con error o cancelada vuelve a la cola, sin cookies; 409 si no)

### `POST /v2/lince/descargas/:id/mostrar` → abre el Explorador con el archivo seleccionado.

## Medios detectados (solo en la extensión)

```js
{ url, tipo: 'hls' | 'dash' | 'archivo', mime, tam /* bytes o null */,
  cabeceras: { Referer, Origin, 'User-Agent' },   // las que mandó el navegador
  tabId, pagina /* URL de la pestaña */, titulo /* de la pestaña */, visto /* ms */ }
```

Para bajarlo por el servidor se manda a `/v2/lince/descargar` con `directo: true`,
`url` = la del medio y sus `cabeceras`.

## Puente con la página (para Claude in Chrome)

Un script de la página puede pedirle a Lince que analice o baje **esa misma
página**. Nace apagado: se enciende con «Puente para Claude en la página» del popup.

```js
await new Promise(res => {
  addEventListener('message', e => e.data?.lince === 'respuesta' && res(e.data))
  postMessage({ lince: 'pedir', accion: 'descargar', id: 1 }, '*')   // o 'analizar'
})
// → { lince: 'respuesta', id: 1, ok: true,
//     data: { titulo, videos: [{ titulo, descargado }], encoladas: 3, fallos: [] } }
// → { …, ok: false, error: 'El puente de Lince está apagado: …' }
```

`puente-pagina.js` (content script) solo reenvía el nombre de la acción. La URL
es la de la pestaña y la calidad, la mejor hasta 1080p: cualquier sitio puede
mandar el mensaje, así que no elige ni una cosa ni la otra. No da el progreso
(la lista de descargas mostraría a la página lo bajado de otros sitios).

## Modo navegador (sin servidor)

Mensajes de runtime entre el service worker y el motor (documento offscreen en
Chrome/Edge, la propia página de fondo en Firefox):

| mensaje | sentido | campos |
|---|---|---|
| `nav:descargar` | → motor | `id`, `medio` (detectado), `nombre` (sin extensión), `conexiones` (8) |
| `nav:cancelar` | → motor | `id` |
| `nav:progreso` | motor → | `id`, `estado` (`bajando`/`procesando`/`lista`/`error`/`cancelada`), `bajado`, `total`, `velocidad`, `error?`, `archivo?` |

Las descargas del modo navegador usan ids con prefijo `n` (`"n17"`) para no
chocar con los ids del servidor, y el popup las muestra en la misma lista.

## «Ya descargado» (historial)

El servidor recuerda lo descargado en `lince_historial`, aparte de la cola: limpiar
la lista de descargas NO lo borra. Cada descarga terminada se apunta con varias
claves (el id de yt-dlp `extractor:id`, la URL del medio sin query y la página).

`info` de una coincidencia:

```json
{ "id": 7, "fecha": "ISO", "titulo": "…", "archivo": "C:\…mp4", "existe": true }
```

`existe` = el archivo sigue en el disco.

- `POST /v2/lince/descargar` acepta además `pagina` (URL de la pestaña de donde
  sale la descarga), para el aviso por página.
- `POST /v2/lince/analizar`: `video.descargado` = `info | null`; en una lista,
  cada entrada trae `descargado` = `info | null`.
- `POST /v2/lince/historial/consultar` `{ "urls": ["…"], "pagina": "…" }` →
  `{ "pagina": info | null, "urls": { "<url tal cual se mandó>": info } }` (solo
  las que coinciden). Para los medios detectados y el aviso de la página.
- `POST /v2/lince/historial/:id/mostrar` → abre el Explorador con ese archivo.
- `DELETE /v2/lince/historial/:id` → olvida esa descarga (no borra el archivo).
