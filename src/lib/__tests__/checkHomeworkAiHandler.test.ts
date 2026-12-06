/**
 * §247. Обработчик check-homework-ai целиком, на подменённом окружении
 * (`src/test/checkHomeworkAiHarness.ts`): боевой путь делает то же, что до
 * §247, а замер не касается ни заявки, ни ai_jobs, ни находок.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ATTEMPT_ID,
  SERVICE_KEY,
  loadHandler,
  modelAnswer,
  resetHarness,
  state,
  workTables,
  type DbCall,
  type Handler,
} from '../../test/checkHomeworkAiHarness'

// `jsr:@supabase/supabase-js@2` подменён алиасом vitest.config.ts → src/test/jsrSupabaseStub.ts.

// Строкой, чтобы tsc -b не уходил в Deno-код функции.
const INDEX_PATH = '../../../supabase/functions/check-homework-ai/index.ts'
const COMPACT_PATH = '../../../supabase/functions/check-homework-ai/compactGrade.ts'

const ENV = {
  SUPABASE_URL: 'https://harness.invalid',
  SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
  SUPABASE_ANON_KEY: 'anon-key-for-tests',
  AI_API_KEY: 'ai-key-for-tests',
  CRON_SECRET: 'cron-secret-for-tests',
}

vi.mock('../../../supabase/functions/check-homework-ai/pdf.ts', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  renderPdfPages: async () => ({
    total: 2, spentMs: 10, images: [
      { page: 1, bytes: new Uint8Array([1]) },
      { page: 2, bytes: new Uint8Array([2]) },
    ],
  }),
}))

let handler: Handler

beforeAll(async () => {
  handler = await loadHandler(() => import(/* @vite-ignore */ INDEX_PATH))
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-10-01T10:00:00Z'))
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  resetHarness({
    env: { ...ENV },
    rpc: { data: 'job-1', error: null },
    tables: workTables(),
    model: { status: 200, body: modelAnswer() },
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('https://harness.invalid/functions/v1/check-homework-ai', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user-jwt', ...headers },
    body: JSON.stringify(body),
  })
}

const touched = (target: string) => state.db.filter(c => c.target === target)
const usageStarts = () => touched('homework_ai_request_start').map(c => c.ops[0][1])
const usageEnds = () => touched('homework_ai_request_finish').map(c => c.ops[0][1])
const completed = () => (touched('topic_homework_ai_finish')[0]?.ops[0][1] ?? {}) as { p_result: Record<string, unknown>; p_findings: unknown[] }
const firstOp = (c: DbCall) => c.ops[0]?.[0]
const writes = () => state.db.filter(c => ['insert', 'update', 'upsert', 'delete'].includes(String(firstOp(c))))

const BENCH = { benchmark: true, attempt_id: ATTEMPT_ID, model: 'google/gemini-3.8-flash', run_id: 'run-1' }
const SECRET = { 'X-Cron-Secret': ENV.CRON_SECRET }

function compactAnswer(model: unknown, withPoints = false) {
  const response = model as { choices: { message: { content: string } }[] }
  const message = response.choices[0].message
  const original = message.content
  const raw = JSON.parse(original)
  const tasks = (raw.tasks as Record<string, unknown>[]).map(task => [
    task.no, task.verdict, task.student_answer, task.expected_answer, task.note,
    ...(withPoints ? [Number(task.points), Number(task.max_points)] : []),
  ])
  const findings = (raw.findings as { task: string; page_index: number; rect: Record<string, number>; category: string; text: string }[]).map(
    ({ task, page_index, rect: { x, y, w, h }, category, text }) => [task, page_index, [x, y, w, h], category, text],
  )
  message.content = JSON.stringify({ ...raw, tasks, findings })
  return { response, original, compact: message.content }
}

describe('боевой путь (без benchmark)', () => {
  it('заявка от имени пользователя, processing → done, находки; тело модели — боевое', async () => {
    state.model = { status: 200, body: modelAnswer({ id: 'gen-check', provider: 'Upstream', usage: {
      prompt_tokens: 1200, completion_tokens: 340, cost: 0.00521,
      prompt_tokens_details: { cached_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 200 },
    } }) }
    const res = await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ job_id: 'job-1', findings: 1 })

    const rpc = state.db.filter(c => c.kind === 'rpc')
    expect(rpc.filter(c => c.client === 'user')).toEqual([{ client: 'user', kind: 'rpc', target: 'topic_homework_ai_request_check', ops: [['call', { p_attempt_id: ATTEMPT_ID }]] }])

    const jobs = touched('topic_homework_ai_jobs')
    expect(jobs.map(c => (c.ops[0][1] as Record<string, unknown>).status)).toEqual(['processing'])
    const done = completed().p_result
    expect(done).toMatchObject({
      provider: 'openrouter.ai', model: 'qwen/qwen3.8-flash',
      readable: true, suggested_score: 3, dropped_findings: 2, input_tokens: 1200, output_tokens: 340,
      reference_state: 'missing', worksheet_state: 'missing',
    })
    expect((done.tasks as { no: string; verdict: string }[]).map(t => [t.no, t.verdict]))
      .toEqual([['1', 'correct'], ['2', 'wrong'], ['3', 'correct']])
    // В боевой ai_jobs вердикта «после заполнения» нет — это поле только замера.
    expect(done.tasks as object[]).not.toContainEqual(expect.objectContaining({ seeded_verdict: expect.anything() }))

    expect(completed().p_findings).toEqual([expect.objectContaining({ file_id: 'file-1', page: 1, task: '2', category: 'calc' })])

    expect(touched('ai_benchmark_results')).toHaveLength(0)
    expect(state.fetches).toHaveLength(1)
    const call = state.fetches[0]
    expect(call.url).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(call.hasSignal).toBe(true)
    expect(call.headers.Authorization).toBe(`Bearer ${ENV.AI_API_KEY}`)
    expect(Object.keys(call.body as object)).toEqual(['model', 'messages', 'response_format', 'max_tokens', 'reasoning', 'usage'])
    expect(call.body).toMatchObject({
      model: 'qwen/qwen3.8-flash', response_format: { type: 'json_object' }, max_tokens: 16000, reasoning: { effort: 'low' },
    })
    expect(usageStarts()).toEqual([expect.objectContaining({ p_request: expect.objectContaining({
      operation: 'check', operation_id: 'job-1', job_id: 'job-1', purpose: 'grade', call_number: 1,
    }) })])
    expect(usageEnds()).toEqual([expect.objectContaining({ p_response: expect.objectContaining({
      model: 'served-model', upstream_provider: 'upstream', provider_request_id: 'gen-check',
      status: 'success', input_tokens: 1200, output_tokens: 340, cost_usd: 0.00521,
      cached_input_tokens: 100, reasoning_tokens: 200, duration_ms: expect.any(Number), retry_reason: null, finish_reason: 'stop',
    }) })])
  })

  it('привязывает фото к номеру и показывает пропущенное решение при неполной сдаче', async () => {
    const attempt = state.tables.topic_homework_attempts as Record<string, unknown>
    Object.assign(attempt, { status: 'submitted', photo_task_numbers: ['2', '4'] })
    const [file] = state.tables.topic_homework_attempt_files as Record<string, unknown>[]
    state.tables.topic_homework_attempt_files = [{ ...file, photo_task_number: '2' }]
    const model = modelAnswer() as { choices: { message: { content: string } }[] }
    const answer = JSON.parse(model.choices[0].message.content)
    answer.tasks = [answer.tasks[1]]
    answer.findings = [answer.findings[0]]
    model.choices[0].message.content = JSON.stringify(answer)
    state.model = { status: 200, body: model }

    const res = await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(await res.json()).toEqual({ job_id: 'job-1', findings: 1 })
    expect(JSON.stringify(state.fetches[0].body)).toContain('Задание №2')
    expect(completed().p_result).toMatchObject({
      tasks: [
        expect.objectContaining({ no: '2', verdict: 'wrong' }),
        expect.objectContaining({ no: '4', verdict: 'unchecked', note: 'Решение не приложено' }),
      ],
    })
  })

  it('учитывает обязательную схему и вывод при совпавших ответах, сохраняет признаки отдельно', async () => {
    const response = modelAnswer() as { choices: { message: { content: string } }[] }
    const message = response.choices[0].message
    const raw = JSON.parse(message.content)
    raw.tasks = [
      { no: '1', verdict: 'wrong', student_answer: '5', expected_answer: '5', reasoning_issue: 'incorrect_force_diagram', note: 'Сила реакции опоры направлена вдоль опоры.' },
      { no: '2', verdict: 'correct', student_answer: '7', expected_answer: '7', reasoning_issue: 'missing_derivation', note: 'Есть итоговая формула, но нет требуемого вывода.' },
      { no: '3', verdict: 'wrong', student_answer: '8', expected_answer: '8', note: '' },
    ]
    raw.findings = raw.tasks.slice(0, 2).map((task: { no: string; note: string }) => ({
      ...raw.findings[0], task: task.no, category: 'logic', text: task.note,
    }))
    raw.integrity_evidence = [{ kind: 'chat_interface', page: 1, quote: 'ChatGPT' }]
    message.content = JSON.stringify(raw)
    state.model = { status: 200, body: response }

    expect((await handler(post({ attempt_id: ATTEMPT_ID }))).status).toBe(200)
    expect(state.fetches).toHaveLength(1)
    expect(JSON.stringify(state.fetches[0].body)).toContain('подписи, направления, оси')
    const { p_result, p_findings } = completed()
    expect(p_result.tasks).toEqual([
      expect.objectContaining({ no: '1', verdict: 'partial', reasoning_issue: 'incorrect_force_diagram' }),
      expect.objectContaining({ no: '2', verdict: 'partial', reasoning_issue: 'missing_derivation' }),
      expect.objectContaining({ no: '3', verdict: 'correct' }),
    ])
    expect(p_result.integrity_assessment).toEqual({
      level: 'visible_ai_signals',
      evidence: [{ kind: 'chat_interface', page: 1, fileName: expect.any(String), quote: 'ChatGPT' }],
    })
    expect(JSON.stringify([p_result.summary, p_result.tasks, p_findings])).not.toContain('ChatGPT')
    expect(p_findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ task: '1', category: 'logic' }),
      expect.objectContaining({ task: '2', category: 'logic' }),
    ]))
  })

  it('передаёт обе страницы одного PDF под его номером', async () => {
    const attempt = state.tables.topic_homework_attempts as Record<string, unknown>
    Object.assign(attempt, { status: 'submitted', photo_task_numbers: ['2'] })
    const [file] = state.tables.topic_homework_attempt_files as Record<string, unknown>[]
    state.tables.topic_homework_attempt_files = [{ ...file, file_name: 'solution.pdf', mime_type: 'application/pdf', photo_task_number: '2' }]
    const model = modelAnswer() as { choices: { message: { content: string } }[] }
    const answer = JSON.parse(model.choices[0].message.content)
    answer.tasks = [answer.tasks[1]]
    model.choices[0].message.content = JSON.stringify(answer)
    state.model = { status: 200, body: model }

    const res = await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(await res.json()).toEqual(expect.objectContaining({ job_id: 'job-1', findings: expect.any(Number) }))
    const request = JSON.stringify(state.fetches[0].body)
    expect(request).toContain('Страница #1: Задание №2 · solution.pdf, стр. 1')
    expect(request).toContain('Страница #2: Задание №2 · solution.pdf, стр. 2')
  })

  it('по умолчанию использует Qwen3.8 Flash для проверки ДЗ', async () => {
    await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(state.fetches[0].body).toMatchObject({ model: 'qwen/qwen3.8-flash', max_tokens: 16000 })
  })

  it('HOMEWORK_AI_MODEL меняет модель только проверки ДЗ', async () => {
    state.env.HOMEWORK_AI_MODEL = ' some/other-model '
    await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(state.fetches[0].body).toMatchObject({ model: 'some/other-model', max_tokens: 6000 })
  })

  it('общий AI_MODEL не переопределяет модель проверки ДЗ', async () => {
    state.env.AI_MODEL = 'google/gemini-3.8-flash'
    await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(state.fetches[0].body).toMatchObject({ model: 'qwen/qwen3.8-flash', max_tokens: 16000 })
  })

  it('нет прав — 403 без модели и без записей', async () => {
    state.rpc = { data: null, error: { message: 'Нет прав на проверку' } }
    const res = await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Нет прав на проверку', job_id: null })
    expect(state.fetches).toHaveLength(0)
    expect(writes()).toHaveLength(0)
  })

  it('провал модели — задача failed с причиной, ответ 200', async () => {
    state.model = { status: 502, body: { error: { message: 'upstream down' }, usage: { cost: 0.014 } } }
    const res = await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(await res.json()).toEqual({ error: 'Модель отказала: 502 upstream down', job_id: 'job-1' })
    const last = touched('topic_homework_ai_jobs').at(-1)!.ops[0][1]
    expect(last).toMatchObject({ status: 'failed', last_error: 'Модель отказала: 502 upstream down' })
    expect(usageEnds()[0]).toMatchObject({ p_response: { status: 'http_error', http_status: 502, cost_usd: 0.014, input_tokens: null, output_tokens: null } })
    expect(state.fetches).toHaveLength(1)
    expect(touched('topic_homework_ai_finish')).toHaveLength(0)
  })

  it('пустой ответ Qwen с исчерпанным лимитом диагностируется и не вызывает платный повтор', async () => {
    state.model = { status: 200, body: {
      model: 'qwen/qwen3.8-flash',
      choices: [{ finish_reason: 'length', message: { content: '' } }],
      usage: { prompt_tokens: 13467, completion_tokens: 6000, completion_tokens_details: { reasoning_tokens: 6000 }, cost: 0.004 },
    } }
    const response = await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('обрезан по лимиту токенов') })
    expect(state.fetches).toHaveLength(1)
    expect(touched('topic_homework_ai_finish')).toHaveLength(0)
    expect(usageEnds()[0]).toMatchObject({ p_response: {
      status: 'provider_error', finish_reason: 'length', reasoning_tokens: 6000, cost_usd: 0.004,
    } })
  })

  it('таймаут при чтении HTTP 200 закрывает проверку, сохраняя известный статус без расчётной цены', async () => {
    const timeout = new DOMException('Timed out', 'TimeoutError')
    const signals = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort(timeout))
    state.model = { status: 200, body: null, bodyError: timeout, headers: { 'x-request-id': 'or-timeout' } }
    const response = await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('ответ за 125 с'), job_id: 'job-1' })
    expect(signals).toHaveBeenCalledWith(125000)
    expect(state.fetches).toHaveLength(1)
    expect(touched('topic_homework_ai_jobs').at(-1)?.ops[0][1]).toMatchObject({ status: 'failed' })
    expect(touched('topic_homework_ai_finish')).toHaveLength(0)
    expect(usageEnds()[0]).toMatchObject({ p_response: {
      status: 'transport_error', http_status: 200, provider_request_id: 'or-timeout',
    } })
    expect(usageEnds()[0]).not.toHaveProperty('p_response.cost_usd')
  })

  it('после долгой подготовки оставляет время на завершение заявки', async () => {
    vi.setSystemTime(100_000)
    const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(100_000).mockReturnValue(130_000)
    const signals = vi.spyOn(AbortSignal, 'timeout')
    await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(signals).toHaveBeenCalledWith(105000)
    clock.mockRestore()
  })

  it('402 закрывает задачу без повторного обращения к OpenRouter', async () => {
    state.model = { status: 402, body: { error: { message: 'Insufficient credits' } } }
    const response = await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('OpenRouter 402') })
    expect(state.fetches).toHaveLength(1)
    expect(touched('topic_homework_ai_jobs').at(-1)?.ops[0][1]).toMatchObject({ status: 'failed' })
    expect(touched('topic_homework_ai_finish')).toHaveLength(0)
    expect(usageEnds()[0]).toMatchObject({ p_response: { status: 'http_error', http_status: 402, cost_usd: null } })
  })

  it('429 повторяется один раз в рамках той же заявки и сохраняет результат один раз', async () => {
    state.model = { status: 429, headers: { 'Retry-After': '0' }, body: {} }
    state.nextModel = { status: 200, body: modelAnswer() }
    const response = await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(await response.json()).toMatchObject({ findings: 1 })
    expect(state.fetches).toHaveLength(2)
    expect(touched('topic_homework_ai_request_check')).toHaveLength(1)
    expect(touched('topic_homework_ai_finish')).toHaveLength(1)
    expect(usageStarts()).toEqual([1,2].map(call_number => expect.objectContaining({ p_request: expect.objectContaining({ call_number, operation_id: 'job-1' }) })))
    expect(usageEnds()).toEqual([
      expect.objectContaining({ p_response: expect.objectContaining({ status: 'http_error', retry_reason: null }) }),
      expect.objectContaining({ p_response: expect.objectContaining({ status: 'success', retry_reason: 'rate_limit_429' }) }),
    ])
  })

  it('учитывает три разбора PDF и оценивание в рамках одной проверки', async () => {
    state.tables.topic_material_items = (call: DbCall) => {
      const section = call.ops.find(op => op[0] === 'eq' && op[1] === 'section')?.[2]
      return [{ id: section, kind: 'pdf', storage_path: `${section}.pdf`, size_bytes: 256 }]
    }
    const ai = modelAnswer({ usage: { prompt_tokens: 200, completion_tokens: 50, cost: 0.003 } }) as {
      choices: { message: { annotations?: unknown } }[]
    }
    ai.choices[0].message.annotations = [{ file: { content: [{ type: 'text', text: 'Физическая формула и подробное условие задачи. '.repeat(35) }] } }]
    state.model = { status: 200, body: ai }
    await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(state.fetches).toHaveLength(4)
    expect(usageStarts()).toEqual(['solution_pdf','worksheet_pdf','criteria_pdf','grade'].map(purpose =>
      expect.objectContaining({ p_request: expect.objectContaining({ purpose, operation_id: 'job-1', attempt_id: ATTEMPT_ID }) })))
    expect(usageEnds()).toEqual(Array.from({ length: 4 }, () => expect.objectContaining({ p_response: expect.objectContaining({ cost_usd: 0.003 }) })))
  })

  it('один и тот же PDF в нескольких рубриках разбирается один раз', async () => {
    state.tables.topic_material_items = [{ id: 'material-1', kind: 'pdf', storage_path: 'material.pdf', size_bytes: 256 }]
    const ai = modelAnswer() as { choices: { message: { annotations?: unknown } }[] }
    const fullReference = 'Физическая формула и подробное условие задачи. '.repeat(35).trim()
    ai.choices[0].message.annotations = [{ file: { content: [{ type: 'text', text: fullReference }] } }]
    state.model = { status: 200, body: ai }
    await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(state.fetches).toHaveLength(2)
    expect(touched('topic_material_text_cache').filter(c => firstOp(c) === 'upsert')).toHaveLength(1)
    expect(completed().p_result).toMatchObject({ reference_state: 'used', worksheet_state: 'used' })
  })

  it('длинный Retry-After освобождает задачу и сообщает время повторной попытки', async () => {
    state.model = { status: 429, headers: { 'Retry-After': '60' }, body: {} }
    const response = await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('через 60 с') })
    expect(state.fetches).toHaveLength(1)
    expect(touched('topic_homework_ai_jobs').at(-1)?.ops[0][1]).toMatchObject({ status: 'failed' })
  })

  it('разовый запуск из очереди возвращает 429 без второго обращения', async () => {
    state.tables['topic_homework_ai_jobs#inserted'] = { id: 'job-once' }
    state.model = { status: 429, headers: { 'Retry-After': '0' }, body: {} }
    const response = await handler(post({ attempt_id: ATTEMPT_ID, queue_recheck: true, single_grade_request: true }, SECRET))
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('429') })
    expect(state.fetches).toHaveLength(1)
  })

  it('просроченная заявка не выдаётся за завершённую', async () => {
    state.finish = { data: false, error: null }
    const response = await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(await response.json()).toEqual({ job_id: 'job-1', skipped: 'claim_expired' })
    expect(touched('topic_homework_ai_jobs')).toHaveLength(1)
  })
})

describe('замер §247: доступ', () => {
  it('без заголовка — 401, ни базы, ни модели', async () => {
    const res = await handler(post(BENCH))
    expect(res.status).toBe(401)
    expect(state.db).toHaveLength(0)
    expect(state.fetches).toHaveLength(0)
  })

  it('неверный секрет — 401', async () => {
    const res = await handler(post(BENCH, { 'X-Cron-Secret': 'cron-secret-for-testz' }))
    expect(res.status).toBe(401)
    expect(state.db).toHaveLength(0)
  })

  it('CRON_SECRET в проекте не задан — 401 даже с пустым заголовком', async () => {
    delete state.env.CRON_SECRET
    const res = await handler(post(BENCH, { 'X-Cron-Secret': '' }))
    expect(res.status).toBe(401)
    expect(state.db).toHaveLength(0)
  })

  it('benchmark строкой без секрета — 401, а НЕ боевой путь с заявкой', async () => {
    const res = await handler(post({ ...BENCH, benchmark: 'true' }))
    expect(res.status).toBe(401)
    expect(state.db.filter(c => c.kind === 'rpc')).toHaveLength(0)
  })

  it('модель не из списка — 400 без модели и без записей', async () => {
    const res = await handler(post({ ...BENCH, model: 'openai/gpt-9' }, SECRET))
    expect(res.status).toBe(400)
    expect(state.fetches).toHaveLength(0)
    expect(state.db).toHaveLength(0)
  })

  it('работы нет — 404, строка не пишется', async () => {
    delete state.tables.topic_homework_attempts
    const res = await handler(post(BENCH, SECRET))
    expect(res.status).toBe(404)
    expect(writes()).toHaveLength(0)
    expect(state.fetches).toHaveLength(0)
  })
})

describe('замер §247: прогон', () => {
  it('строка в ai_benchmark_results; ни заявки, ни ai_jobs, ни находок', async () => {
    const res = await handler(post(BENCH, SECRET))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ status: 'ok', model: 'google/gemini-3.8-flash', tasks: 3, suggested_score: 3, error: null })

    expect(state.db.filter(c => c.kind === 'rpc' && !c.target.startsWith('homework_ai_request_'))).toHaveLength(0)
    expect(usageStarts()[0]).toMatchObject({ p_request: { operation: 'benchmark', benchmark_run_id: 'run-1', attempt_id: ATTEMPT_ID } })
    expect(touched('topic_homework_ai_jobs')).toHaveLength(0)
    expect(touched('topic_homework_ai_findings')).toHaveLength(0)
    expect(touched('topic_homework_review_tasks')).toHaveLength(0)
    expect(state.db.every(c => c.client === 'service')).toBe(true)
    expect(writes().map(c => c.target)).toEqual(['ai_benchmark_results'])

    const [upsert] = touched('ai_benchmark_results')
    expect(upsert.ops[0][0]).toBe('upsert')
    expect(upsert.ops[0][2]).toEqual({ onConflict: 'run_id,attempt_id,model' })
    const row = upsert.ops[0][1] as Record<string, any>
    expect(row).toMatchObject({
      run_id: 'run-1', attempt_id: ATTEMPT_ID, model: 'google/gemini-3.8-flash', status: 'ok',
      suggested_score: 3, readable: true, input_tokens: 1200, output_tokens: 340, error: null,
    })
    // Та же таблица, что легла бы в бою (фильтр findings.ts), плюс seeded_verdict.
    expect(row.tasks.map((t: any) => [t.no, t.verdict, t.seeded_verdict]))
      .toEqual([['1', 'correct', 'correct'], ['2', 'wrong', 'wrong'], ['3', 'correct', 'correct']])
    expect(row.meta).toMatchObject({ pages_sent: 2, reference_state: 'missing', max_tokens: 16000, served_model: 'served-model', dropped_findings: 2 })

    const call = state.fetches[0]
    expect(call.hasSignal).toBe(true)
    expect(call.body).toMatchObject({ model: 'google/gemini-3.8-flash', max_tokens: 16000, usage: { include: true }, response_format: { type: 'json_object' } })
  })

  it('промпт и страницы замера — дословно боевые', async () => {
    await handler(post({ attempt_id: ATTEMPT_ID }))
    const combat = state.fetches[0].body as Record<string, unknown>
    resetHarness({ env: { ...ENV }, rpc: { data: 'job-1', error: null }, tables: workTables(), model: { status: 200, body: modelAnswer() } })
    await handler(post({ ...BENCH, model: String(combat.model) }, SECRET))
    const bench = state.fetches[0].body as Record<string, unknown>
    expect(bench.model).toBe(combat.model)
    expect(bench.messages).toEqual(combat.messages)
    expect(bench.max_tokens).toBe(combat.max_tokens)
  })

  it.each([
    ['https://openrouter.ai/api/v1', { effort: 'low' }],
    ['https://alternative.invalid/v1', undefined],
  ] as const)('замер Qwen Flash применяет настройки поставщика %s', async (baseUrl, reasoning) => {
    state.env.AI_BASE_URL = baseUrl
    const model = 'qwen/qwen3.8-flash'
    const response = await handler(post({ ...BENCH, model }, SECRET))
    expect(await response.json()).toMatchObject({ status: 'ok', model, suggested_score: 3 })
    expect(state.fetches).toHaveLength(1)
    expect(state.fetches[0]).toMatchObject({
      url: `${baseUrl}/chat/completions`,
      body: { model, max_tokens: 16000, response_format: { type: 'json_object' } },
    })
    if (reasoning) expect(state.fetches[0].body).toHaveProperty('reasoning', reasoning)
    else expect(state.fetches[0].body).not.toHaveProperty('reasoning')
  })

  it('не отправляет compact_low альтернативному поставщику', async () => {
    state.env.AI_BASE_URL = 'https://alternative.invalid/v1'
    const response = await handler(post({ ...BENCH, prompt_variant: 'compact_low' }, SECRET))
    expect(response.status).toBe(400)
    expect(state.fetches).toHaveLength(0)
  })

  it('отказ модели — строка error с причиной, HTTP 200', async () => {
    state.model = { status: 429, body: { error: { message: 'Rate limit exceeded' } } }
    const res = await handler(post(BENCH, SECRET))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ status: 'error', error: 'Модель отказала: 429 Rate limit exceeded' })
    const row = touched('ai_benchmark_results')[0].ops[0][1] as Record<string, unknown>
    expect(row).toMatchObject({ status: 'error', tasks: null, suggested_score: null })
    expect(touched('topic_homework_ai_jobs')).toHaveLength(0)
  })

  it('JSON оборван по max_tokens — строка error с этой причиной и оплаченными токенами', async () => {
    state.model = {
      status: 200,
      body: {
        choices: [{ finish_reason: 'length', message: { content: '{"readable": true, "tasks": [{"no": "1", "verd' } }],
        usage: { prompt_tokens: 50000, completion_tokens: 16000, completion_tokens_details: { reasoning_tokens: 15000 }, cost: 0.03 },
      },
    }
    await handler(post(BENCH, SECRET))
    const row = touched('ai_benchmark_results')[0].ops[0][1] as Record<string, any>
    expect(row.status).toBe('error')
    expect(row.error).toMatch(/^Ответ обрезан по max_tokens \(выход 16000, из них рассуждение 15000\)\. Не удалось разобрать ответ модели/)
    expect(row).toMatchObject({ input_tokens: 50000, output_tokens: 16000, cost_usd: 0.03 })
    expect(usageEnds()[0]).toMatchObject({ p_response: { input_tokens: 50000, output_tokens: 16000, cost_usd: 0.03 } })
  })

  it('в работе нет файлов — строка error, модель не зовётся', async () => {
    state.tables.topic_homework_attempt_files = []
    state.tables.topic_material_items = [{ id: 'material-1', kind: 'pdf', storage_path: 'material.pdf', size_bytes: 256 }]
    await handler(post(BENCH, SECRET))
    const row = touched('ai_benchmark_results')[0].ops[0][1] as Record<string, unknown>
    expect(row).toMatchObject({ status: 'error', error: 'В работе нет файлов', latency_ms: null })
    expect(state.fetches).toHaveLength(0)
  })

  it('даже синтаксически целый JSON с признаком обрезания не переносит оценки', async () => {
    const answer = modelAnswer({ usage: { cost: 0.012, completion_tokens_details: { reasoning_tokens: 800 } } })
    const { choices } = answer as { choices: { finish_reason: string }[] }
    choices[0].finish_reason = 'length'
    state.model = { status: 200, body: answer }
    const res = await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(await res.json()).toMatchObject({ error: expect.stringContaining('обрезан по лимиту токенов') })
    expect(state.fetches).toHaveLength(1)
    expect(touched('topic_homework_ai_finish')).toHaveLength(0)
    expect(usageEnds()[0]).toMatchObject({ p_response: {
      status: 'provider_error', cost_usd: 0.012, finish_reason: 'length', reasoning_tokens: 800, cached_input_tokens: null,
    } })
  })

  it.each(['compact', 'compact_low'] as const)('вариант %s передаёт те же фото и сохраняет вердикты, оценку и разбор', async variant => {
    await handler(post(BENCH, SECRET))
    const baseline = touched('ai_benchmark_results')[0].ops[0][1] as Record<string, unknown>
    type ModelRequest = { messages: { role: string; content: { type: string }[] }[]; reasoning?: unknown }
    const baselineRequest = state.fetches[0].body as ModelRequest
    const answer = compactAnswer(modelAnswer())
    state.model = { status: 200, body: answer.response }
    await handler(post({ ...BENCH, prompt_variant: variant }, SECRET))
    const candidate = touched('ai_benchmark_results')[1].ops[0][1] as Record<string, unknown>
    expect(candidate).toMatchObject({
      run_id: `run-1:${variant}`, status: 'ok', tasks: baseline.tasks,
      suggested_score: baseline.suggested_score, meta: { prompt_variant: variant, dropped_findings: 2 },
    })
    const candidateRequest = state.fetches[1].body as ModelRequest
    const images = (value: ModelRequest) => value.messages.find(m => m.role === 'user')?.content.filter(p => p.type === 'image_url')
    expect(images(candidateRequest)).toEqual(images(baselineRequest))
    expect(candidateRequest.reasoning).toEqual(variant === 'compact_low' ? { effort: 'low' } : undefined)
    expect(answer.compact.length).toBeLessThan(answer.original.length)
  })

  it('компактный формат сохраняет текст и координаты и отклоняет неполную строку', async () => {
    const { decodeCompactGrade } = await import(/* @vite-ignore */ COMPACT_PATH)
    const answer = compactAnswer(modelAnswer())
    const raw = JSON.parse(answer.compact)
    expect(decodeCompactGrade(raw, false)).toEqual(JSON.parse(answer.original))
    raw.tasks[0].pop()
    expect(decodeCompactGrade(raw, false)).toBeNull()
  })

  it('ручной max_tokens уходит в тело', async () => {
    await handler(post({ ...BENCH, max_tokens: 24000 }, SECRET))
    expect(state.fetches[0].body).toMatchObject({ max_tokens: 24000 })
  })
})

describe('01.10: перепроверка очереди сервером (queue_recheck)', () => {
  const QUEUE = { queue_recheck: true, attempt_id: ATTEMPT_ID }

  it('без секрета — 401: ни заявки, ни модели, ни записей', async () => {
    const res = await handler(post(QUEUE))
    expect(res.status).toBe(401)
    expect(state.db.filter(c => c.kind === 'rpc')).toHaveLength(0)
    expect(writes()).toHaveLength(0)
    expect(state.fetches).toHaveLength(0)
  })

  it('с секретом: заявка сервисным ключом без пользователя, боевая проверка, модель из тела', async () => {
    state.tables['topic_homework_ai_jobs#inserted'] = { id: 'job-q' }
    state.env.AI_MODEL = 'qwen/qwen3-vl-235b-a22b-instruct'
    const res = await handler(post({ ...QUEUE, model: 'google/gemini-3.8-flash' }, SECRET))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ job_id: 'job-q', findings: 1 })
    expect(state.db.filter(c => c.kind === 'rpc' && c.client === 'user')).toHaveLength(0)
    const jobs = touched('topic_homework_ai_jobs')
    const insert = jobs.find(c => firstOp(c) === 'insert')!
    expect(insert.client).toBe('service')
    expect(insert.ops[0][1]).toEqual({ attempt_id: ATTEMPT_ID, requested_by: null })
    const done = jobs.filter(c => firstOp(c) === 'update').map(c => c.ops[0][1] as Record<string, unknown>)
    expect(done.map(d => d.status)).toEqual(['processing'])
    expect(completed().p_result).toMatchObject({ model: 'google/gemini-3.8-flash' })
    expect(state.fetches[0].body).toMatchObject({ model: 'google/gemini-3.8-flash', max_tokens: 16000 })
    expect(completed().p_findings).toHaveLength(1)
    expect(touched('ai_benchmark_results')).toHaveLength(0)
  })

  it('без модели в теле — боевая; модель не из списка — 400 без записей', async () => {
    state.tables['topic_homework_ai_jobs#inserted'] = { id: 'job-q' }
    await handler(post(QUEUE, SECRET))
    expect(state.fetches[0].body).toMatchObject({ model: 'qwen/qwen3.8-flash' })
    resetHarness({ env: { ...ENV }, rpc: { data: 'job-1', error: null }, tables: workTables(), model: { status: 200, body: modelAnswer() } })
    const res = await handler(post({ ...QUEUE, model: 'openai/gpt-9' }, SECRET))
    expect(res.status).toBe(400)
    expect(writes()).toHaveLength(0)
  })

  it('активная задача уже есть — 409, новую не создаём', async () => {
    state.tables.topic_homework_ai_jobs = [{ id: 'job-active' }]
    const res = await handler(post(QUEUE, SECRET))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ skipped: 'active_job', job_id: 'job-active' })
    expect(writes()).toHaveLength(0)
    expect(state.fetches).toHaveLength(0)
  })

  it('воркер Action забирает существующую заявку один раз', async () => {
    const jobId = '10000000-1000-4000-8000-000000000001'
    state.tables.topic_homework_attempts = { ...(state.tables.topic_homework_attempts as object), status: 'submitted' }
    const request = { ...QUEUE, job_id: jobId }
    const result = await handler(post(request, SECRET))
    expect(await result.json()).toEqual({ job_id: jobId, findings: 1 })
    const jobs = touched('topic_homework_ai_jobs')
    expect(jobs.some(call => firstOp(call) === 'insert')).toBe(false)
    expect(jobs[0].ops).toEqual(expect.arrayContaining([
      ['eq', 'id', jobId],
      ['eq', 'attempt_id', ATTEMPT_ID],
      ['eq', 'status', 'pending'],
    ]))

    state.tables['topic_homework_ai_jobs#claimed'] = null
    const duplicate = await handler(post(request, SECRET))
    expect(await duplicate.json()).toEqual({ job_id: jobId, skipped: 'already_claimed' })
    expect(state.fetches).toHaveLength(1)
  })
})

describe('§260: баллы по критериям учителя', () => {
  const CRITERIA = 'Задания 1–3 по 1 баллу; 4 — 2 балла (1 балл — одна ошибка). Перевод в оценку (максимум 5 баллов): 5 → «5», 4 → «4», 3 → «3», 0–2 → «2».'
  const TABLE = [{ min: 5, max: 5, grade: 5 }, { min: 4, max: 4, grade: 4 }, { min: 3, max: 3, grade: 3 }, { min: 0, max: 2, grade: 2 }]

  /** Ответ модели с баллами; корень — `grade_table` и `max_total`. */
  function pointsAnswer(root: Record<string, unknown>): unknown {
    const content = {
      readable: true,
      summary: 'Разбор',
      tasks: [
        { no: '1', verdict: 'correct', points: 1, max_points: 1, student_answer: '5', expected_answer: '5', note: '' },
        { no: '2', verdict: 'wrong', points: 0, max_points: 1, student_answer: '7', expected_answer: '7', note: '' },
        { no: '3', verdict: 'correct', points: '1', max_points: '1', student_answer: '2', expected_answer: '3', note: '' },
        { no: '4', verdict: 'correct', points: 1, max_points: 2, student_answer: '121', expected_answer: '112', note: 'одна ошибка' },
      ],
      confidence: 'high',
      findings: [],
      ...root,
    }
    return { choices: [{ message: { content: JSON.stringify(content) } }], usage: {} }
  }

  function withCriteria(): void {
    // Заглушка не различает рубрики по фильтру `section`: один текстовый
    // материал уходит и эталоном, и условием, и критериями — для этого теста
    // важно только, что критерии «дошли».
    state.tables.topic_material_items = [{ id: 'm-1', title: 'Ответы и критерии', content: CRITERIA, kind: 'text' }]
  }

  const doneUpdate = () => completed().p_result

  it('критерии дошли: промпт просит баллы и таблицу, сумма и оценка — кодом, столбцы §260 в записи', async () => {
    withCriteria()
    state.model = { status: 200, body: pointsAnswer({ grade_table: TABLE, max_total: 5 }) }
    await handler(post({ attempt_id: ATTEMPT_ID }))
    const prompt = JSON.stringify(state.fetches[0].body)
    expect(prompt).toContain('grade_table')
    expect(prompt).toContain('max_points')

    const done = doneUpdate()
    // №2: ответ совпал, 0 из 1 → поднят до 1; №3: ответ разошёлся, 1 из 1 →
    // 0; №4: 1 из 2. Итого 1 + 1 + 0 + 1 = 3 из 5 → «3» по таблице.
    expect(done).toMatchObject({ grading: 'criteria', points_total: 3, points_max: 5, suggested_score: 3, confidence: 'high' })
    expect(done.grade_table).toEqual([...TABLE].reverse())
    expect((done.tasks as { no: string; verdict: string; points: number }[]).map(t => [t.no, t.verdict, t.points]))
      .toEqual([['1', 'correct', 1], ['2', 'correct', 1], ['3', 'wrong', 0], ['4', 'partial', 1]])
    expect(String(done.summary)).toContain('Система поправила вердикт по заданию 3')
  })

  it('сверка не сошлась — оценки нет, пометка в разборе, уверенность не выше medium', async () => {
    withCriteria()
    state.model = { status: 200, body: pointsAnswer({ grade_table: TABLE, max_total: 6 }) }
    await handler(post({ attempt_id: ATTEMPT_ID }))
    const done = doneUpdate()
    expect(done).toMatchObject({ grading: 'criteria_mismatch', points_total: 3, points_max: 5, suggested_score: null, confidence: 'medium' })
    expect(String(done.summary)).toContain('Проверьте баллы: критерии прочитаны не полностью (сумма максимумов по заданиям 5, а в критериях максимум 6)')
  })

  it('балл за задачу с обязательным выводом не восстанавливается только по совпадению ответа', async () => {
    withCriteria()
    const response = pointsAnswer({ grade_table: TABLE, max_total: 5 }) as { choices: { message: { content: string } }[] }
    const message = response.choices[0].message
    const raw = JSON.parse(message.content)
    const note = 'Записана только итоговая формула без требуемого вывода.'
    Object.assign(raw.tasks[1], { note, reasoning_issue: 'missing_derivation' })
    raw.findings = [{ task: '2', page_index: 1, rect: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, category: 'logic', text: note }]
    message.content = JSON.stringify(raw)
    state.model = { status: 200, body: response }

    await handler(post({ attempt_id: ATTEMPT_ID }))
    expect(doneUpdate()).toMatchObject({ grading: 'criteria', points_total: 2, suggested_score: 2 })
    expect(doneUpdate().tasks).toContainEqual(expect.objectContaining({ no: '2', points: 0, verdict: 'wrong' }))
    expect(completed().p_findings).toContainEqual(expect.objectContaining({ task: '2', category: 'logic', text: note }))
  })

  it('компактный вариант сохраняет баллы по критериям и частично верное решение', async () => {
    withCriteria()
    state.model = { status: 200, body: pointsAnswer({ grade_table: TABLE, max_total: 5 }) }
    await handler(post(BENCH, SECRET))
    const baseline = touched('ai_benchmark_results')[0].ops[0][1] as Record<string, unknown>
    state.model = { status: 200, body: compactAnswer(pointsAnswer({ grade_table: TABLE, max_total: 5 }), true).response }
    const res = await handler(post({ ...BENCH, prompt_variant: 'compact' }, SECRET))
    expect(await res.json()).toMatchObject({ status: 'ok', suggested_score: 3 })
    expect(touched('ai_benchmark_results')[1].ops[0][1]).toMatchObject({
      tasks: baseline.tasks, suggested_score: baseline.suggested_score, meta: { points_total: 3, points_max: 5 },
    })
  })

  it('без критериев баллы модели не читаются, а запись — та же, что до §260 (без новых столбцов)', async () => {
    state.model = { status: 200, body: pointsAnswer({ grade_table: TABLE, max_total: 5 }) }
    await handler(post({ attempt_id: ATTEMPT_ID }))
    const prompt = JSON.stringify(state.fetches[0].body)
    expect(prompt).not.toContain('grade_table')
    const done = doneUpdate()
    for (const key of ['grading', 'points_total', 'points_max', 'grade_table']) expect(done).not.toHaveProperty(key)
    expect((done.tasks as object[]).some(t => 'points' in t)).toBe(false)
    // Прежний подсчёт по вердиктам: верных 2 (№1, №2 после сверки), неверных 2
    // (№3 и №4 понижены — ответ разошёлся) → 0,5 → «3». Баллы модели не участвуют.
    expect(done.suggested_score).toBe(3)
  })
})
