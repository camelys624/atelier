import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { TaskTable } from '../src/components/views/tasks'
import type { Task } from '../src/lib/client'

test('queue renders one lazy cover and keeps the same source when original signatures rotate', () => {
  const render = (signature: string) => {
    const task: Task = {
      id: 'task_12345678', prompt: 'preview', model: 'test', status: 'success', created: 1, updated: 2,
      n: 2, completed: 2, active: 0, failed: 0, demo: false, refs: [], forceCancellable: false,
      images: [0, 1].map(position => ({
        id: 'img_' + position, position, status: 'success', url: `https://example.com/${position}?sig=${signature}`,
        error: null, bytes: 1000, queued_at: 1, started: 1, finished: 2,
      })),
    }
    return renderToStaticMarkup(<TaskTable tasks={[task]} now={3} openTask={() => {}} />)
  }
  const html = render('first')
  expect(html.match(/<img /g)).toHaveLength(1)
  expect(html).toContain('src="/api/images/img_0/cover"')
  expect(html).toContain('loading="lazy"')
  expect(html).not.toContain('example.com')
  expect(render('second')).toBe(html)
})
