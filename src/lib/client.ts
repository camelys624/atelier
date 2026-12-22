export async function api<T = any>(path: string, data?: unknown, method?: string): Promise<T> {
  const response = await fetch(path, { credentials: 'same-origin', method: method || (data === undefined ? 'GET' : 'POST'), headers: data === undefined ? undefined : { 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) })
  const result = await response.json()
  if (!response.ok) throw Object.assign(new Error(result.error?.message || '请求失败'), { status: response.status })
  return result
}
// Matches MAX_ACCOUNT_SLOTS in server/account-policy.ts.
export const MAX_ACCOUNT_SLOTS = 30
export type Account = { id: string; name: string; email: string | null; source: 'web' | 'codex' | 'openai'; plan: string; status: string; quota: number | null; slots: number; inflight: number; success: number; fail: number; last_error: string | null; last_refresh: number | null; cooldown_until: number; hasRefreshToken: boolean; keySuffix?: string | null }
export type ImageResult = { id: string; status: string; position: number; url: string | null; error: string | null; bytes: number | null; queued_at: number | null; started: number | null; finished: number | null }
export type Task = { id: string; prompt: string; model: string; n: number; status: string; created: number; updated: number; demo: boolean; refs: string[]; completed: number; failed: number; active: number; forceCancellable: boolean; images: ImageResult[] }
export type ApiKey = { id: string; name: string; prefix: string; enabled: number; created: number; last_used: number | null }
export type Settings = { queueLimit: number; jobTimeoutSeconds: number; refreshMinutes: number; storage: 'local' | 'oss'; publicBaseUrl: string; allowedImageHosts: string[]; oss: { region: string; bucket: string; endpoint: string; accessKeyId: string; accessKeySecret: string; prefix: string; urlExpiry: number; hasCredentials: boolean } }
export type Model = { id: string; name: string; source: 'web' | 'codex' | 'openai'; upstreamModel?: string; description: string; accounts: number; sizes: string[]; qualities: string[]; enabled: boolean; isDefault: boolean }
export const modelSourceLabel = (source: Model['source']) => ({ web: 'ChatGPT 网页', codex: 'Codex', openai: 'OpenAI API' })[source]
export const preferredModel = (models: Model[]) => (models.find(m => m.isDefault && m.accounts > 0) || models.find(m => m.accounts > 0) || models.find(m => m.isDefault) || models[0])?.id || 'gpt-image-2'
export type ImageFailure = {
  id: number; failed_at: number; task_id: string; image_id: string; position: number; attempts: number
  source: Model['source']; model: string; stage: 'generation' | 'upload' | 'reupload' | 'restart'; reason: string
  waiting_ms: number | null; generation_ms: number | null; upload_ms: number | null
}
export type Snapshot = { accounts: Account[]; tasks: Task[]; olderActiveTasks: Task[]; recentFailures: ImageFailure[]; keys: ApiKey[]; settings: Settings; counts: Record<string, number>; delivered: Record<string, number>; models: Model[]; configuredModels: Model[]; responsesModel: string; hourly: { hour: number; count: number }[]; serverTime: number; baseUrl: string }
export type DeviceAuthorization = { id: string; status: 'pending' | 'exchanging' | 'success' | 'failed' | 'expired' | 'cancelled'; verificationUrl: string; userCode: string; expires: number; pollInterval: number; error: string | null; accountId: string | null; accountStatus: string | null; accountName: string | null; targetAccountId: string | null }
