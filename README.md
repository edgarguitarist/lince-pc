# Lince para PC

Descarga videos y audio de casi cualquier sitio desde el navegador, con descarga multihilo.
Dos piezas:

- **`lince.exe`**: servidor local (solo escucha en `127.0.0.1:4321`) que descarga con
  [yt-dlp](https://github.com/yt-dlp/yt-dlp), [aria2c](https://aria2.github.io/) y
  [ffmpeg](https://ffmpeg.org/). La primera vez baja esos tres programas solo, y yt-dlp
  se actualiza una vez al día.
- **La extensión** (Chrome, Edge y Firefox): detecta los videos de la página, te deja
  elegir calidad o solo audio, y manda la descarga a `lince.exe`. Si el servidor no
  está abierto, igual baja lo que pueda desde el propio navegador.

Hay también una [versión para Android](https://github.com/edgarguitarist/lince).

## Instalar (Windows 10/11)

1. Baja `lince.exe` de [Releases](../../releases) y ábrelo. La ventana muestra el
   **token**; déjala abierta mientras descargas.
2. Baja el código (botón *Code → Download ZIP*) y descomprímelo.
3. En Chrome o Edge abre `chrome://extensions` (o `edge://extensions`), activa el
   **modo desarrollador**, pulsa **Cargar desempaquetada** y elige la carpeta `extension`.
4. Abre la extensión, pega el token y listo: clic derecho sobre un video →
   **Descargar con Lince**, o el botón de la barra.

**Firefox**: `node extension/firefox.mjs` arma `extension/dist-firefox/`; luego
`about:debugging#/runtime/this-firefox` → *Cargar complemento temporal* →
`extension/dist-firefox/manifest.json`.

Las descargas van a `Descargas\Lince`. Los datos (token, historial, programas) viven en
`%LOCALAPPDATA%\Lince`.

## Usarlo desde Claude (MCP)

`lince.exe mcp` es un servidor [MCP](https://modelcontextprotocol.io) con tres herramientas:
`lince_analizar` (qué videos hay en una página), `lince_descargar` (los pone en la cola, con tope
de calidad y saltando los ya bajados) y `lince_progreso`. Necesita `lince.exe` abierto aparte.

Claude Code:

```powershell
claude mcp add lince -- "C:\ruta\a\lince.exe" mcp
```

Claude Desktop (`claude_desktop_config.json`):

```json
{ "mcpServers": { "lince": { "command": "C:\\ruta\\a\\lince.exe", "args": ["mcp"] } } }
```

## Opciones

Variables de entorno, todas opcionales:

| variable | qué cambia | por defecto |
|---|---|---|
| `LINCE_FOLDER` | carpeta de descargas | `%USERPROFILE%\Downloads\Lince` |
| `LINCE_PORT` | puerto | `4321` |
| `LINCE_CONCURRENCY` | descargas a la vez (1-4) | `2` |
| `LINCE_CONNECTIONS` | conexiones por archivo (1-16) | `16` |
| `LINCE_FRAGMENTS` | fragmentos HLS/DASH a la vez (1-16) | `8` |
| `LINCE_YTDLP`, `LINCE_FFMPEG`, `LINCE_ARIA2C` | usar tus propios binarios | se bajan solos |
| `LINCE_PYTHON` | Python con `curl_cffi` para bajar en paralelo de sitios con protección | apagado |
| `LINCE_DATA` | carpeta de datos | `%LOCALAPPDATA%\Lince` |

## Desarrollo

Requiere [Bun](https://bun.sh).

```powershell
cd servidor
bun install
bun main.js        # servidor (bun main.js mcp: servidor MCP)
bun test           # pruebas
bun run build      # dist\lince.exe
```

El contrato entre la extensión y el servidor está en [`extension/CONTRATO.md`](extension/CONTRATO.md).

## Aviso

Descarga solo contenido que tengas derecho a guardar. Respeta los términos de cada sitio
y los derechos de autor.
