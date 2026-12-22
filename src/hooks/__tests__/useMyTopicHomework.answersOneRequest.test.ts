/**
 * 15.11: ответы автопроверки ученика — один запрос по profile_id, а не пачки
 * по 40 id задач (на курсе с ~900 задачами было 20–25 запросов подряд).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Call = { table: string; select: string; filters: Array<[string, string, unknown]>; limit?: number }
const calls: Call[] = []
type Result = { data: unknown[] | null; error: unknown }
let tables: Record<string, Result | ((topics: string[]) => Result)> = {}

function chain(table: string, select: string) {
  const call: Call = { table, select, filters: [] }
  calls.push(call)
  const q: Record<string, unknown> = {
    in: (c: string, v: unknown) => { call.filters.push(['in', c, v]); return q },
    eq: (c: string, v: unknown) => { call.filters.push(['eq', c, v]); return q },
    limit: (n: number) => { call.limit = n; return q },
    then: (ok: (r: unknown) => unknown, bad?: (e: unknown) => unknown) => {
      const result = tables[table]
      const topics = call.filters.find(([op, col]) => op === 'in' && col === 'topic_id')?.[2] as string[]
      return Promise.resolve(typeof result === 'function' ? result(topics) : result).then(ok, bad)
    },
  }
  return q
}

vi.mock('@/lib/supabase', () => ({
  supabase: { from: (t: string) => ({ select: (s: string) => chain(t, s) }) },
}))

import { AUTOCHECK_ANSWERS_ROW_CAP, loadAutocheck } from '@/hooks/useMyTopicHomework'

const tasks = Array.from({ length: 900 }, (_, i) => ({ id: `task-${i}`, topic_id: i < 450 ? 'topic-a' : 'topic-b' }))

beforeEach(() => {
  calls.length = 0
  tables = {
    topic_homework: { data: [{ id: 'hw-a', topic_id: 'topic-a' }, { id: 'hw-b', topic_id: 'topic-b' }], error: null },
    topic_autocheck_tasks: { data: tasks, error: null },
    topic_autocheck_answers: {
      data: [
        { task_id: 'task-0', is_correct: true },
        { task_id: 'task-1', is_correct: false },
        { task_id: 'task-from-another-course', is_correct: true },
      ],
      error: null,
    },
  }
})

describe('loadAutocheck — ответы одним запросом', () => {
  it.each([642, 793])('для %i тем ограничивает оба IN и собирает прогресс всех пакетов', async count => {
    const ids = Array.from({ length: count }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    tables.topic_homework = topics => ({
      data: topics.map(topic_id => ({ id: 'hw-' + topic_id, topic_id })), error: null,
    })
    tables.topic_autocheck_tasks = topics => ({
      data: topics.map(topic_id => ({ id: 'task-' + topic_id, topic_id })), error: null,
    })
    tables.topic_autocheck_answers = { data: [{ task_id: 'task-' + ids[count - 1], is_correct: true }], error: null }

    const result = await loadAutocheck(ids, 'me')
    for (const table of ['topic_homework', 'topic_autocheck_tasks']) {
      const batches = calls.filter(c => c.table === table)
      expect(batches).toHaveLength(4)
      expect(batches.flatMap(c => {
        const batch = c.filters.find(([op, col]) => op === 'in' && col === 'topic_id')![2] as string[]
        expect(batch.length).toBeLessThanOrEqual(200)
        if (table === 'topic_homework') expect(c.filters).toContainEqual(['eq', 'autocheck', true])
        return batch
      })).toEqual(ids)
    }
    expect(calls.filter(c => c.table === 'topic_autocheck_answers')).toHaveLength(1)
    expect(result.hw.size).toBe(count)
    expect(result.progress.size).toBe(count)
    expect(result.progress.get(ids[count - 1])).toEqual({ total: 1, left: 0 })
  })

  it('при сбое второго пакета ДЗ не применяет частичный результат', async () => {
    const topics = Array.from({ length: 201 }, (_, i) => String(i))
    tables.topic_homework = batch => batch.includes('200')
      ? { data: null, error: { message: 'failed' } }
      : { data: [{ id: 'hw', topic_id: '0' }], error: null }
    const result = await loadAutocheck(topics, 'me')
    expect(result.hw.size).toBe(0)
    expect(calls.map(c => c.table)).toEqual(['topic_homework', 'topic_homework'])
  })

  it('перечитывает обрезанный список задач без пропусков и двойного учёта', async () => {
    tables.topic_autocheck_tasks = batch => ({
      data: batch.flatMap(topic_id => Array.from({ length: 600 }, (_, i) => ({
        id: topic_id + i, topic_id,
      }))).slice(0, 1000),
      error: null,
    })
    const result = await loadAutocheck(['topic-a', 'topic-b'], 'me')
    expect(result.progress.get('topic-a')?.total).toBe(600)
    expect(result.progress.get('topic-b')?.total).toBe(600)
    expect(calls.filter(c => c.table === 'topic_autocheck_answers')).toHaveLength(1)
  })

  it('при неполных данных по одной теме оставляет статус журнала', async () => {
    tables.topic_autocheck_tasks = { data: Array(1000).fill(tasks[0]), error: null }
    const result = await loadAutocheck(['topic-a', 'topic-b'], 'me')
    expect(result.progress.size).toBe(0)
    expect(result.hw.size).toBe(2)
  })

  it('900 задач — ровно один запрос ответов, по profile_id, без списка id задач', async () => {
    const r = await loadAutocheck(['topic-a', 'topic-b'], 'me')
    const ans = calls.filter(c => c.table === 'topic_autocheck_answers')
    expect(ans).toHaveLength(1)
    expect(ans[0].filters).toEqual([['eq', 'profile_id', 'me']])
    expect(ans[0].limit).toBe(AUTOCHECK_ANSWERS_ROW_CAP)
    expect([...r.hw].sort()).toEqual(['hw-a', 'hw-b'])
    expect(r.progress.size).toBeGreaterThan(0)
  })

  it('ответ упёрся в предел строк — статус журнала (пусто), а не ложное «осталось решить»', async () => {
    tables.topic_autocheck_answers = {
      data: Array.from({ length: AUTOCHECK_ANSWERS_ROW_CAP }, (_, i) => ({ task_id: `x-${i}`, is_correct: true })),
      error: null,
    }
    const r = await loadAutocheck(['topic-a'], 'me')
    expect(r.hw.size).toBe(0)
    expect(r.progress.size).toBe(0)
  })

  it('ошибка чтения ответов или нет входа — пусто, запросов ответов без входа нет', async () => {
    tables.topic_autocheck_answers = { data: null, error: { message: 'boom' } }
    expect((await loadAutocheck(['topic-a'], 'me')).hw.size).toBe(0)
    calls.length = 0
    const r = await loadAutocheck(['topic-a'], null)
    expect(r.hw.size).toBe(0)
    expect(calls).toHaveLength(0)
  })
})
