import OSS from 'ali-oss'
import { resolve } from 'node:path'
import { stat, unlink } from 'node:fs/promises'
import { settings, type ImageRow } from './store'
import { HttpError } from './http'
import { withImageTransfer, withThumbnail } from './image-transfers'

export function ossClient() {
  const s = settings(), o = s.oss
  if (!o.region || !o.bucket || !o.accessKeyId || !o.accessKeySecret) throw new Error('请先填写完整的 OSS 配置')
  if (o.endpoint && !/^https:\/\/[A-Za-z0-9.-]+(?::443)?\/?$/.test(o.endpoint)) throw new Error('OSS Endpoint 必须是 HTTPS 域名')
  return new OSS({ region: o.region, bucket: o.bucket, accessKeyId: o.accessKeyId, accessKeySecret: o.accessKeySecret, ...(o.endpoint ? { endpoint: o.endpoint } : {}), secure: true, timeout: '60s' })
}
export async function persistImage(image: ImageRow, baseUrl: string, signal: AbortSignal) {
  if (!image.local_path) throw new Error('本地结果文件不存在')
  const s = settings()
  if (s.storage === 'local') return { url: `${baseUrl}/media/${image.id}`, key: '' }
  const client = ossClient()
  const prefix = s.oss.prefix.replace(/^\/+|\/+$/g, '') || 'atelier'
  const extension = image.mime === 'image/svg+xml' ? 'svg' : 'png'
  const key = image.object_key || `${prefix}/${new Date().toISOString().slice(0, 10)}/${image.task_id}/${image.id}.${extension}`
  // Stream from disk; never hold the whole seven-image task in Bun memory.
  await withImageTransfer(() => {
    signal.throwIfAborted()
    return client.put(key, resolve(image.local_path!), { headers: { 'Content-Type': image.mime || 'image/png' } })
  })
  const url = s.publicBaseUrl ? `${s.publicBaseUrl.replace(/\/$/, '')}/${key}` : await client.signatureUrl(key, { expires: s.oss.urlExpiry })
  return { url, key, discard: () => client.delete(key) }
}
export async function imageUrl(image: Pick<ImageRow, 'url' | 'object_key'>) {
  const s = settings()
  if (!image.object_key || s.storage !== 'oss' || s.publicBaseUrl) return image.url
  return ossClient().signatureUrl(image.object_key, { expires: s.oss.urlExpiry })
}
export function demoPalette(index: number) {
  const palettes = [['#e8e1d6', '#b58f6d', '#4d5b4b'], ['#dce5dc', '#96ad99', '#2d4a40'], ['#ece0dc', '#c0876e', '#4a3935'], ['#dce2ed', '#8d9bb3', '#333c4c']]
  return palettes[index % palettes.length]
}

export async function imageThumbnail(image: ImageRow, size: 96 | 320): Promise<Blob> {
  if (image.object_key) {
    const key = image.object_key
    // Request a processed object directly, without fetching a stored URL or exposing a rotating signature.
    return withThumbnail(async () => {
      try {
        const process = `image/resize,m_lfit,w_${size},h_${size},limit_1/format,webp/quality,q_75`
        const { content } = await ossClient().get(key, null, { process, timeout: 10_000 })
        const bytes = Buffer.from(content)
        const meta = await new Bun.Image(bytes).metadata()
        if (meta.format !== 'webp' || Math.max(meta.width, meta.height) > size) throw new Error('未返回缩略图')
        return new Blob([bytes], { type: 'image/webp' })
      } catch { throw new HttpError(502, 'OSS 缩略图不可用') }
    })
  }
  if (!image.local_path) throw new HttpError(404, '本地图片已清理')
  const file = Bun.file(image.local_path)
  if (!await file.exists()) throw new HttpError(404, '本地图片已清理')
  if (image.mime === 'image/svg+xml') {
    // The local demo uses a fixed SVG. Render a small facsimile without serving the source SVG.
    const [light, dark, bottle] = demoPalette(image.position)
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(size * 9 / 11)}" height="${size}" viewBox="0 0 90 110"><rect width="90" height="110" fill="${dark}"/><circle cx="69" cy="28" r="22" fill="${light}"/><rect x="30" y="36" width="30" height="48" rx="13" fill="${bottle}"/><rect x="34" y="48" width="22" height="20" fill="${light}"/></svg>`
    return new Blob([svg], { type: 'image/svg+xml' })
  }
  return withThumbnail(async () => {
    try {
      return await new Bun.Image(file, { maxPixels: 4096 * 4096 })
        .resize(size, size, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 75 }).blob()
    } catch { throw new HttpError(422, '无法生成缩略图') }
  })
}

export async function imageBase64(image: Pick<ImageRow, 'local_path' | 'object_key'>) {
  // Read the stored object directly; never fetch a caller-controlled result URL.
  if (image.object_key) {
    const result = await ossClient().get(image.object_key)
    return Buffer.from(result.content).toString('base64')
  }
  if (!image.local_path || !await Bun.file(image.local_path).exists()) throw new Error('图片结果文件不存在')
  return Buffer.from(await Bun.file(image.local_path).arrayBuffer()).toString('base64')
}
export async function testOss() {
  const client = ossClient(), key = `${settings().oss.prefix || 'atelier'}/.connection-test-${crypto.randomUUID()}.txt`
  await client.put(key, Buffer.from('atelier storage test'))
  await client.get(key)
  await client.delete(key)
  return { ok: true, message: 'OSS 写入、读取、删除均成功' }
}
export async function cleanupUploadedFile(image: ImageRow) {
  if (settings().storage === 'oss' && image.local_path) await unlink(image.local_path).catch(() => {})
}
