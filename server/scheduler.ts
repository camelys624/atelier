import { mkdirSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { resolve } from 'node:path'
import { db, dataDir, settings, accounts, getAccount, getTask, taskImages, failImage, id, hash, type Account, type ImageRow, type Task } from './store'
import { AdapterTimeoutError, generateImage, refreshAccount, safeError } from './adapter'
import { fetchReference } from './network'
import { persistImage, cleanupUploadedFile } from './storage'
import { accountSource, isUploadedReference, uploadedReferenceFile } from './image-input'
import { CODEX_IMAGE_PLANS, needsAccountRefresh } from './account-policy'
import { modelConfiguration } from './image-models'
import { generateOpenAIImage, OpenAIImageTimeoutError, OpenAIRequestError, withOpenAIImageTimeout } from './openai'

mkdirSync(resolve(dataDir, 'spool'), { recursive: true, mode: 0o700 })
const running = new Map<string, AbortController>()
const refreshing = new Set<string>()
// Images whose timed-out attempt may still be running upstream; they cannot be retried until it ends.
const settling = new Map<string, { taskId: string; accountId: string; cooldownUntil: number }>()
let timer: ReturnType<typeof setInterval> | undefined
let stopped = false
export const baseUrl = () => (process.env.BASE_URL || `http://127.0.0.1:${process.env.PORT || 3080}`).replace(/\/$/, '')
export function updateTaskStatus(taskId: string) {
  const task = getTask(taskId)
  if (!task || task.status === 'cancelled') return
  const rows = taskImages(taskId)
  const success = rows.filter(i => i.status === 'success').length
  const pending = rows.some(i => ['queued', 'generating', 'uploading'].includes(i.status))
  const active = rows.some(i => ['generating', 'uploading'].includes(i.status))
  const status = pending ? (active ? 'running' : 'queued') : success === rows.length ? 'success' : success ? 'partial' : 'error'
  db.run('UPDATE tasks SET status=?,updated=? WHERE id=?', [status, Date.now(), taskId])
}
type TaskInput = { owner: string; prompt: string; model: string; n: number; refs: string[]; size?: string; quality?: string; demo?: boolean; clientId?: string }
export function taskFingerprint(input: Omit<TaskInput, 'owner'>) {
  const values: unknown[] = [input.prompt, input.model, input.n, input.refs, !!input.demo]
  // Preserve fingerprints of requests submitted before size/quality were supported.
  if ((input.size || '1024x1024') !== '1024x1024' || (input.quality || 'auto') !== 'auto') values.push(input.size || '1024x1024', input.quality || 'auto')
  return hash(JSON.stringify(values))
}
export function submitTask(input: TaskInput) {
  const fingerprint = taskFingerprint(input)
  return db.transaction(() => {
    if (input.clientId) {
      const existing = db.query<Task, [string, string]>('SELECT * FROM tasks WHERE owner=? AND client_id=?').get(input.owner, input.clientId)
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new Error('这个幂等标识已用于不同请求，请使用新的标识')
        return existing
      }
    }
    const queued = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM images WHERE status IN ('queued','generating','uploading')").get()!.count
    if (queued + input.n > settings().queueLimit) throw new Error('队列已满，请稍后重试')
    const taskId = id('task'), now = Date.now()
    const model = modelConfiguration().models.find(model => model.id === input.model)
    db.run('INSERT INTO tasks(id,owner,client_id,fingerprint,prompt,model,n,refs,demo,created,updated,size,quality,source,upstream_model) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', [taskId, input.owner, input.clientId || null, fingerprint, input.prompt, input.model, input.n, JSON.stringify(input.refs), input.demo ? 1 : 0, now, now, input.size || '1024x1024', input.quality || 'auto', model?.source || accountSource(input.model), model?.upstreamModel || input.model])
    for (let i = 0; i < input.n; i++) db.run('INSERT INTO images(id,task_id,position,queued_at) VALUES(?,?,?,?)', [id('img'), taskId, i, now])
    return getTask(taskId)!
  }).immediate()
}
export function claimImage(): { image: ImageRow; task: Task; account: Account | null } | null {
  return db.transaction(() => {
    const candidates = db.query<ImageRow, []>("SELECT i.* FROM images i JOIN tasks t ON t.id=i.task_id WHERE i.status='queued' AND t.status IN ('queued','running') ORDER BY t.created,t.rowid,i.position LIMIT 500").all()
    for (const image of candidates) {
      const task = getTask(image.task_id)!
      let account: Account | null = null
      if (!task.demo) {
        const source = task.source
        // Web models accept Codex accounts too; dispatch then uses the web protocol, not Codex image quota.
        const sources = source === 'web' ? ['web', 'codex'] : [source]
        // Least-loaded first (inflight relative to slots), then least recently used, so work spreads before any account stacks up.
        account = db.query<Account, (string | number)[]>(`SELECT * FROM accounts WHERE source IN (${sources.map(() => '?').join(',')}) AND status='ready' AND inflight<slots AND (quota IS NULL OR quota>inflight) AND cooldown_until<=? AND (?!='codex' OR source!='codex' OR lower(trim(plan)) IN (${CODEX_IMAGE_PLANS.map(() => '?').join(',')})) ORDER BY CAST(inflight AS REAL)/slots,inflight,last_used,created LIMIT 1`).get(...sources, Date.now(), source, ...CODEX_IMAGE_PLANS)
        if (!account) continue
        db.run('UPDATE accounts SET inflight=inflight+1,last_used=? WHERE id=?', [Date.now(), account.id])
      }
      db.run("UPDATE images SET status='generating',account_id=?,attempts=attempts+1,started=?,error=NULL WHERE id=?", [account?.id || null, Date.now(), image.id])
      db.run("UPDATE tasks SET status='running',updated=? WHERE id=?", [Date.now(), task.id])
      return { image: { ...image, status: 'generating', attempts: image.attempts + 1 }, task, account }
    }
    return null
  }).immediate()
}
async function demoImage(imageId: string, index: number) {
  const palettes = [['#e8e1d6', '#b58f6d', '#4d5b4b'], ['#dce5dc', '#96ad99', '#2d4a40'], ['#ece0dc', '#c0876e', '#4a3935'], ['#dce2ed', '#8d9bb3', '#333c4c']]
  const p = palettes[index % palettes.length]
  const path = resolve(dataDir, 'spool', `${imageId}.svg`)
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 1100"><defs><linearGradient id="a" x2="1" y2="1"><stop stop-color="${p[0]}"/><stop offset="1" stop-color="${p[1]}"/></linearGradient><filter id="s"><feGaussianBlur stdDeviation="20"/></filter></defs><rect width="900" height="1100" fill="url(#a)"/><circle cx="690" cy="280" r="225" fill="${p[0]}" opacity=".65"/><ellipse cx="450" cy="880" rx="235" ry="35" fill="${p[2]}" opacity=".2" filter="url(#s)"/><rect x="300" y="360" width="300" height="480" rx="130" fill="${p[2]}"/><rect x="338" y="480" width="224" height="200" rx="4" fill="${p[0]}"/><text x="450" y="570" text-anchor="middle" fill="${p[2]}" font-family="serif" font-size="40" letter-spacing="7">ATELIER</text><text x="450" y="610" text-anchor="middle" fill="${p[2]}" font-family="sans-serif" font-size="13" letter-spacing="4">IMAGE SERVICE</text><text x="50" y="1035" fill="${p[2]}" font-family="sans-serif" font-size="17" opacity=".65">LOCAL DEMO · ${String(index + 1).padStart(2, '0')} / SYNTHETIC PREVIEW</text></svg>`
  await Bun.sleep(650 + (index % 3) * 250)
  await Bun.write(path, svg)
  return { path, mime: 'image/svg+xml', bytes: Buffer.byteLength(svg) }
}
async function upload(imageId: string, signal: AbortSignal) {
  const image = db.query<ImageRow, [string]>('SELECT * FROM images WHERE id=?').get(imageId)!
  // Demo previews stay local and never pretend to test OSS credentials.
  const task = getTask(image.task_id)!
  try {
    const result = task.demo ? { url: `${baseUrl()}/media/${imageId}`, key: '', discard: undefined } : await persistImage(image, baseUrl(), signal)
    const { changes } = db.run("UPDATE images SET status='success',url=?,object_key=?,finished=?,error=NULL WHERE id=? AND status='uploading'", [result.url, result.key || null, Date.now(), image.id])
    if (!changes) await result.discard?.().catch(error => console.warn('清理已取消的图片上传失败', image.id, safeError(error)))
    else if (!task.demo) await cleanupUploadedFile(image)
  } finally {
    if (signal.aborted && image.local_path) await unlink(image.local_path).catch(() => {})
  }
}
async function generate(job: NonNullable<ReturnType<typeof claimImage>>, signal: AbortSignal) {
  const { image, account, task } = job
  if (task.demo) return demoImage(image.id, image.position)
  let attemptEnded = Promise.resolve()
  // Reference images go to the adapter as file paths; URL references are downloaded to the spool for this attempt.
  const refs: string[] = [], downloaded: string[] = []
  try {
    for (const [index, reference] of (JSON.parse(task.refs) as string[]).entries()) {
      signal.throwIfAborted()
      if (isUploadedReference(reference)) { refs.push(await uploadedReferenceFile(reference)); continue }
      const path = resolve(dataDir, 'spool', `${image.id}.${image.attempts}.ref${index}`)
      downloaded.push(path)
      await fetchReference(reference, path, signal)
      refs.push(path)
    }
    const request = { prompt: task.prompt, model: task.upstream_model || task.model, size: task.size, quality: task.quality, images: refs, imageId: image.id, attempt: image.attempts, source: task.source }
    signal.throwIfAborted()
    if (task.source === 'openai') return await generateOpenAIImage(account!, { ...request, owner: task.owner }, signal)
    return await generateImage(account!, request, signal)
  } catch (error) {
    if (error instanceof AdapterTimeoutError) attemptEnded = error.settled
    throw error
  } finally {
    void attemptEnded.then(() => Promise.all(downloaded.map(path => unlink(path).catch(() => {}))))
  }
}
async function execute(job: NonNullable<ReturnType<typeof claimImage>>, signal: AbortSignal) {
  const { image, account, task } = job
  let uploadStarted: number | undefined
  try {
    const result = !task.demo && task.source === 'openai' ? await withOpenAIImageTimeout(deadline => generate(job, deadline), signal) : await generate(job, signal)
    if (signal.aborted) { await unlink(result.path).catch(() => {}); return }
    db.transaction(() => {
      db.run("UPDATE images SET status='uploading',local_path=?,mime=?,bytes=? WHERE id=?", [result.path, result.mime, result.bytes, image.id])
      if (account) db.run("UPDATE accounts SET inflight=MAX(0,inflight-1),success=success+1,quota=CASE WHEN quota IS NULL THEN NULL ELSE MAX(0,quota-1) END,status=CASE WHEN status='disabled' THEN 'disabled' WHEN quota=1 THEN 'limited' ELSE status END WHERE id=?", [account.id])
    }).immediate()
    uploadStarted = Date.now()
    await upload(image.id, signal)
  } catch (error) {
    if (signal.aborted) return
    const message = safeError(error)
    failImage(image.id, message, uploadStarted == null ? 'generation' : 'upload', uploadStarted)
    if (uploadStarted != null) return // Generation already released the account slot.
    const adapterTimedOut = error instanceof AdapterTimeoutError
    const openAITimedOut = error instanceof OpenAIImageTimeoutError
    const invalidKey = account?.source === 'openai' && error instanceof OpenAIRequestError && error.status === 401
    const cooldownUntil = Date.now() + 60_000
    if (account) db.run(`UPDATE accounts SET fail=fail+1,cooldown_until=COALESCE(?,cooldown_until),last_error=?,status=CASE WHEN status='disabled' THEN 'disabled' WHEN ? THEN 'error' ELSE status END${adapterTimedOut ? '' : ',inflight=MAX(0,inflight-1)'} WHERE id=?`, [openAITimedOut ? null : cooldownUntil, message, invalidKey ? 1 : 0, account.id])
    if (adapterTimedOut && account) {
      // The attempt may still be generating upstream: keep its account slot and block retries until the adapter lets it go.
      settling.set(image.id, { taskId: task.id, accountId: account.id, cooldownUntil })
      void error.settled.then(() => {
        if (!settling.delete(image.id)) return // Force cancellation already released this slot.
        db.run('UPDATE accounts SET inflight=MAX(0,inflight-1) WHERE id=?', [account.id])
        void pump()
      })
    }
  } finally {
    running.delete(image.id)
    updateTaskStatus(task.id)
    void pump()
  }
}
let pumping = false
export async function pump() {
  if (pumping || stopped) return
  pumping = true
  try {
    // Recover uploads separately: a persisted result must never be regenerated.
    for (const image of db.query<ImageRow, []>("SELECT * FROM images WHERE status='uploading'").all()) {
      if (running.has(image.id)) continue
      const controller = new AbortController()
      running.set(image.id, controller)
      const uploadStarted = Date.now()
      void upload(image.id, controller.signal)
        .catch(error => failImage(image.id, safeError(error), 'reupload', uploadStarted))
        .finally(() => { running.delete(image.id); updateTaskStatus(image.task_id) })
    }
    // Account slots are the only concurrency limit; claim until no queued image has a free account.
    for (let job = claimImage(); job; job = claimImage()) {
      const controller = new AbortController()
      running.set(job.image.id, controller)
      void execute(job, controller.signal)
    }
    for (const task of db.query<Task, []>("SELECT * FROM tasks WHERE status IN ('queued','running')").all()) updateTaskStatus(task.id)
  } finally { pumping = false }
}
export function isForceCancellable(image: Pick<ImageRow, 'id' | 'status'>) {
  return ['queued', 'generating', 'uploading'].includes(image.status) || settling.has(image.id)
}
export function forceCancellableTaskIds() {
  const pending = db.query<{ task_id: string }, []>("SELECT DISTINCT task_id FROM images WHERE status IN ('queued','generating','uploading')").all()
  return new Set([...pending.map(image => image.task_id), ...Array.from(settling.values(), attempt => attempt.taskId)])
}
export function forceCancelTasks(taskIds: string[]) {
  const cancelled: string[] = [], skipped: string[] = [], cancelledImages: ImageRow[] = []
  db.transaction(() => {
    const now = Date.now()
    for (const taskId of new Set(taskIds)) {
      const images = taskImages(taskId).filter(isForceCancellable)
      if (!images.length) { skipped.push(taskId); continue }
      for (const image of images) {
        db.run("UPDATE images SET status='cancelled',finished=?,local_path=NULL,url=NULL,object_key=NULL,error=NULL WHERE id=?", [now, image.id])
        const timedOut = settling.get(image.id)
        if (timedOut) {
          db.run('UPDATE accounts SET inflight=MAX(0,inflight-1),cooldown_until=CASE WHEN cooldown_until=? THEN 0 ELSE cooldown_until END WHERE id=?', [timedOut.cooldownUntil, timedOut.accountId])
        } else if (image.status === 'generating' && image.account_id) {
          db.run('UPDATE accounts SET inflight=MAX(0,inflight-1) WHERE id=?', [image.account_id])
        }
      }
      db.run("UPDATE tasks SET status='cancelled',updated=? WHERE id=?", [now, taskId])
      cancelled.push(taskId)
      cancelledImages.push(...images)
    }
  }).immediate()
  for (const image of cancelledImages) {
    settling.delete(image.id)
    const controller = running.get(image.id)
    if (controller) controller.abort()
    else if (image.local_path) void unlink(image.local_path).catch(() => {})
  }
  if (cancelled.length) void pump()
  return { cancelled, skipped }
}
export function retryTask(taskId: string) {
  if (getTask(taskId)?.status === 'cancelled') throw new Error('已取消的任务无法重试，请新建任务')
  const failed = taskImages(taskId).filter(i => i.status === 'error')
  if (failed.some(i => settling.has(i.id))) throw new Error('有图片的上一次尝试超时后仍在结束中，请稍后再重试，避免重复生成')
  const count = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM images WHERE status IN ('queued','generating','uploading')").get()!.count
  if (count + failed.length > settings().queueLimit) throw new Error('队列已满')
  const now = Date.now()
  for (const image of failed) db.run('UPDATE images SET status=?,error=NULL,finished=NULL,queued_at=?,started=? WHERE id=?', [image.local_path ? 'uploading' : 'queued', now, image.local_path ? now : null, image.id])
  updateTaskStatus(taskId)
  void pump()
}
export function startScheduler() {
  timer = setInterval(() => void pump(), 500)
  setInterval(() => {
    const now = Date.now()
    const batch = accounts().filter(a => needsAccountRefresh(a, now, settings().refreshMinutes) && !refreshing.has(a.id)).sort((a, b) => (a.last_refresh || 0) - (b.last_refresh || 0)).slice(0, Math.max(0, 3 - refreshing.size))
    for (const account of batch) {
      refreshing.add(account.id)
      void refreshAccount(account.id).catch(() => {}).finally(() => refreshing.delete(account.id))
    }
  }, 15_000)
  void pump()
}
export function stopScheduler() { stopped = true; if (timer) clearInterval(timer) }
