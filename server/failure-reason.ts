// Provider errors can echo prompts, credentials, signed URLs and local paths.
// Only persist known diagnostics in the admin log, never the raw response.
export function failureReason(message: string) {
  const timeout = message.match(/^(?:OpenAI API 生图|生成)超过 (\d{1,5}) 秒/)
  if (timeout) return `生成超过 ${timeout[1]} 秒`
  const http = message.match(/\bHTTP\s+([1-5]\d{2})\b/i)
  const status = http ? `（HTTP ${http[1]}）` : ''
  if (message.startsWith('读取参考图失败')) return '参考图下载失败' + status
  if (/content_policy_violation|moderation_blocked|safety system/i.test(message)) return '内容审核未通过' + status
  if (/quota|rate.limit|额度/i.test(message)) return '额度不足或请求受限' + status
  if (/token invalidated|unauthorized|凭证/i.test(message)) return '账号凭证异常' + status
  const code = message.match(/\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENOSPC|ENOENT|EACCES|AccessDenied|SignatureDoesNotMatch|NoSuchBucket|InvalidAccessKeyId)\b/)
  if (code) return code[1] + status
  if (http) return '请求失败' + status
  if (message.startsWith('服务重启')) return '服务重启，生成结果未知'
  if (/超时|timeout|timed out/i.test(message)) return '请求超时'
  if (/连接中断|connection|network|socket/i.test(message)) return '网络连接异常'
  if (/参考图/.test(message)) return '参考图读取或校验失败'
  if (/未返回有效的图片|未返回 PNG|上游未生成图片|上游未返回图片结果/.test(message)) return '上游未返回有效图片'
  if (/适配器/.test(message)) return '适配器退出或未返回结果'
  return '其他错误，请查看任务详情'
}
