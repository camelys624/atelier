import { useEffect, useState } from 'react'
import { ChevronRight, Image as ImageIcon, Loader2, Plus, Search, Sparkles, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '../ui/button'
import { Input, Textarea } from '../ui/input'
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '../ui/dialog'
import { api, modelSourceLabel, preferredModel, type ImageFailure, type Snapshot, type Task } from '@/lib/client'
import { cn } from '@/lib/utils'
import { formatDuration, taskTiming } from '@/lib/timing'
import { EmptyArt, Field, ForceCancelDialog, Status, Tabs, short, time } from './shared'

const columns = 'grid-cols-[minmax(220px,1fr)_92px_150px_96px_84px_14px]'
const filters = { all: () => true, active: (t: Task) => t.forceCancellable, success: (t: Task) => t.status === 'success', failed: (t: Task) => ['error', 'partial'].includes(t.status) || t.failed > 0 }
type Filter = keyof typeof filters
const segment: Record<string, string> = { success: 'success', generating: 'active', uploading: 'active', error: 'error' }
type Selection = { selected: Set<string>; toggle: (id: string) => void; toggleAll: () => void; allSelected: boolean; canSelect: boolean }

export function TaskTable({ tasks, openTask, now, selection }: { tasks: Task[]; openTask: (id: string) => void; now: number; selection?: Selection }) {
  const rowColumns = selection ? 'grid-cols-[20px_minmax(0,1fr)]' : 'grid-cols-1'
  return <div className="overflow-x-auto"><div className={selection ? 'min-w-[732px]' : 'min-w-[700px]'}>
    <div className={cn('table-head items-center', rowColumns)}>
      {selection && <input type="checkbox" className="size-4 accent-accent" aria-label="选中当前筛选下所有可取消任务" disabled={!selection.canSelect} checked={selection.allSelected} onChange={selection.toggleAll} />}
      <div className={cn('grid gap-3', columns)}><span>任务</span><span>状态</span><span>图片</span><span title="从提交到结束，包含排队等待">总耗时</span><span>创建时间</span><span /></div>
    </div>
    {tasks.map(task => {
      const timing = taskTiming(task, now), cover = task.images.find(i => i.url)?.url
      return <div key={task.id} className={cn('task-row', rowColumns)}>
        {selection && (task.forceCancellable ? <input type="checkbox" className="size-4 accent-accent" aria-label={`选中任务 ${short(task.id)}`} checked={selection.selected.has(task.id)} onChange={() => selection.toggle(task.id)} /> : <span aria-hidden />)}
        <button type="button" onClick={() => openTask(task.id)} className={cn('grid w-full items-center gap-3 text-left', columns)}>
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex size-[30px] shrink-0 items-center justify-center overflow-hidden rounded-[5px] bg-muted text-faint">{cover ? <img src={cover} className="size-full object-cover" alt="" loading="lazy" /> : <ImageIcon size={14} strokeWidth={1.5} />}</span>
            <div className="min-w-0">
              <p className="truncate text-[13px]">{task.prompt}</p>
              <p className="truncate font-mono text-[11px] text-muted-foreground">{task.demo && <span className="mr-1.5 rounded bg-warn-soft px-1 font-sans text-warn-ink">演示</span>}{short(task.id)} · {task.model}</p>
            </div>
          </div>
          <span><Status value={task.status} /></span>
          <div className="flex items-center gap-2" title={task.failed ? `${task.failed} 张失败` : undefined}>
            <span className="segments" aria-hidden>{task.images.map(image => <i key={image.id} className={segment[image.status] || ''} />)}</span>
            <span className="text-xs tabular-nums text-soft">{task.completed} / {task.n}</span>
          </div>
          <div className="tabular-nums" title={timing.average !== null ? `单图平均 ${formatDuration(timing.average)}（按已结束图片的本次处理时间）` : '总耗时包含排队等待'}>
            <p className="text-[13px] text-soft">{formatDuration(timing.total)}</p>
          </div>
          <span className="text-xs tabular-nums text-muted-foreground">{time(task.created)}</span>
          <ChevronRight size={14} className="text-faint" />
        </button>
      </div>
    })}
  </div></div>
}

const failureStages = { generation: '生成失败', upload: '上传失败', reupload: '补传失败', restart: '生成中断' }

function FailureLog({ failures, openTask }: { failures: ImageFailure[]; openTask: (id: string) => void }) {
  const [open, setOpen] = useState(false)
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><Button size="sm" variant="outline"><TriangleAlert />失败日志</Button></DialogTrigger>
    <DialogContent className="!max-w-[680px]">
      <DialogTitle className="text-lg font-semibold">失败日志</DialogTitle>
      <DialogDescription className="mt-2 text-[13px] leading-5 text-muted-foreground">
        保留最近 10 次图片失败记录，重试后仍可查看。生成耗时包含参考图处理。
      </DialogDescription>
      {failures.length === 0 ? <p className="py-12 text-center text-sm text-muted-foreground">暂无失败记录</p> :
        <ol className="mt-4 divide-y border-t">
          {failures.map(entry => <li key={entry.id} className="space-y-2 py-4 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="pill red">{failureStages[entry.stage]}</span>
              <span className="text-[13px] font-medium">{entry.reason}</span>
              <span className="ml-auto tabular-nums text-muted-foreground">{new Date(entry.failed_at).toLocaleString('zh-CN', { hour12: false })}</span>
            </div>
            <p className="break-all text-soft">{modelSourceLabel(entry.source)} · {entry.model} · 第 {entry.position + 1} 张 · 第 {entry.attempts} 次生成</p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 tabular-nums text-muted-foreground">
              <span>排队 {formatDuration(entry.waiting_ms)}</span>
              <span>生成 {formatDuration(entry.generation_ms)}</span>
              <span>上传 {formatDuration(entry.upload_ms)}</span>
              <button type="button" className="ml-auto flex items-center gap-1 text-accent-text hover:underline" title={entry.task_id}
                onClick={() => { setOpen(false); openTask(entry.task_id) }}>
                查看任务 <span className="font-mono">{short(entry.task_id)}</span><ChevronRight size={13} />
              </button>
            </div>
          </li>)}
        </ol>}
    </DialogContent>
  </Dialog>
}

export function Tasks({ data, create, openTask, forceCancel }: { data: Snapshot; create: () => void; openTask: (id: string) => void; forceCancel: (ids: string[]) => Promise<boolean> }) {
  const [filter, setFilter] = useState<Filter>('all'), [query, setQuery] = useState('')
  const [selected, setSelected] = useState(new Set<string>()), [confirmIds, setConfirmIds] = useState<string[]>([])
  const tasks = [...data.tasks, ...data.olderActiveTasks]
  const q = query.trim().toLowerCase()
  const filtered = tasks.filter(t => filters[filter](t) && `${t.prompt} ${t.id} ${t.model}`.toLowerCase().includes(q))
  const eligible = filtered.filter(t => t.forceCancellable).map(t => t.id)
  const selectedIds = eligible.filter(id => selected.has(id))
  const allSelected = eligible.length > 0 && selectedIds.length === eligible.length
  const count = (key: Filter) => tasks.filter(filters[key]).length
  function toggle(id: string) {
    setSelected(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  return <section className="panel overflow-hidden">
    <div className="panel-heading flex-wrap">
      <Tabs label="按状态筛选任务" value={filter} onChange={value => { setFilter(value); setSelected(new Set()) }} items={[{ key: 'all', label: '全部', count: tasks.length }, { key: 'active', label: '进行中', count: count('active') }, { key: 'success', label: '已完成', count: count('success') }, { key: 'failed', label: '有失败', count: count('failed'), alert: true }]} />
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative"><Search size={14} className="absolute left-2.5 top-2 text-faint" /><Input aria-label="搜索任务" placeholder="搜索提示词、任务 ID 或模型" className="h-8 w-64 pl-8 text-[13px]" value={query} onChange={e => { setQuery(e.target.value); setSelected(new Set()) }} /></div>
        <FailureLog failures={data.recentFailures} openTask={openTask} />
        <Button size="sm" variant="outline" disabled={!selectedIds.length} onClick={() => setConfirmIds(selectedIds)}>强制取消{selectedIds.length ? `（${selectedIds.length}）` : ''}</Button>
      </div>
    </div>
    {filtered.length ? <TaskTable now={data.serverTime} tasks={filtered} openTask={openTask} selection={{ selected, toggle, allSelected, canSelect: eligible.length > 0, toggleAll: () => setSelected(new Set(allSelected ? [] : eligible)) }} /> : <div className="py-16 text-center">
      <EmptyArt />
      <h3 className="font-medium">{data.tasks.length ? '没有匹配的任务' : '第一组图片，从这里开始'}</h3>
      <p className="mt-2 text-[13px] text-muted-foreground">{data.tasks.length ? '换个关键词或状态试试。' : '支持一次生成 7 张图片，逐张查看进度与结果。'}</p>
      {data.tasks.length ? <Button className="mt-5" variant="outline" size="sm" onClick={() => { setQuery(''); setFilter('all') }}>清除筛选</Button> : <Button className="mt-5" size="sm" onClick={create}><Plus />新建任务</Button>}
    </div>}
    {data.tasks.length >= 100 && <p className="border-t px-3.5 py-2.5 text-xs text-muted-foreground">显示最近 100 个任务及更早仍在队列中的任务。</p>}
    <ForceCancelDialog count={confirmIds.length} close={() => setConfirmIds([])} onConfirm={async () => {
      if (await forceCancel(confirmIds)) { setConfirmIds([]); setSelected(new Set()) }
    }} />
  </section>
}

export function CreateTask({ open, onOpenChange, data, complete }: { open: boolean; onOpenChange: (value: boolean) => void; data: Snapshot; complete: (task: Task) => Promise<void> }) {
  const anyReady = data.models.some(model => model.accounts > 0)
  const [prompt, setPrompt] = useState(''), [model, setModel] = useState(() => preferredModel(data.models)), [n, setN] = useState(7), [urls, setUrls] = useState(''), [demo, setDemo] = useState(!anyReady), [busy, setBusy] = useState(false)
  // Reopening the dialog moves off a model whose accounts are gone, so the default always has a usable account.
  useEffect(() => { if (!open) return; if (!anyReady) setDemo(true); if (!data.models.find(m => m.id === model)?.accounts) setModel(preferredModel(data.models)) }, [open, anyReady, data.models, model])
  const selected = data.models.find(m => m.id === model), source = selected?.source || 'codex', usable = selected?.accounts || 0
  // Web models also run on Codex accounts, over the web protocol and without using Codex image quota.
  const ready = data.accounts.filter(a => (a.source === source || (source === 'web' && a.source === 'codex')) && a.status === 'ready')
  const free = ready.reduce((sum, a) => sum + Math.max(0, a.slots - a.inflight), 0)
  const refs = urls.split(/\s+/).filter(Boolean), tooMany = !demo && refs.length > 7
  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (busy || !prompt.trim() || tooMany) return
    setBusy(true)
    try { const task = await api<Task>('/api/tasks', { prompt, model, n, image_urls: demo ? [] : refs, demo }); toast.success(demo ? '演示任务已进入队列' : '生图任务已提交'); setPrompt(''); setUrls(''); onOpenChange(false); await complete(task) } catch (error: any) { toast.error(error.message) } finally { setBusy(false) }
  }
  return <Dialog open={open} onOpenChange={onOpenChange}><DialogContent className="!max-w-[640px]">
    <DialogTitle className="text-xl font-semibold tracking-tight">新建生图任务</DialogTitle>
    <DialogDescription className="mt-2 text-[13px] text-muted-foreground">每张图片单独排队和交付，可以在任务详情中查看进度。</DialogDescription>
    <form className="mt-7 space-y-5" onSubmit={submit}>
      <Field label="图片描述" help="按 Ctrl / ⌘ + Enter 快速提交">
        <Textarea autoFocus placeholder="例如：一组极简护肤品广告摄影，柔和自然光，鼠尾草绿背景，保持产品风格统一…" rows={4} value={prompt} onChange={e => setPrompt(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.currentTarget.form?.requestSubmit() } }} required maxLength={12000} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="生成模型" help={demo ? undefined : source === 'openai' ? usable ? `${usable} 把可用 OpenAI API Key` : '请先在账号池中添加或启用 OpenAI API Key' : usable ? `${usable} 个可用${source === 'codex' ? ' Codex ' : ' ChatGPT 网页或 Codex '}账号` : <span className="flex items-center gap-1 text-warn-ink"><TriangleAlert size={12} />没有可用的{source === 'codex' ? ' Codex ' : ' ChatGPT 网页或 Codex '}账号</span>}>
          <select className="select" value={model} onChange={e => setModel(e.target.value)}>{data.models.map(m => <option key={m.id} value={m.id}>{modelSourceLabel(m.source)} · {m.name}{m.accounts ? '' : m.source === 'openai' ? '（无可用 API Key）' : '（无可用账号）'}</option>)}</select>
        </Field>
        <Field label="图片数量"><select className="select" value={n} onChange={e => setN(Number(e.target.value))}>{[1, 2, 3, 4, 5, 6, 7].map(value => <option value={value} key={value}>{value} 张{value === 7 ? ' · 一组' : ''}</option>)}</select></Field>
      </div>
      {!demo && <Field label="参考图地址（可选）" help={tooMany ? <span className="text-bad-ink">最多 7 张参考图，当前 {refs.length} 张</span> : '每行一个 HTTPS 图片地址，最多 7 张。域名需先在「服务设置」中允许。'}>
        <Textarea placeholder="https://your-bucket…/reference.png" value={urls} onChange={e => setUrls(e.target.value)} rows={2} aria-invalid={tooMany} className={cn(tooMany && 'border-bad/60')} />
      </Field>}
      <label className={cn('flex cursor-pointer items-start gap-3 rounded-xl border p-4', demo ? 'border-warn/40 bg-warn-soft' : 'bg-surface')}>
        <input type="checkbox" className="mt-0.5 accent-warn" checked={demo} onChange={e => setDemo(e.target.checked)} />
        <div><p className="text-[13px] font-medium text-warn-ink">本地演示模式</p><p className="mt-1.5 text-xs leading-5 text-warn-ink">生成固定的示例预览，用于测试队列和结果查看。不调用上游生图服务，不消耗额度，也不验证 OSS 链路。</p></div>
      </label>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-5">
        <span className="text-xs text-muted-foreground">{n} 张图片{!demo && usable > 0 && ` · 当前空闲并发 ${free}，${free >= n ? '可全部立即开始' : free ? `${free} 张立即开始，其余排队` : '全部排队等待'}`}</span>
        <Button disabled={busy || !prompt.trim() || tooMany} type="submit">{busy ? <Loader2 className="animate-spin" /> : <Sparkles />}{demo ? '创建演示任务' : '提交生图任务'}</Button>
      </div>
    </form>
  </DialogContent></Dialog>
}
