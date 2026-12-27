import { Database } from 'bun:sqlite'
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { failureReason } from './failure-reason'

process.umask(0o077)
export const dataDir = resolve(process.env.DATA_DIR || './data')
mkdirSync(dataDir, { recursive: true, mode: 0o700 })
export const adminKey = process.env.ADMIN_KEY || ''
const master = process.env.MASTER_KEY || ''
if (adminKey.length < 24 || !/^[a-f0-9]{64}$/i.test(master)) throw new Error('请先运行 bun run setup，或设置 ADMIN_KEY 和 MASTER_KEY。')
const encryptionKey = Buffer.from(master, 'hex')
export const hash = (text: string) => createHash('sha256').update(text).digest('hex')
export const equal = (a: string, b: string) => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)))
export const id = (prefix: string) => `${prefix}_${randomBytes(12).toString('hex')}`
export function seal(value: unknown) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', encryptionKey, iv)
  const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
}
export function unseal<T = any>(value: string): T {
  const data = Buffer.from(value, 'base64'), decipher = createDecipheriv('aes-256-gcm', encryptionKey, data.subarray(0, 12))
  decipher.setAuthTag(data.subarray(12, 28))
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString())
}
export const db = new Database(resolve(dataDir, 'atelier.sqlite'), { create: true, strict: true })
db.run('PRAGMA journal_mode=WAL')
db.run('PRAGMA foreign_keys=ON')
db.run('PRAGMA busy_timeout=5000')
db.exec(`
CREATE TABLE IF NOT EXISTS accounts (
 id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, name TEXT NOT NULL, email TEXT, source TEXT NOT NULL,
 plan TEXT NOT NULL DEFAULT 'unknown', status TEXT NOT NULL DEFAULT 'pending', quota INTEGER,
 slots INTEGER NOT NULL DEFAULT 1, inflight INTEGER NOT NULL DEFAULT 0, success INTEGER NOT NULL DEFAULT 0,
 fail INTEGER NOT NULL DEFAULT 0, cooldown_until INTEGER NOT NULL DEFAULT 0, last_error TEXT,
 last_refresh INTEGER, last_used INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, secret TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS api_keys (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, prefix TEXT NOT NULL,
 enabled INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, last_used INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS device_authorizations (
 id TEXT PRIMARY KEY, owner TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL,
 expires INTEGER NOT NULL, next_poll INTEGER NOT NULL, interval INTEGER NOT NULL,
 secret TEXT NOT NULL, error TEXT, account_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_device_auth_owner ON device_authorizations(owner,created);
CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), secret TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS image_model_config (
 id INTEGER PRIMARY KEY CHECK(id=1), models TEXT NOT NULL, default_model TEXT NOT NULL,
 responses_model TEXT NOT NULL DEFAULT 'gpt-6.1-sol'
);
CREATE TABLE IF NOT EXISTS openai_api_config (id INTEGER PRIMARY KEY CHECK(id=1), secret TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks (
 id TEXT PRIMARY KEY, owner TEXT NOT NULL, client_id TEXT, fingerprint TEXT NOT NULL, prompt TEXT NOT NULL,
 model TEXT NOT NULL, n INTEGER NOT NULL, refs TEXT NOT NULL DEFAULT '[]', demo INTEGER NOT NULL DEFAULT 0,
 status TEXT NOT NULL DEFAULT 'queued', created INTEGER NOT NULL, updated INTEGER NOT NULL, error TEXT,
 UNIQUE(owner,client_id)
);
CREATE TABLE IF NOT EXISTS images (
 id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), position INTEGER NOT NULL,
 status TEXT NOT NULL DEFAULT 'queued', account_id TEXT, attempts INTEGER NOT NULL DEFAULT 0,
 url TEXT, object_key TEXT, local_path TEXT, mime TEXT, bytes INTEGER, error TEXT,
 started INTEGER, finished INTEGER, UNIQUE(task_id,position)
);
CREATE INDEX IF NOT EXISTS idx_images_queue ON images(status,task_id);
CREATE INDEX IF NOT EXISTS idx_tasks_owner ON tasks(owner,created);
CREATE TABLE IF NOT EXISTS image_failures (
 id INTEGER PRIMARY KEY, failed_at INTEGER NOT NULL, task_id TEXT NOT NULL, image_id TEXT NOT NULL,
 position INTEGER NOT NULL, attempts INTEGER NOT NULL, model TEXT NOT NULL, source TEXT NOT NULL,
 stage TEXT NOT NULL, reason TEXT NOT NULL, waiting_ms INTEGER, generation_ms INTEGER, upload_ms INTEGER
);
`)
// Existing queues keep their original settings when upgrading an installed service.
const taskColumns = new Set(db.query<{ name: string }, []>('PRAGMA table_info(tasks)').all().map(column => column.name))
if (!taskColumns.has('size')) db.run("ALTER TABLE tasks ADD COLUMN size TEXT NOT NULL DEFAULT '1024x1024'")
if (!taskColumns.has('quality')) db.run("ALTER TABLE tasks ADD COLUMN quality TEXT NOT NULL DEFAULT 'auto'")
if (!taskColumns.has('source')) {
  db.run("ALTER TABLE tasks ADD COLUMN source TEXT NOT NULL DEFAULT 'codex'")
  db.run("UPDATE tasks SET source='web' WHERE model='gpt-image-2'")
}
if (!taskColumns.has('upstream_model')) db.run('ALTER TABLE tasks ADD COLUMN upstream_model TEXT')
const modelColumns = new Set(db.query<{ name: string }, []>('PRAGMA table_info(image_model_config)').all().map(column => column.name))
if (!modelColumns.has('responses_model')) db.run("ALTER TABLE image_model_config ADD COLUMN responses_model TEXT NOT NULL DEFAULT 'gpt-6.1-sol'")
const imageColumns = new Set(db.query<{ name: string }, []>('PRAGMA table_info(images)').all().map(column => column.name))
if (!imageColumns.has('queued_at')) {
  db.run('ALTER TABLE images ADD COLUMN queued_at INTEGER')
  db.run('UPDATE images SET queued_at=(SELECT created FROM tasks WHERE tasks.id=images.task_id)')
}
// Upgrade the earlier single-key configuration into the normal account pool once.
db.transaction(() => {
  const legacy = db.query<{ secret: string }, []>('SELECT secret FROM openai_api_config WHERE id=1').get()
  if (!legacy) return
  const value = unseal<{ apiKey: string; concurrency: number }>(legacy.secret)
  if (value.apiKey) {
    const identity = hash(`openai:${value.apiKey}`)
    db.run("INSERT OR IGNORE INTO accounts(id,identity,name,source,plan,status,quota,slots,last_refresh,created,secret) VALUES(?,?,?,'openai','api','ready',NULL,?,?,?,?)", [id('acct'), identity, `OpenAI API · ${value.apiKey.slice(-4)}`, Math.min(30, Math.max(1, Number(value.concurrency) || 5)), Date.now(), Date.now(), seal({ api_key: value.apiKey })])
  }
  db.run('DELETE FROM openai_api_config WHERE id=1')
}).immediate()
export type Account = { id: string; identity: string; name: string; email: string | null; source: 'web' | 'codex' | 'openai'; plan: string; status: string; quota: number | null; slots: number; inflight: number; success: number; fail: number; cooldown_until: number; last_error: string | null; last_refresh: number | null; last_used: number; created: number; secret: string }
export type Task = { id: string; owner: string; client_id: string | null; fingerprint: string; prompt: string; model: string; source: 'web' | 'codex' | 'openai'; upstream_model: string | null; size: string; quality: string; n: number; refs: string; demo: number; status: string; created: number; updated: number; error: string | null }
export type ImageRow = { id: string; task_id: string; position: number; status: string; account_id: string | null; attempts: number; url: string | null; object_key: string | null; local_path: string | null; mime: string | null; bytes: number | null; error: string | null; queued_at: number | null; started: number | null; finished: number | null }
export type Settings = { queueLimit: number; jobTimeoutSeconds: number; refreshMinutes: number; storage: 'local' | 'oss'; publicBaseUrl: string; oss: { region: string; bucket: string; endpoint: string; accessKeyId: string; accessKeySecret: string; prefix: string; urlExpiry: number }; allowedImageHosts: string[] }
export const defaults: Settings = { queueLimit: 500, jobTimeoutSeconds: 600, refreshMinutes: 5, storage: 'local', publicBaseUrl: '', oss: { region: '', bucket: '', endpoint: '', accessKeyId: '', accessKeySecret: '', prefix: 'atelier', urlExpiry: 3600 }, allowedImageHosts: [] }
export function settings(): Settings {
  const row = db.query<{ secret: string }, []>('SELECT secret FROM settings WHERE id=1').get()
  if (!row) return structuredClone(defaults)
  // Concurrency is limited per account only; drop the global and per-task limits saved by earlier versions.
  const { globalConcurrency, taskConcurrency, ...value } = unseal(row.secret)
  return value
}
export function saveSettings(value: Settings) { db.run('INSERT INTO settings(id,secret) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET secret=excluded.secret', [seal(value)]) }
export function publicSettings() {
  const s = settings()
  return { ...s, oss: { ...s.oss, accessKeyId: s.oss.accessKeyId ? `****${s.oss.accessKeyId.slice(-4)}` : '', accessKeySecret: '', hasCredentials: !!s.oss.accessKeyId && !!s.oss.accessKeySecret } }
}
export function publicAccount(account: Account) {
  const { secret, identity, ...rest } = account
  const value = unseal(secret)
  return { ...rest, hasRefreshToken: !!value.refresh_token, keySuffix: account.source === 'openai' ? String(value.api_key || '').slice(-4) : null }
}
export const accounts = () => db.query<Account, []>('SELECT * FROM accounts ORDER BY created DESC').all()
export const getAccount = (value: string) => db.query<Account, [string]>('SELECT * FROM accounts WHERE id=?').get(value)
export const getTask = (value: string) => db.query<Task, [string]>('SELECT * FROM tasks WHERE id=?').get(value)
export const taskImages = (taskId: string) => db.query<ImageRow, [string]>('SELECT * FROM images WHERE task_id=? ORDER BY position').all(taskId)
export function publicTask(task: Task, hideExpired = false) {
  const rows = taskImages(task.id)
  return { ...task, refs: JSON.parse(task.refs), demo: !!task.demo, completed: rows.filter(i => i.status === 'success').length, failed: rows.filter(i => i.status === 'error').length, active: rows.filter(i => ['generating', 'uploading'].includes(i.status)).length, images: rows.map(({ local_path, ...row }) => hideExpired && !local_path && !row.object_key ? { ...row, url: null } : row) }
}
type FailureStage = 'generation' | 'upload' | 'reupload' | 'restart'

// Snapshot the attempt before a retry can clear its error and reset its timestamps.
export const failImage = db.transaction((imageId: string, message: string, stage: FailureStage, uploadStarted?: number) => {
  const failedAt = Date.now()
  const status = stage === 'upload' || stage === 'reupload' ? 'uploading' : 'generating'
  const image = db.query<ImageRow, [string, number, string, string]>(
    "UPDATE images SET status='error',error=?,finished=? WHERE id=? AND status=? RETURNING *"
  ).get(message, failedAt, imageId, status)
  if (!image) return // A cancelled image must not be logged by a late rejection.
  const task = getTask(image.task_id)!
  if (task.demo) return
  const elapsed = (start: number | null, end: number | null) => start != null && end != null ? Math.max(0, end - start) : null
  const waiting = stage === 'reupload' ? null : elapsed(image.queued_at, image.started)
  const generation = stage === 'generation' || stage === 'upload' ? elapsed(image.started, uploadStarted ?? failedAt) : null
  db.run(`INSERT INTO image_failures(failed_at,task_id,image_id,position,attempts,model,source,stage,reason,waiting_ms,generation_ms,upload_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, [failedAt, task.id, image.id, image.position, image.attempts, task.model, task.source,
    stage, failureReason(message), waiting, generation, elapsed(uploadStarted ?? null, failedAt)])
  // Sequence order also breaks ties when several images fail in the same millisecond.
  db.run('DELETE FROM image_failures WHERE id <= (SELECT id FROM image_failures ORDER BY id DESC LIMIT 1 OFFSET 10)')
})
export const recentFailures = () => db.query('SELECT * FROM image_failures ORDER BY id DESC LIMIT 10').all()

export function recoverInterruptedTasks() {
  db.run('UPDATE accounts SET inflight=0')
  db.run("UPDATE images SET status='uploading',error='服务重启，等待重传' WHERE status IN ('generating','uploading') AND local_path IS NOT NULL")
  const interrupted = db.query<{ id: string }, []>("SELECT id FROM images WHERE status='generating' AND local_path IS NULL ORDER BY rowid").all()
  for (const image of interrupted) failImage(image.id, '服务重启，生成结果未知。请确认上游后手动重试，避免重复生成。', 'restart')
  db.run("UPDATE tasks SET status='queued' WHERE status='running'")
  db.run('DELETE FROM sessions WHERE expires<?', [Date.now()])
}
