import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { expect, it, vi } from 'vitest'
import * as assignment from '../../supabase/functions/_shared/homework-assignment'
import * as telegram from '../../supabase/functions/_shared/variant-telegram'

const source = readFileSync('supabase/functions/process-notification-queue/index.ts', 'utf8')
const js = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText

it('перед отправкой старой строки очереди берёт тип из темы, срок ученика и подтверждает отправку один раз', async () => {
  const link = '/my-course/group/topic/work'
  const item = {
    id: 'old-queue-row', profile_id: 'pupil', entity_id: 'work', entity_type: 'topic_homework',
    event_type: 'new_homework', payload: { title: 'Домашнее задание', course_title: 'Физика 10А', link },
    status: 'pending', attempts: 0,
  }
  const lookups = {
    telegram_connections: { telegram_chat_id: 12345, is_enabled: true },
    notification_prefs: { telegram: true, homework: true },
    topic_homework: {
      due_at: null, closes_at: '2026-12-07T11:00:00Z',
      topics: { kind: 'control', title: 'Контрольная работа «Законы сохранения»' },
    },
    topic_homework_personal_windows: { closes_at: '2026-12-07T13:20:00Z' },
  } as const
  const from = vi.fn((table: keyof typeof lookups | 'notification_queue') => {
    if (table === 'notification_queue') return { update: (patch: object) => ({
      eq: async () => { Object.assign(item, patch); return { error: null } },
    }) }
    const query = {
      select: () => query, eq: () => query, is: () => query,
      maybeSingle: async () => ({ data: lookups[table] }),
    }
    return query
  })
  const client = {
    from,
    rpc: async () => ({ data: item.status === 'pending' ? [{ ...item }] : [] }),
  }
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ ok: true }))
  const serve = vi.fn<(handler: (req: Request) => Promise<Response>) => void>()
  const imports: Record<string, unknown> = {
    'https://esm.sh/@supabase/supabase-js@2': { createClient: () => client },
    '../_shared/variant-telegram.ts': telegram,
    '../_shared/homework-assignment.ts': assignment,
  }
  const env = { get: (name: string) => name === 'APP_URL' ? 'https://school.example' : 'test-secret' }
  new Function('require', 'exports', 'Deno', 'fetch', 'console', js)(
    (name: string) => imports[name] ?? {}, {}, { serve, env }, fetch,
    { log: vi.fn(), error: vi.fn(), warn: vi.fn() },
  )
  const run = () => serve.mock.calls[0][0](new Request('https://local.invalid', {
    method: 'POST', headers: { 'X-Cron-Secret': 'test-secret' },
  }))
  expect(await (await run()).json()).toMatchObject({ sent: 1 })
  expect(item).toMatchObject({ status: 'sent', attempts: 1 })
  expect(await (await run()).json()).toMatchObject({ sent: 0 })
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(from).toHaveBeenCalledWith('topic_homework_personal_windows')
  const payload = JSON.parse(String(fetch.mock.calls[0][1]?.body))
  expect(payload.text).toContain('Новая контрольная работа')
  expect(payload.text).toContain('Тема: Законы сохранения')
  expect(payload.text).toContain('16:20')
  expect(payload.reply_markup).toEqual({
    inline_keyboard: [[{ text: 'Открыть контрольную работу', url: 'https://school.example' + link }]],
  })
})
