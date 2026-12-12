/** Cola persistente: pending → running → done | failed. Sobrevive a un reinicio. */
import db from './db.js'

const now = () => new Date().toISOString()

export function enqueueJob(type, payload = {}) {
  const info = db.prepare('INSERT INTO jobs (type, payload, status, created_at) VALUES (?, ?, ?, ?)')
    .run(type, JSON.stringify(payload), 'pending', now())
  return Number(info.lastInsertRowid)
}

const _claim = db.transaction((type) => {
  const job = db.prepare("SELECT * FROM jobs WHERE status = 'pending' AND type = ? ORDER BY id LIMIT 1").get(type)
  if (!job) return null
  db.prepare("UPDATE jobs SET status = 'running', started_at = ? WHERE id = ?").run(now(), job.id)
  return job
})
export const claimNextJob = (type) => _claim(type)

export function completeJob(id, result = null) {
  db.prepare("UPDATE jobs SET status = 'done', result = ?, progress = NULL, finished_at = ? WHERE id = ?")
    .run(result == null ? null : JSON.stringify(result), now(), id)
}

export function failJob(id, error) {
  db.prepare("UPDATE jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?")
    .run(String(error?.message ?? error).slice(0, 1000), now(), id)
}

export function setJobProgress(id, progress) {
  db.prepare('UPDATE jobs SET progress = ? WHERE id = ?')
    .run(typeof progress === 'string' ? progress : JSON.stringify(progress), id)
}

/** Al arrancar: los 'running' de una corrida anterior vuelven a 'pending' (yt-dlp reanuda los .part). */
export function recoverStuckJobs() {
  return db.prepare("UPDATE jobs SET status = 'pending', started_at = NULL WHERE status = 'running'").run().changes
}

export function pruneOldJobs(days = 30) {
  const cutoff = new Date(Date.now() - days * 86400_000).toISOString()
  return db.prepare("DELETE FROM jobs WHERE status IN ('done','failed') AND finished_at < ?").run(cutoff).changes
}
