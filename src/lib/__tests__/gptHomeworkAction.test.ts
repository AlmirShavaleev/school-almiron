import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ATTEMPT_ID, loadHandler, resetHarness, SERVICE_KEY, state, type Handler } from '../../test/checkHomeworkAiHarness'

const INDEX_PATH = '../../../supabase/functions/gpt-homework-action/index.ts'
const COURSE_ID = '00000000-0000-4000-8000-000000000001'
const REVIEWER_ID = '00000000-0000-4000-8000-000000000002'
const JOB_ID = '00000000-0000-4000-8000-000000000003'
const TOKEN = 'a'.repeat(64)
const root = 'https://harness.invalid/functions/v1/gpt-homework-action'
const env = {
  SUPABASE_URL: 'https://harness.invalid',
  SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
  CRON_SECRET: 'test-worker-key',
  ALMIRON_GPT_ACTION_TOKEN: TOKEN,
  ALMIRON_GPT_REVIEWER_ID: REVIEWER_ID,
  ALMIRON_GPT_COURSE_IDS: COURSE_ID,
}
const attempt = {
  id: ATTEMPT_ID,
  submitted_at: '2026-11-30T09:00:00Z',
  homework: { topic: { title: 'Баллистика', module: { course_id: COURSE_ID, course: { title: 'Физика 11А' } } } },
}
const job = {
  id: JOB_ID, attempt_id: ATTEMPT_ID, status: 'pending',
  created_at: '2026-11-30T09:01:00Z', started_at: null,
}
const background = vi.fn<(task: Promise<unknown>) => void>()
let handler: Handler

beforeAll(async () => {
  resetHarness({ env })
  vi.stubGlobal('EdgeRuntime', { waitUntil: background })
  handler = await loadHandler(() => import(/* @vite-ignore */ INDEX_PATH))
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-30T09:01:00Z'))
  background.mockClear()
  resetHarness({
    env,
    tables: {
      profiles: { role: 'admin' }, topic_homework_attempts: [attempt],
      'topic_homework_ai_jobs#inserted': job,
    },
    model: { status: 200, body: { job_id: JOB_ID } },
  })
})

afterEach(() => vi.useRealTimers())

function request(path: string, body?: unknown, token = TOKEN) {
  return new Request(root + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

describe('GPT Action для проверки ДЗ', () => {
  it('отклоняет неправильный ключ до чтения данных', async () => {
    expect((await handler(request('/attempts', undefined, 'x'.repeat(64)))).status).toBe(401)
    expect(state.db).toHaveLength(0)
  })

  it('после смены роли ключ перестаёт работать', async () => {
    state.tables.profiles = { role: 'student' }
    expect((await handler(request('/attempts'))).status).toBe(403)
    expect(state.db.map(call => call.target)).toEqual(['profiles'])
  })

  it('ищет сданные работы только в разрешённых курсах и без данных ученика', async () => {
    const response = await handler(request('/attempts?topic=' + encodeURIComponent('Баллистика') + '&limit=1'))
    expect(await response.json()).toEqual({ attempts: [
      { attempt_id: ATTEMPT_ID, topic: 'Баллистика', course: 'Физика 11А', submitted_at: attempt.submitted_at },
    ] })
    expect(state.db.find(call => call.target === 'topic_homework_attempts')?.ops).toEqual(expect.arrayContaining([
      ['in', 'homework.topic.module.course_id', [COURSE_ID]],
      ['eq', 'status', 'submitted'],
      ['ilike', 'homework.topic.title', '%Баллистика%'],
      ['limit', 1],
    ]))
  })

  it('создаёт заявку и запускает существующего воркера в фоне', async () => {
    const response = await handler(request('/checks', { attempt_ids: [ATTEMPT_ID] }))
    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ checks: [{ check_id: JOB_ID, attempt_id: ATTEMPT_ID, status: 'pending' }] })
    expect(background).toHaveBeenCalledTimes(1)
    await background.mock.calls[0][0]
    expect(state.fetches[0]).toMatchObject({
      url: 'https://harness.invalid/functions/v1/check-homework-ai',
      body: { queue_recheck: true, attempt_id: ATTEMPT_ID, job_id: JOB_ID },
    })
    expect(state.db.find(call => call.ops[0]?.[0] === 'insert')?.ops[0][1]).toMatchObject({
      attempt_id: ATTEMPT_ID, requested_by: REVIEWER_ID, status: 'pending',
    })
  })

  it('повторный запуск возвращает имеющийся черновик', async () => {
    state.tables.topic_homework_ai_jobs = [{ ...job, status: 'done' }]
    const response = await handler(request('/checks', { attempt_ids: [ATTEMPT_ID] }))
    expect(await response.json()).toMatchObject({ checks: [{ check_id: JOB_ID, status: 'done' }] })
    expect(background).not.toHaveBeenCalled()
    expect(state.db.some(call => call.ops[0]?.[0] === 'insert')).toBe(false)
  })

  it('не запускает обработку и не отдаёт результат для работ из других курсов', async () => {
    state.tables.topic_homework_attempts = [{ ...attempt, homework: {
      topic: { ...attempt.homework.topic, module: { ...attempt.homework.topic.module, course_id: REVIEWER_ID } },
    } }]
    state.tables.topic_homework_ai_jobs = [{ ...job, status: 'done', summary: 'Чужая работа' }]
    expect((await handler(request('/checks', { attempt_ids: [ATTEMPT_ID] }))).status).toBe(404)
    expect((await handler(request('/checks/' + JOB_ID))).status).toBe(404)
    expect(background).not.toHaveBeenCalled()
  })

  it('в результате выдаёт сводку и вердикты, скрывая исходные ответы и пути файлов', async () => {
    state.tables.topic_homework_ai_jobs = [{ ...job, status: 'done', summary: 'Ошибка вычисления', suggested_score: 4,
      tasks: [{ no: '1', verdict: 'partial', note: 'Проверь знак', student_answer: 'черновик', expected_answer: 'эталон' }],
      storage_path: 'homework.jpg',
    }]
    const response = await handler(request('/checks/' + JOB_ID))
    const payload = await response.json()
    expect(payload).toMatchObject({ check_id: JOB_ID, status: 'done', proposed_score: 4, summary: 'Ошибка вычисления' })
    expect(payload.tasks).toEqual([{ number: '1', verdict: 'partial', note: 'Проверь знак', points: null, max_points: null }])
    expect(payload).not.toHaveProperty('storage_path')
  })
})
