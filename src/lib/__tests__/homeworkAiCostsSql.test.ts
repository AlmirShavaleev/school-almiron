import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const db = new PGlite()
const sql = readFileSync(resolve(__dirname, '../../../supabase/migrations/20261204160812_homework_ai_costs.sql'), 'utf8')
const attempt = randomUUID()
const job = randomUUID()

beforeAll(async () => {
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create function public.is_admin_or_owner() returns boolean language sql stable
      as $$ select current_setting('test.school_role', true) in ('admin','owner') $$;
    create table public.topic_homework (id uuid primary key, title text);
    create table public.topic_homework_attempts (id uuid primary key, homework_id uuid references public.topic_homework);
    create table public.topic_homework_ai_jobs (id uuid primary key, status text);
    grant select on public.topic_homework_ai_jobs, public.topic_homework, public.topic_homework_attempts to authenticated;
    insert into public.topic_homework values ('${attempt}', 'Баллистика');
    insert into public.topic_homework_attempts values ('${attempt}', '${attempt}');
    insert into public.topic_homework_ai_jobs values ('${job}','failed');
    set time zone 'America/Los_Angeles';
  `)
  await db.exec(sql)
  await db.exec(readFileSync(resolve(__dirname, '../../../supabase/migrations/20261204171112_homework_ai_token_diagnostics.sql'), 'utf8'))
}, 20_000)

afterAll(() => db.close())

async function start(id: string, operationId = job, callNumber = 1, purpose = 'grade') {
  await db.query('select public.homework_ai_request_start($1::jsonb)', [JSON.stringify({
    id, attempt_id: attempt, job_id: job, operation_id: operationId, operation: 'check', provider: 'openrouter.ai',
    requested_model: 'vendor/model', purpose, call_number: callNumber,
  })])
}

async function finish(id: string, payload: Record<string, unknown>, kind?: string) {
  await db.query('select public.homework_ai_request_finish($1,$2::jsonb,$3)', [id, JSON.stringify(payload), kind ?? null])
}

async function report(filter = 'all', operation?: string) {
  const r = await db.query<{ report: Record<string, unknown> }>('select public.homework_ai_cost_report(30,$1,$2,$3) as report', [filter, attempt, operation ?? null])
  return r.rows[0].report
}

describe('Учёт расходов ИИ в PostgreSQL', () => {
  it('группирует PDF, отказ и повтор в проверку, учитывая generation ID один раз', async () => {
    const operation = randomUUID()
    const pdf = randomUUID()
    const failed = randomUUID()
    const ok = randomUUID()
    const duplicate = randomUUID()
    await start(pdf, operation, 1, 'solution_pdf')
    await start(pdf, operation, 1, 'solution_pdf')
    await finish(pdf, { status: 'success', input_tokens: 10, output_tokens: 2, cost_usd: 0.012, generation_id: 'gen-pdf' })
    await start(failed, operation)
    await finish(failed, { status: 'http_error', http_status: 429, input_tokens: 1, output_tokens: 1, cost_usd: 0.02, generation_id: 'gen-fail' })
    await start(ok, operation, 2)
    await finish(ok, {
      status: 'success', input_tokens: 20, output_tokens: 5, generation_id: 'gen-ok',
      cached_input_tokens: 7, reasoning_tokens: 3, duration_ms: 412, retry_reason: 'rate_limit_429', finish_reason: 'stop',
    })
    await start(duplicate, operation, 3)
    await finish(duplicate, { status: 'success', input_tokens: 20, output_tokens: 5, cost_usd: 0.018, generation_id: 'gen-ok' })
    await finish(ok, { status: 'success', cost_usd: 10, generation_id: 'gen-ok' })
    const diagnostics = await db.query(`
      select cached_input_tokens, reasoning_tokens, duration_ms, retry_reason, finish_reason
      from public.homework_ai_requests where id = $1
    `, [ok])
    expect(diagnostics.rows).toEqual([{
      cached_input_tokens: 7, reasoning_tokens: 3, duration_ms: 412, retry_reason: 'rate_limit_429', finish_reason: 'stop',
    }])

    await db.exec("set test.school_role = 'admin'; set role authenticated;")
    try {
      const stats = await report('all', operation)
      expect(stats.totals).toMatchObject({ checks: 1, requests: 3, total_usd: 0.05, today_usd: 0.05, week_usd: 0.05,
        month_usd: 0.05, average_check_usd: 0.05, successful_usd: 0.03, unsuccessful_usd: 0.02, failed_checks_usd: 0.05,
        input_tokens: 31, output_tokens: 8, unknown_cost: 0 })
      expect(stats.checks).toEqual([expect.objectContaining({ operation_id: operation, homework_title: 'Баллистика', cost_usd: 0.05, requests: 3, status: 'failed' })])
      expect((await report('retry', operation)).recent).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: ok, is_retry: true }), expect.objectContaining({ id: duplicate, status: 'duplicate', cost_usd: null }),
      ]))
      expect((await report('paid_errors', operation)).recent).toHaveLength(3)
    } finally { await db.exec('reset role;') }
  })

  it('берёт только актуальный тариф точной модели и хранит NULL при неполных данных', async () => {
    await db.exec(`
      insert into public.homework_ai_tariffs
        (model,upstream_provider,input_kind,input_usd_per_token,output_usd_per_token,source_url,verified_at,expires_at)
      values ('vendor/model','upstream','text',0.00001,0.00003,'https://openrouter.ai/vendor/model',now()-interval '1 hour',now()+interval '1 hour'),
             ('vendor/model','upstream','vision',0.00002,0.00004,'https://openrouter.ai/vendor/model',now()-interval '2 days',now()-interval '1 day');
    `)
    const response = { status: 'success', model: 'vendor/model', upstream_provider: 'upstream', input_tokens: 100, output_tokens: 20 }
    const ids = Array.from({ length: 6 }, () => randomUUID())
    for (const id of ids) await start(id)
    await finish(ids[0], response, 'text')
    await finish(ids[1], response, 'vision')
    await finish(ids[2], { ...response, input_tokens: null }, 'text')
    await finish(ids[3], { ...response, cost_usd: 0, output_tokens: null }, 'text')
    await finish(ids[4], { ...response, upstream_provider: 'other' }, 'text')
    await finish(ids[5], { ...response, status: 'http_error', http_status: 402 }, 'text')
    const { rows } = await db.query('select cost_usd::text as cost, cost_source as source from public.homework_ai_requests where id = any($1::uuid[]) order by array_position($1::uuid[],id)', [ids])
    expect(rows).toEqual([
      { cost: '0.00160', source: 'estimate' }, { cost: null, source: null }, { cost: null, source: null },
      { cost: '0', source: 'openrouter' }, { cost: null, source: null }, { cost: null, source: null },
    ])
  })

  it('разделяет сутки, неделю и границу месяца по Москве при другой зоне SQL-сессии', async () => {
    const operation = randomUUID()
    const ids = Array.from({ length: 5 }, () => randomUUID())
    for (const [i,id] of ids.entries()) {
      await start(id, operation)
      await finish(id, { status: 'success', cost_usd: i + 1, input_tokens: i === 0 ? 60_000 : 2 })
    }
    const { rows } = await db.query<{ today: string; month: string }>(`
      select ((statement_timestamp() at time zone 'Europe/Moscow')::date)::text as today,
             date_trunc('month',statement_timestamp() at time zone 'Europe/Moscow')::date::text as month
    `)
    const { today, month } = rows[0]
    const todayMs = Date.parse(`${today}T00:00:00+03:00`), monthMs = Date.parse(`${month}T00:00:00+03:00`)
    const times = [todayMs, todayMs - 1, todayMs - 6*86_400_000, monthMs, monthMs - 1]
    for (const [i,id] of ids.entries()) await db.query('update public.homework_ai_requests set started_at=$1 where id=$2', [new Date(times[i]).toISOString(), id])
    const expected = (startMs: number) => times.reduce((acc, time, i) => acc + (time >= startMs ? i + 1 : 0), 0)

    await db.exec("set test.school_role = 'owner'; set role authenticated;")
    try {
      const stats = await report('all', operation)
      expect(stats.totals).toMatchObject({ today_usd: expected(todayMs), week_usd: expected(todayMs-6*86_400_000), month_usd: expected(monthMs) })
      expect(stats.days).toEqual(expect.arrayContaining([expect.objectContaining({ day: today, cost_usd: expected(todayMs) })]))
      expect((await report('high_tokens', operation)).recent).toEqual([expect.objectContaining({ id: ids[0], high_tokens: true })])
    } finally { await db.exec('reset role;') }
  })

  it('ученик не может прочитать журнал, тарифы или вызвать финансовый RPC', async () => {
    await db.exec("set test.school_role = 'student'; set role authenticated;")
    try {
      expect((await db.query('select id from public.homework_ai_requests')).rows).toEqual([])
      await expect(report()).rejects.toMatchObject({ code: '42501' })
      await expect(db.query('select * from public.homework_ai_tariffs')).rejects.toMatchObject({ code: '42501' })
      await expect(db.query(`select public.homework_ai_request_start('{}'::jsonb)`)).rejects.toMatchObject({ code: '42501' })
    } finally { await db.exec('reset role;') }
  })
})
