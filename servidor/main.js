// `lince.exe` abre el servidor de descargas; `lince.exe mcp`, el servidor MCP
// (por stdio, para Claude u otro cliente MCP: nada puede escribir en stdout).
if (process.argv[2] === 'mcp') await import('./mcp.js')
else await import('./servidor.js')
