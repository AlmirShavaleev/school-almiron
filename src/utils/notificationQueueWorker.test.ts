import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as telegram from '../../supabase/functions/_shared/variant-telegram'
import * as reminders from '../../supabase/functions/_shared/student-reminders'
import * as digest from '../../supabase/functions/_shared/homework-digest'
import * as assignment from '../../supabase/functions/_shared/homework-assignment'

const source = readFileSync('supabase/functions/process-notification-queue/index.ts', 'utf8')
const workerJs = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText

function fixture() {
  const planId = '7ed269d9-4ecd-4445-9734-fa1ea494862c'
  const queue = {
    id: 'queue-1', profile_id: 'profile-1', event_type: 'student_work_plan',
    status: 'pending', attempts: 0, scheduled_for: new Date().toISOString(), last_error: null as string | null,
    payload: {
      kind: 'published', title: 'Тебе назначен новый план работы!', plan_title: '№1 — Планиметрия & углы',
      course_titles: 'ЕГЭ. Математика — 1 часть', starts_on: '2026-12-07', ends_on: '2026-12-13', due_on: '2026-12-13',
      task_count: 144, item_count: 7, link: '/my-work-plan/' + planId,
    },
  }
  const settings = {
    appUrl: 'https://school.example',
    conn: { is_enabled: true, telegram_chat_id: 12345 } as { is_enabled: boolean; telegram_chat_id: number } | null,
    connectionError: null as string | null,
    prefs: { telegram: true, homework: true },
  }
  const telegramFetch = vi.fn<typeof fetch>()
  const db = {
    rpc: async (fn: string) => {
      if (fn !== 'claim_notification_queue') throw Error(fn)
      if (queue.status !== 'pending' || Date.parse(queue.scheduled_for) > Date.now()) return { data: [] }
      queue.status = 'processing'
      return { data: [{ ...queue }] }
    },
    from(table: string) {
      if (table === 'notification_queue') return {
        update: (patch: object) => ({ eq: async (key: string, id: string) => {
          expect([key, id]).toEqual(['id', queue.id])
          Object.assign(queue, patch)
          return { error: null }
        } }),
      }
      if (table === 'telegram_connections') return {
        select: () => ({ eq: () => ({ is: () => ({ maybeSingle: async () => ({
          data: settings.conn, error: settings.connectionError,
        }) }) }) }),
      }
      if (table === 'notification_prefs') return {
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: settings.prefs }) }) }),
      }
      throw Error(table)
    },
  }
  const imports: Record<string, unknown> = {
    'https://esm.sh/@supabase/supabase-js@2': { createClient: () => db },
    '../_shared/variant-telegram.ts': telegram,
    '../_shared/student-reminders.ts': reminders,
    '../_shared/homework-digest.ts': digest,
    '../_shared/homework-assignment.ts': assignment,
  }
  const serve = vi.fn<(handler: (request: Request) => Promise<Response>) => void>()
  const env = { get: (name: string) => name === 'APP_URL' ? settings.appUrl : 'mock-secret' }
  new Function('require', 'exports', 'Deno', 'fetch', 'console', workerJs)(
    (name: string) => { if (!(name in imports)) throw Error(name); return imports[name] },
    {}, { serve, env }, telegramFetch, { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
  )
  const run = () => serve.mock.calls[0][0](new Request('https://harness.invalid', {
    method: 'POST', headers: { 'X-Cron-Secret': 'mock-secret' },
  }))
  return { planId, queue, settings, telegramFetch, run }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-07T09:00:00Z'))
})

afterEach(() => vi.useRealTimers())

describe('воркер отправки назначения плана', () => {
  it('посылает карточку ученику и открывает именно его план', async () => {
    const { telegramFetch, planId, queue, run } = fixture()
    telegramFetch.mockResolvedValue(Response.json({ ok: true, result: { message_id: 1 } }))
    expect(await (await run()).json()).toMatchObject({ sent: 1 })
    expect(telegramFetch).toHaveBeenCalledTimes(1)
    const [url, request] = telegramFetch.mock.calls[0]
    expect(url).toBe('https://api.telegram.org/botmock-secret/sendMessage')
    const payload = JSON.parse(String(request?.body))
    expect(payload).toMatchObject({
      chat_id: 12345, parse_mode: 'HTML', reply_markup: {
        inline_keyboard: [[{ text: 'Перейти к плану', url: 'https://school.example/my-work-plan/' + planId }]],
      },
    })
    expect(payload.text).toContain('№1 — Планиметрия &amp; углы')
    expect(payload.text).toContain('Курс: ЕГЭ. Математика — 1 часть')
    expect(payload.text).toContain('Период: 7–13 декабря')
    expect(payload.text).toContain('Количество задач: 144')
    expect(payload.text).toContain('Срок выполнения: 13 декабря')
    expect(queue).toMatchObject({ status: 'sent', attempts: 1, last_error: null })
    expect(await (await run()).json()).toMatchObject({ sent: 0 })
    expect(telegramFetch).toHaveBeenCalledTimes(1)
  })

  it('повторяет 429 после указанной Telegram задержки и 5xx после паузы', async () => {
    const { telegramFetch, queue, run } = fixture()
    telegramFetch.mockResolvedValueOnce(Response.json({ parameters: { retry_after: 75 } }, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ description: 'Service unavailable' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
    await run()
    expect(queue).toMatchObject({ status: 'pending', attempts: 1, scheduled_for: '2026-12-07T09:01:15.000Z' })
    await run()
    expect(telegramFetch).toHaveBeenCalledTimes(1)
    vi.setSystemTime(new Date(queue.scheduled_for))
    await run()
    expect(queue).toMatchObject({ status: 'pending', attempts: 2, scheduled_for: '2026-12-07T09:03:15.000Z' })
    vi.setSystemTime(new Date(queue.scheduled_for))
    expect(await (await run()).json()).toMatchObject({ sent: 1 })
    expect(queue).toMatchObject({ status: 'sent', attempts: 3, last_error: null })
    expect(telegramFetch).toHaveBeenCalledTimes(3)
  })

  it.each(['connection', 'preferences'] as const)('проверяет состояние %s перед отправкой', async kind => {
    const { settings, telegramFetch, queue, run } = fixture()
    if (kind === 'connection') settings.conn = null
    else settings.prefs.telegram = false
    expect(await (await run()).json()).toMatchObject({ skipped: 1 })
    expect(queue.status).toBe('cancelled')
    expect(telegramFetch).not.toHaveBeenCalled()
  })

  it('временная ошибка чтения подключения оставляет уведомление в очереди', async () => {
    const { settings, queue, telegramFetch, run } = fixture()
    settings.connectionError = 'temporary storage error'
    expect(await (await run()).json()).toMatchObject({ failed: 1 })
    expect(queue).toMatchObject({ status: 'pending', attempts: 1 })
    expect(telegramFetch).not.toHaveBeenCalled()
  })

  it('при неверной конфигурации ссылки не отправляет карточку без кнопки', async () => {
    const { settings, queue, telegramFetch, run } = fixture()
    settings.appUrl = 'http://localhost:5173'
    expect(await (await run()).json()).toMatchObject({ failed: 1 })
    expect(queue).toMatchObject({ status: 'pending', attempts: 1, last_error: 'Could not build the work plan link' })
    expect(telegramFetch).not.toHaveBeenCalled()
  })
})
