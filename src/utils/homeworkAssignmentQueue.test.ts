import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { expect, it, vi } from 'vitest'
import * as assignment from '../../supabase/functions/_shared/homework-assignment'
import * as telegram from '../../supabase/functions/_shared/variant-telegram'
import * as digest from '../../supabase/functions/_shared/homework-digest'

const source = readFileSync('supabase/functions/process-notification-queue/index.ts', 'utf8')
const js = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText

const topicId = '10000000-0000-4000-8000-000000000009'
const otherTopicId = '10000000-0000-4000-8000-000000000008'
const link = '/my-course/group/topic/' + topicId + '?tab=homework'
const oldWindow = { opens_at: '2026-12-06T22:10:00Z', closes_at: '2026-12-06T23:00:00Z' }
const movedWindow = { opens_at: '2026-12-07T10:10:00Z', closes_at: '2026-12-07T11:00:00Z' }

function fixture(event = 'work_assigned', payload?: Record<string, unknown>) {
  const item = {
    id: 'old-queue-row', profile_id: 'pupil', entity_id: 'work', entity_type: 'topic_homework',
    event_type: event, payload: payload ?? {
      work_kind: 'control', opens_at: oldWindow.opens_at, deadline_at: oldWindow.closes_at,
      title: 'Домашнее задание', course_title: 'Физика 10А', link,
    },
    status: 'pending', attempts: 0,
  }
  const state = {
    readError: false,
    work: {
      is_published: true, due_at: null as string | null, ...oldWindow,
      topics: { kind: 'control', title: 'Контрольная работа «Законы сохранения»' },
      personal: [] as typeof oldWindow[],
    },
    digestItems: [] as Array<{ topic_id: string; due_at: string | null }>,
  }
  const lookups = {
    telegram_connections: { telegram_chat_id: 12345, is_enabled: true },
    notification_prefs: { telegram: true, homework: true },
  }
  const filters: Array<[string, unknown]> = []
  const from = vi.fn((table: keyof typeof lookups | 'notification_queue' | 'topic_homework') => {
    if (table === 'notification_queue') return { update: (patch: object) => ({
      eq: async () => { Object.assign(item, patch); return { error: null } },
    }) }
    if (table === 'topic_homework') {
      const lookup = {
        select: () => lookup,
        eq: (key: string, value: unknown) => { filters.push([key, value]); return lookup },
        maybeSingle: async () => state.readError ? { error: 'temporary' } : { data: state.work },
        in: async (key: string, ids: string[]) => {
          filters.push([key, ids])
          return { data: state.digestItems }
        },
      }
      return lookup
    }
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
    '../_shared/homework-digest.ts': digest,
  }
  const env = { get: (name: string) => name === 'APP_URL' ? 'https://school.example' : 'test-secret' }
  new Function('require', 'exports', 'Deno', 'fetch', 'console', js)(
    (name: string) => imports[name] ?? {}, {}, { serve, env }, fetch,
    { log: vi.fn(), error: vi.fn(), warn: vi.fn() },
  )
  const run = () => serve.mock.calls[0][0](new Request('https://local.invalid', {
    method: 'POST', headers: { 'X-Cron-Secret': 'test-secret' },
  }))
  const message = (index = 0) => JSON.parse(String(fetch.mock.calls[index][1]?.body))
  return { state, item, run, fetch, filters, message }
}

it('после переноса с 01:10 на 13:10 отправляет актуальное окно и не повторяет доставку', async () => {
  const { state, item, run, fetch, filters, message } = fixture()
  Object.assign(state.work, movedWindow)
  expect(await (await run()).json()).toMatchObject({ sent: 1 })
  expect(item).toMatchObject({ status: 'sent', attempts: 1 })
  expect(await (await run()).json()).toMatchObject({ sent: 0 })
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(filters).toContainEqual(['personal.students.profile_id', 'pupil'])
  expect(item.payload.opens_at).toBe(oldWindow.opens_at)
  const payload = message()
  expect(payload.text).toContain('Новая контрольная работа')
  expect(payload.text).toContain('Тема: Законы сохранения')
  expect(payload.text).toMatch(/Дата: 7 декабря/)
  expect(payload.text).toContain('Начало: 13:10 МСК')
  expect(payload.text).toContain('Окончание: 14:00 МСК')
  expect(payload.text).toContain('Продолжительность: 50 мин')
  expect(payload.text).not.toContain('01:10')
  expect(payload.reply_markup).toEqual({
    inline_keyboard: [[{ text: 'Открыть контрольную работу', url: 'https://school.example' + link }]],
  })
})

it('для старой строки берёт актуальный тип и новое персональное окно при повторной попытке', async () => {
  const { state, run, fetch, message, item } = fixture('new_homework', { title: 'Домашнее задание', link })
  state.work.topics.kind = 'check'
  state.readError = true
  expect(await (await run()).json()).toMatchObject({ failed: 1 })
  expect(item.status).toBe('pending')
  expect(fetch).not.toHaveBeenCalled()
  state.readError = false
  state.work.personal = [{ opens_at: '2026-12-07T12:30:00Z', closes_at: '2026-12-07T13:20:00Z' }]
  expect(await (await run()).json()).toMatchObject({ sent: 1 })
  expect(message().text).toContain('Новая самостоятельная работа')
  expect(message().text).toContain('Начало: 15:30 МСК')
  expect(message().text).toContain('Окончание: 16:20 МСК')
  expect(message().text).toContain('Продолжительность: 50 мин')
})

it('в обычном назначении не показывает снятый дедлайн, а скрытую работу не отправляет', async () => {
  const direct = fixture('new_homework', { due_date: '2026-12-15', link })
  direct.state.work.topics = { kind: 'lesson', title: 'Мёртвая петля' }
  expect(await (await direct.run()).json()).toMatchObject({ sent: 1 })
  expect(direct.message().text).not.toContain('Сдать до')

  const hidden = fixture()
  hidden.state.work.is_published = false
  expect(await (await hidden.run()).json()).toMatchObject({ skipped: 1 })
  expect(hidden.fetch).not.toHaveBeenCalled()
})

it('обновляет срок в старом дайджесте и удаляет из него темы, переставшие быть обычным ДЗ', async () => {
  const result = fixture('new_homework_digest', { items: [
    { link, title: 'Новая дата', due_date: '2026-12-10' },
    { topic_id: otherTopicId, title: 'Работу перенесли в контрольные', due_date: '2026-12-10' },
  ] })
  result.state.digestItems = [{ topic_id: topicId, due_at: '2026-12-22' }]
  expect(await (await result.run()).json()).toMatchObject({ sent: 1 })
  expect(result.filters).toContainEqual(['topic_id', [topicId, otherTopicId]])
  expect(result.filters).toContainEqual(['topics.kind', 'lesson'])
  expect(result.message().text).toContain('Сдать до 22 декабря')
  expect(result.message().text).not.toContain('10 декабря')
  expect(result.message().text).not.toContain('Работу перенесли')
})
