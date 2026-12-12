/** Base local de Lince (bun:sqlite): cola de descargas, historial y sitios. */
import { Database } from 'bun:sqlite'
import { mkdirSync } from 'fs'
import path from 'path'
import { DATOS } from './rutas-datos.js'

mkdirSync(DATOS, { recursive: true })
// strict: los parámetros con nombre van sin prefijo, como en better-sqlite3.
const db = new Database(path.join(DATOS, 'lince.db'), { create: true, strict: true })
db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 8000;')
// La cola se crea aquí: historial.js la lee al importarse.
db.exec(`
  CREATE TABLE IF NOT EXISTS jobs (
    id          INTEGER PRIMARY KEY,
    type        TEXT NOT NULL,
    payload     TEXT,
    status      TEXT NOT NULL DEFAULT 'pending',
    progress    TEXT,
    result      TEXT,
    error       TEXT,
    created_at  TEXT NOT NULL,
    started_at  TEXT,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, id);
`)
export default db
