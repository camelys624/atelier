import { unlink } from 'node:fs/promises'
import { resolve } from 'node:path'
import { dataDir, getAccount, seal, settings, unseal, db, type Account } from './store'
import { modelConfiguration } from './image-models'

const children = new Set<ReturnType<typeof Bun.spawn>>()
class AdapterError extends Error { constructor(message: string, public kind: string) { super(message) } }
class AccountCredentialsChangedError extends Error {}
const NO_RESULT = '上游适配器未返回结果，请检查 Python 依赖或任务超时设置'
const EXITED = '上游适配器进程已退出，请检查 Python 依赖后重试'
// Extra wait beyond the job timeout before giving up on a request; ADAPTER_TIMEOUT_GRACE_MS only shortens it in tests.
const graceMs = () => Number(process.env.ADAPTER_TIMEOUT_GRACE_MS) || 15_000
/** A request that ran past its timeout. `settled` resolves once the worker has finished or dropped it; until then it may still be running upstream. */
export class AdapterTimeoutError extends Error { constructor(message: string, public settled: Promise<void>) { super(message) } }
const command = (...args: string[]) => [process.env.PYTHON_BIN || 'python3', resolve('adapter/bridge.py'), ...args]
const pythonEnv = () => ({ ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1' })

// Each Python process costs ~50 MB before doing any work, and a request mostly waits on upstream.
// A few long-lived workers run requests on threads instead; ADAPTER_POOL=0 restores one process per request.
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; cleanup: () => void; payload: Record<string, unknown>; abandoned?: () => void }
type Worker = { child: Bun.Subprocess<'pipe', 'pipe', 'ignore'>; pending: Map<number, Pending>; draining: boolean }
const workers = new Set<Worker>()
let nextRequest = 0
const maxWorkers = () => Math.max(1, Number(process.env.ADAPTER_WORKERS) || 4)

export function stopAdapters() {
  for (const child of children) child.kill('SIGTERM')
  for (const worker of workers) { worker.draining = true; worker.child.kill('SIGTERM') }
  workers.clear()
}
export function adapterStats() {
  return { mode: process.env.ADAPTER_POOL === '0' ? 'process-per-request' : 'pool', workers: [...workers].map(w => ({ pid: w.child.pid, pending: w.pending.size, draining: w.draining })) }
}
// Once a draining worker only holds timed-out requests, stop it: that ends those threads instead of letting them finish upstream.
function retire(worker: Worker) { if (worker.draining && [...worker.pending.values()].every(request => request.abandoned)) worker.child.kill('SIGTERM') }
function settleLate(request: Pending, message: any) {
  // The caller already gave up on this result, but a rotated token must still be kept.
  if (typeof request.payload.accountId === 'string') updateCredentials(request.payload.accountId, message.credentials, request.payload.account)
  request.abandoned!()
}
function startWorker() {
  const child = Bun.spawn(command('--worker'), { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env: pythonEnv() })
  const worker: Worker = { child, pending: new Map(), draining: false }
  workers.add(worker)
  void (async () => {
    const decoder = new TextDecoder(), reader = child.stdout.getReader()
    let buffer = ''
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      buffer += decoder.decode(chunk.value, { stream: true })
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        let message
        try { message = JSON.parse(line) } catch { continue }
        const request = worker.pending.get(message.id)
        if (!request) continue
        worker.pending.delete(message.id); request.cleanup()
        if (request.abandoned) settleLate(request, message); else request.resolve(message)
      }
      retire(worker)
    }
  })().catch(() => {}).finally(() => {
    // stdout closes when the process exits: fail whatever it still owed.
    workers.delete(worker)
    for (const request of worker.pending.values()) { request.cleanup(); if (request.abandoned) request.abandoned(); else request.reject(new Error(EXITED)) }
    worker.pending.clear()
  })
  return worker
}
function pickWorker() {
  let best: Worker | undefined, live = 0
  for (const worker of workers) {
    if (worker.draining) continue
    live++
    if (!best || worker.pending.size < best.pending.size) best = worker
  }
  return best && (!best.pending.size || live >= maxWorkers()) ? best : startWorker()
}
function pooled(payload: Record<string, unknown>, timeoutSeconds: number, signal?: AbortSignal): Promise<any> {
  const worker = pickWorker(), id = ++nextRequest
  return new Promise((resolve, reject) => {
    const abandon = (message: string) => {
      request.cleanup()
      // Drain this worker so it can be retired without interrupting unrelated requests.
      const settled = new Promise<void>(done => { request.abandoned = done })
      worker.draining = true
      reject(new AdapterTimeoutError(message, settled))
      retire(worker)
    }
    const abort = () => abandon('已强制取消生图请求')
    const timer = setTimeout(() => abandon(`生成超过 ${timeoutSeconds} 秒未返回结果，已判为失败；上游可能仍在处理，结束前不能重试`), timeoutSeconds * 1000 + graceMs())
    const request: Pending = { resolve, reject, payload, cleanup: () => { clearTimeout(timer); signal?.removeEventListener('abort', abort) } }
    worker.pending.set(id, request)
    signal?.addEventListener('abort', abort, { once: true })
    try { worker.child.stdin.write(JSON.stringify({ id, payload }) + '\n'); void worker.child.stdin.flush() }
    catch { worker.pending.delete(id); request.cleanup(); reject(new Error(EXITED)) }
  })
}
async function spawned(payload: Record<string, unknown>, timeoutSeconds: number, signal?: AbortSignal) {
  const child = Bun.spawn(command(), { stdin: new Blob([JSON.stringify(payload)]), stdout: 'pipe', stderr: 'ignore', env: pythonEnv() })
  const kill = () => child.kill('SIGKILL')
  const timer = setTimeout(kill, timeoutSeconds * 1000 + graceMs())
  signal?.addEventListener('abort', kill, { once: true })
  children.add(child)
  try {
    const [raw] = await Promise.all([new Response(child.stdout).text(), child.exited])
    try { return JSON.parse(raw) } catch { throw new Error(NO_RESULT) }
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', kill); children.delete(child) }
}

export async function bridge(payload: Record<string, unknown>, timeoutSeconds = settings().jobTimeoutSeconds, signal?: AbortSignal): Promise<any> {
  signal?.throwIfAborted()
  if (typeof payload.accountId === 'string' && payload.account && payload.action !== 'renew') {
    payload = { ...payload, account: await preparedCredentials(payload.accountId) }
  }
  signal?.throwIfAborted()
  const result = process.env.ADAPTER_POOL === '0' ? await spawned(payload, timeoutSeconds, signal) : await pooled(payload, timeoutSeconds, signal)
  if (typeof payload.accountId === 'string') {
    const accepted = updateCredentials(payload.accountId, result.credentials, payload.account)
    if (payload.action === 'refresh' && accepted === false) throw new AccountCredentialsChangedError()
  }
  if (!result.ok) {
    throw new AdapterError(result.error || '上游请求失败', result.error_kind || 'upstream')
  }
  return result
}
export function credentials(account: Account) {
  return { ...unseal(account.secret), source_type: account.source, type: account.plan, email: account.email }
}
export function updateCredentials(accountId: string, values: any, expected?: any) {
  const current = getAccount(accountId)
  if (!current) return false
  if (!values) return
  const saved = unseal<Record<string, unknown>>(current.secret)
  // A slow request may return the credentials it started with after a newer
  // request (or a reauthorization) has already saved a rotated token.
  if (expected && (saved.access_token !== expected.access_token || saved.refresh_token !== expected.refresh_token)) return false
  db.run('UPDATE accounts SET secret=? WHERE id=?', [seal({ ...saved, ...values }), accountId])
  return true
}
const renewing = new Map<string, Promise<unknown>>()
async function preparedCredentials(accountId: string) {
  const pending = renewing.get(accountId)
  if (pending) await pending
  const account = getAccount(accountId)
  if (!account) throw new Error('账号不存在')
  const values = credentials(account)
  let expiry = Number(values.expires_at || 0)
  if (!expiry) {
    try { expiry = Number(JSON.parse(Buffer.from(values.access_token.split('.')[1], 'base64url').toString()).exp || 0) } catch {}
  }
  if (values.refresh_token && expiry < Date.now() / 1000 + 300) {
    let renewal = renewing.get(accountId)
    if (!renewal) {
      renewal = bridge({ action: 'renew', accountId, account: values }, 45)
      renewing.set(accountId, renewal)
    }
    try { await renewal } finally { if (renewing.get(accountId) === renewal) renewing.delete(accountId) }
  }
  const latest = getAccount(accountId)
  if (!latest) throw new Error('账号不存在')
  return credentials(latest)
}
const refreshing = new Set<string>()
export async function refreshAccount(accountId: string): Promise<void> {
  if (refreshing.has(accountId)) return
  const account = getAccount(accountId)
  if (!account || account.source === 'openai' || account.inflight > 0 || account.status === 'disabled') return
  refreshing.add(accountId)
  let credentialsChanged = false
  db.run("UPDATE accounts SET status='refreshing' WHERE id=? AND status!='disabled'", [accountId])
  try {
    const result = await bridge({ action: 'refresh', accountId, account: credentials(account) }, 90)
    const info = result.info
    // The reference adapter reports web image quota. Do not pretend it is Codex's quota.
    const quota = account.source === 'codex' ? null : Number(info.quota || 0)
    db.run("UPDATE accounts SET email=?,plan=?,quota=?,status=CASE WHEN status='disabled' THEN 'disabled' ELSE ? END,last_refresh=?,last_error=NULL,cooldown_until=0 WHERE id=?", [info.email || account.email, info.type || 'unknown', quota, quota === 0 ? 'limited' : 'ready', Date.now(), accountId])
  } catch (error) {
    // Reauthorization may finish while an old read-only check is still running.
    // Preserve the new account state and verify its new credentials once it ends.
    if (error instanceof AccountCredentialsChangedError) { credentialsChanged = true; return }
    const network = error instanceof AdapterError && error.kind === 'network'
    const message = network ? `账号验证时网络连接失败，约30秒后自动重试：${safeError(error)}` : safeError(error)
    db.run("UPDATE accounts SET status=CASE WHEN status='disabled' THEN 'disabled' ELSE 'error' END,last_error=?,last_refresh=?,cooldown_until=? WHERE id=?", [message, Date.now(), network ? Date.now() + 30_000 : 0, accountId])
    console.warn(JSON.stringify({ event: 'account_verification_failed', time: new Date().toISOString(), accountId, kind: network ? 'network' : 'upstream', message }))
    if (network) throw new Error(message)
    throw error
  } finally { refreshing.delete(accountId); if (credentialsChanged) await refreshAccount(accountId) }
}
export function safeError(error: unknown) {
  return String(error instanceof Error ? error.message : error).replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').replace(/eyJ[A-Za-z0-9_.-]{30,}/g, '[redacted]').replace(/https?:\/\/[^\s]+/g, '[upstream]').slice(0, 350)
}
export async function generateImage(account: Account, request: { prompt: string; model: string; size: string; quality: string; images: string[]; imageId: string; attempt: number; source: string }, signal?: AbortSignal) {
  // Each attempt writes its own file, so a timed-out attempt that finishes late can never overwrite a retry.
  const output = resolve(dataDir, 'spool', `${request.imageId}.${request.attempt}.png`)
  const discard = () => Promise.all([output, output.replace(/\.png$/, '.part')].map(path => unlink(path).catch(() => {})))
  try {
    const result = await bridge({ action: 'generate', accountId: account.id, account: credentials(account), source: request.source, prompt: request.prompt, model: request.model, responses_model: modelConfiguration().responsesModel, size: request.size, quality: request.quality, images: request.images, output, timeout: settings().jobTimeoutSeconds }, undefined, signal)
    return { path: output, mime: result.mime || 'image/png', bytes: result.bytes }
  } catch (error) {
    void (error instanceof AdapterTimeoutError ? error.settled.then(discard) : discard())
    throw error
  }
}
