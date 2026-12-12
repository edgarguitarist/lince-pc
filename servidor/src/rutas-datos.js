import os from 'os'
import path from 'path'

/** Datos de la app (base, token, binarios): %LOCALAPPDATA%\Lince o LINCE_DATA. */
export const DATOS = process.env.LINCE_DATA
  || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Lince')
