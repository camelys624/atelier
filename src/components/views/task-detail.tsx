import { useEffect, useState } from 'react'
import * as Primitive from '@radix-ui/react-dialog'
import { ChevronLeft, ChevronRight, Clock3, Copy, ExternalLink, Image as ImageIcon, Loader2, Maximize2, RefreshCw, X } from 'lucide-react'
import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'
import { api, type ImageResult, type Task } from '@/lib/client'
import { formatDuration, imageTiming, taskTiming } from '@/lib/timing'
import { ConfirmDialog, ForceCancelDialog, Status, TaskThumbnail, copy, statuses, time, type Action } from './shared'

function OriginalImage({ url, position }: { url: string; position: number }) {
  // Polls can refresh an OSS signature. Keep the current download until the selected image changes.
  const [src] = useState(url)
  const [failed, setFailed] = useState(false)
  if (failed) return <span className="text-sm text-white/80">原图加载失败，请重新打开预览</span>
  return <img src={src} alt={`第 ${position + 1} 张图片`} onError={() => setFailed(true)} className="max-h-full max-w-full rounded-lg object-contain shadow-2xl" />
}

function Lightbox({ images, index, onIndex }: { images: ImageResult[]; index: number | null; onIndex: (value: number | null) => void }) {
  const image = index === null ? null : images[index]
  const step = (delta: number) => index !== null && images.length > 1 && onIndex((index + delta + images.length) % images.length)
  return <Primitive.Root open={!!image} onOpenChange={value => !value && onIndex(null)}>
    <Primitive.Portal>
      <Primitive.Overlay className="fixed inset-0 z-[60] bg-[#151713]/90 backdrop-blur-sm" />
      <Primitive.Content aria-describedby={undefined} className="fixed inset-0 z-[60] flex flex-col focus:outline-none" onKeyDown={e => { if (e.key === 'ArrowLeft') step(-1); if (e.key === 'ArrowRight') step(1) }}>
        <Primitive.Title className="sr-only">图片预览</Primitive.Title>
        <div className="flex items-center justify-between gap-3 px-5 py-4 text-sm text-white/80">
          <span className="tabular-nums">第 {image ? image.position + 1 : ''} 张{images.length > 1 && <span className="ml-2 text-white/50">{(index ?? 0) + 1} / {images.length}</span>}</span>
          <div className="flex items-center gap-1">
            {image?.url && <a href={image.url} target="_blank" rel="noreferrer" className="flex items-center gap-1.5 rounded-lg px-3 py-2 hover:bg-white/10">打开原图<ExternalLink size={14} /></a>}
            {image?.url && <button className="rounded-lg p-2 hover:bg-white/10" aria-label="复制图片地址" onClick={() => void copy(image.url!, '图片地址已复制')}><Copy size={16} /></button>}
            <Primitive.Close className="rounded-lg p-2 hover:bg-white/10" aria-label="关闭预览"><X size={18} /></Primitive.Close>
          </div>
        </div>
        <div className="relative flex min-h-0 flex-1 items-center justify-center px-4 pb-6 sm:px-16" onClick={e => e.target === e.currentTarget && onIndex(null)}>
          {image?.url && <OriginalImage key={image.id} url={image.url} position={image.position} />}
          {images.length > 1 && <>
            <button aria-label="上一张" onClick={() => step(-1)} className="absolute left-2 top-1/2 -translate-y-1/2 rounded-full bg-white/10 p-2.5 text-white hover:bg-white/20 sm:left-4"><ChevronLeft size={20} /></button>
            <button aria-label="下一张" onClick={() => step(1)} className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full bg-white/10 p-2.5 text-white hover:bg-white/20 sm:right-4"><ChevronRight size={20} /></button>
          </>}
        </div>
      </Primitive.Content>
    </Primitive.Portal>
  </Primitive.Root>
}

export function TaskDetail({ id, listed, open, onOpenChange, action, now, forceCancel }: { id: string | undefined; listed?: Task; now: number; open: boolean; onOpenChange: (value: boolean) => void; action: Action; forceCancel: (ids: string[]) => Promise<boolean> }) {
  const [fetched, setFetched] = useState<Task | null>(null), [missing, setMissing] = useState(false)
  const [viewing, setViewing] = useState<string | null>(null), [confirmCancel, setConfirmCancel] = useState(false)
  const [confirmForce, setConfirmForce] = useState(false)
  useEffect(() => { setViewing(null); setFetched(null); setMissing(false); setConfirmCancel(false); setConfirmForce(false) }, [id])
  // Older finished tasks are loaded by id and refreshed on each poll.
  useEffect(() => {
    if (!open || !id || listed) return
    let disposed = false
    api<Task>(`/api/tasks/${encodeURIComponent(id)}`).then(value => { if (!disposed) setFetched(value) }).catch((error: any) => { if (!disposed && error.status === 404) setMissing(true) })
    return () => { disposed = true }
  }, [open, id, !!listed, now])
  const task = listed || fetched
  const viewable = task?.images.filter(i => i.status === 'success' && i.url) || []
  const selected = viewable.findIndex(image => image.id === viewing)
  return <Dialog open={open} onOpenChange={onOpenChange}><DialogContent className="!max-w-[880px]">
    <DialogTitle className="flex items-center gap-3 pr-8 text-xl font-semibold">任务详情{task && <Status value={task.status} />}</DialogTitle>
    <DialogDescription className="mt-2 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
      {task ? <><button className="font-mono hover:text-foreground" title="复制任务 ID" onClick={() => void copy(task.id, '任务 ID 已复制')}>{task.id}</button><span>·</span><span>{time(task.created)}</span></> : missing ? '找不到这个任务，可能已被删除。' : '正在读取任务…'}
    </DialogDescription>
    {task && <>
      <div className="mt-6 rounded-lg border bg-surface p-4">
        <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><span>{task.model}</span><span>·</span><span>{task.n} 张图片</span>{task.demo && <span className="pill amber">本地演示 · 非真实生图</span>}</div>
        <p className="whitespace-pre-wrap text-[13px] leading-6">{task.prompt}</p>
      </div>
      <div className="my-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[13px] text-muted-foreground">
          <span>已交付 <span className="tabular-nums text-foreground">{task.completed} / {task.n}</span> 张{task.failed > 0 && <span className="ml-2 text-bad-ink">{task.failed} 张失败</span>}</span>
          <span className="flex items-center gap-1.5" title="从提交到结束，包含排队等待"><Clock3 size={13} />总耗时 <span className="tabular-nums text-foreground">{formatDuration(taskTiming(task, now).total)}</span></span>
        </div>
        <div className="flex flex-wrap gap-2">
          {task.failed > 0 && task.status !== 'cancelled' && <Button size="sm" variant="outline" onClick={() => action(`/api/tasks/${task.id}/retry`, {}, undefined, '失败图片已重新排队；已有结果仅重传')}><RefreshCw />重试失败图片</Button>}
          {task.images.some(image => image.status === 'queued') && <Button size="sm" variant="ghost" onClick={() => setConfirmCancel(true)}><X />取消排队</Button>}
          {task.forceCancellable && <Button size="sm" variant="outline" onClick={() => setConfirmForce(true)}>强制取消</Button>}
          <Button size="sm" variant="outline" disabled={!viewable.length} onClick={() => void copy(viewable.map(i => i.url).join('\n'), '结果地址已复制')}><Copy />复制结果地址</Button>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {task.images.map((image, index) => {
          const timing = imageTiming(image, task, now)
          return <div key={image.id} className="overflow-hidden rounded-xl border">
            <div className="relative aspect-[4/5] bg-muted">
              {viewable.includes(image) ? <button className="group size-full" aria-label={`查看第 ${index + 1} 张大图`} onClick={() => setViewing(image.id)}>
                <TaskThumbnail id={image.id} alt={`第 ${index + 1} 张${task.demo ? '演示' : '生成'}图片`} />
                <span className="absolute right-2 top-2 rounded-md bg-black/45 p-1.5 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"><Maximize2 size={13} /></span>
              </button> : <div className="flex size-full flex-col items-center justify-center gap-3 text-muted-foreground">
                {['generating', 'uploading'].includes(image.status) ? <Loader2 className="animate-spin" size={22} /> : image.status === 'error' ? <X size={23} className="text-bad-ink" /> : <ImageIcon size={23} strokeWidth={1.3} />}
                <span className="text-xs">{image.status === 'success' ? '图片已清理' : statuses[image.status]?.text || image.status}</span>
              </div>}
            </div>
            <div className="flex items-center justify-between px-3 py-2.5"><span className="text-xs tabular-nums text-muted-foreground">{String(index + 1).padStart(2, '0')}</span><Status value={image.status} /></div>
            <div className="space-y-1 border-t bg-surface px-3 py-2 text-xs text-muted-foreground">
              <p className="flex items-center justify-between gap-2" title="含参考图读取、生图与上传"><span>处理</span><span className="tabular-nums text-soft">{formatDuration(timing.processing)}</span></p>
              <p className="flex items-center justify-between gap-2"><span>{image.status === 'queued' ? '已排队' : '排队等待'}</span><span className="tabular-nums">{formatDuration(timing.waiting)}</span></p>
            </div>
            {image.error && <p className="border-t px-3 py-2 text-xs leading-5 text-bad-ink">{image.error}</p>}
          </div>
        })}
      </div>
      <Lightbox images={viewable} index={selected < 0 ? null : selected} onIndex={index => setViewing(index === null ? null : viewable[index].id)} />
      <ConfirmDialog open={confirmCancel} onOpenChange={setConfirmCancel} title="取消排队中的图片？" description="尚未开始的图片将被取消，且无法恢复；正在生成的图片仍会完成并保存。" confirm="取消排队" onConfirm={async () => { if (await action(`/api/tasks/${task.id}/cancel`, {}, undefined, '已取消尚未开始的图片')) setConfirmCancel(false) }} />
      <ForceCancelDialog count={confirmForce ? 1 : 0} close={() => setConfirmForce(false)} onConfirm={async () => { if (await forceCancel([task.id])) setConfirmForce(false) }} />
    </>}
  </DialogContent></Dialog>
}
