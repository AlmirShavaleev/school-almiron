/**
 * 15.11. Одновременные чтения RPC — одним rpc_batch; ответы раздаются в формате
 * PostgREST; без функции в базе и при обрыве сети — по одному, как раньше.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BATCH_WINDOW_MS, MAX_BATCH, __resetRpcBatchForTests, batchRpc } from '../perf/rpcBatch'
import { READ_RPC } from '../perf/readCoalesce'

const BASE = 'https://p.supabase.co'
const hdr = (t = 't1') => ({ Authorization: `Bearer ${t}`, apikey: 'anon', 'Content-Type': 'application/json' })
const rpc = (fn: string) => `${BASE}/rest/v1/rpc/${fn}`

beforeEach(() => { __resetRpcBatchForTests(); vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

async function settle() { await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS + 1) }

describe('batchRpc', () => {
  it('два чтения в одно окно — один rpc_batch; каждому свой статус и тело', async () => {
    const base = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      expect(body).toEqual({ p_calls: [{ fn: 'my_subscriptions', args: {} }, { fn: 'my_course_access', args: { p_course_id: 'c1' } }] })
      return new Response(JSON.stringify([{ status: 200, body: { active: true } }, { status: 403, body: { code: '42501', message: 'нет доступа' } }]), { status: 200 })
    })
    const f = batchRpc(base as unknown as typeof fetch)
    const a = f(rpc('my_subscriptions'), { method: 'POST', headers: hdr(), body: '{}' })
    const b = f(rpc('my_course_access'), { method: 'POST', headers: hdr(), body: '{"p_course_id":"c1"}' })
    await settle()
    const [ra, rb] = await Promise.all([a, b])
    expect(base).toHaveBeenCalledTimes(1)
    expect(String(base.mock.calls[0][0])).toBe(rpc('rpc_batch'))
    expect(ra.status).toBe(200)
    expect(await ra.json()).toEqual({ active: true })
    expect(rb.status).toBe(403)
    expect((await rb.json()).code).toBe('42501')
  })

  it('JSON null и скаляры отдаются как у PostgREST', async () => {
    const base = vi.fn(async (_u: RequestInfo | URL, _i?: RequestInit) => new Response(JSON.stringify([{ status: 200, body: null }, { status: 200, body: true }]), { status: 200 }))
    const f = batchRpc(base as unknown as typeof fetch)
    const a = f(rpc('my_topic_rating'), { method: 'POST', headers: hdr(), body: '{"p_topic_id":"t"}' })
    const b = f(rpc('subscription_enabled'), { method: 'POST', headers: hdr(), body: '{}' })
    await settle()
    expect(await (await a).text()).toBe('null')
    expect(await (await b).json()).toBe(true)
  })

  it('один вызов в окне — уходит как есть, без пакета', async () => {
    const base = vi.fn(async (_u: RequestInfo | URL, _i?: RequestInit) => new Response('{}', { status: 200 }))
    const f = batchRpc(base as unknown as typeof fetch)
    const a = f(rpc('my_work_mode'), { method: 'POST', headers: hdr(), body: '{}' })
    await settle()
    await a
    expect(String(base.mock.calls[0][0])).toBe(rpc('my_work_mode'))
  })

  it('разные входы (токены) не попадают в один пакет', async () => {
    const base = vi.fn(async (_u: RequestInfo | URL, _i?: RequestInit) => new Response('{}', { status: 200 }))
    const f = batchRpc(base as unknown as typeof fetch)
    const a = f(rpc('my_work_mode'), { method: 'POST', headers: hdr('t1'), body: '{}' })
    const b = f(rpc('my_work_mode'), { method: 'POST', headers: hdr('t2'), body: '{}' })
    await settle()
    await Promise.all([a, b])
    expect(base).toHaveBeenCalledTimes(2)
    expect(base.mock.calls.every(c => String(c[0]) === rpc('my_work_mode'))).toBe(true)
  })

  it('анонимные вызовы сразу уходят в исходные RPC со своими правами', async () => {
    const base = vi.fn(async (_u: RequestInfo | URL) => new Response('{}'))
    const f = batchRpc(base as typeof fetch)
    const headers = hdr('anon')
    await Promise.all([
      f(rpc('my_work_mode'), { method: 'POST', headers }),
      f(rpc('subscription_enabled'), { method: 'POST', headers }),
    ])
    expect(base.mock.calls.map(([url]) => url)).toEqual([rpc('my_work_mode'), rpc('subscription_enabled')])
  })

  it('не из списка чтения, single() и записи — мимо пакета сразу', async () => {
    const base = vi.fn(async (_u: RequestInfo | URL, _i?: RequestInit) => new Response('{}', { status: 200 }))
    const f = batchRpc(base as unknown as typeof fetch)
    await f(rpc('topic_autocheck_check'), { method: 'POST', headers: hdr(), body: '{}' })
    await f(rpc('my_work_mode'), { method: 'POST', headers: { ...hdr(), Accept: 'application/vnd.pgrst.object+json' }, body: '{}' })
    await f(`${BASE}/rest/v1/topics?id=eq.1`, { headers: hdr() })
    expect(base).toHaveBeenCalledTimes(3)
  })

  it('rpc_batch нет в базе (404) — каждый вызов по одному, пакет выключается', async () => {
    const base = vi.fn(async (u: RequestInfo | URL) =>
      String(u).endsWith('/rpc_batch') ? new Response('{"code":"PGRST202"}', { status: 404 }) : new Response('"ok"', { status: 200 }))
    const f = batchRpc(base as unknown as typeof fetch)
    const a = f(rpc('my_work_mode'), { method: 'POST', headers: hdr(), body: '{}' })
    const b = f(rpc('my_subscriptions'), { method: 'POST', headers: hdr(), body: '{}' })
    await settle()
    expect(await (await a).json()).toBe('ok')
    expect(await (await b).json()).toBe('ok')
    base.mockClear()
    const c = f(rpc('my_work_mode'), { method: 'POST', headers: hdr(), body: '{}' })
    const d = f(rpc('my_subscriptions'), { method: 'POST', headers: hdr(), body: '{}' })
    await settle()
    await Promise.all([c, d])
    expect(base.mock.calls.some(x => String(x[0]).endsWith('/rpc_batch'))).toBe(false)
  })

  it('ошибка пакета целиком (504 пула) — каждому тот же ответ', async () => {
    const base = vi.fn(async (_u: RequestInfo | URL, _i?: RequestInit) => new Response('{"code":"PGRST003"}', { status: 504 }))
    const f = batchRpc(base as unknown as typeof fetch)
    const a = f(rpc('my_work_mode'), { method: 'POST', headers: hdr(), body: '{}' })
    const b = f(rpc('my_subscriptions'), { method: 'POST', headers: hdr(), body: '{}' })
    await settle()
    expect((await a).status).toBe(504)
    expect((await (await b).json()).code).toBe('PGRST003')
    expect(base).toHaveBeenCalledTimes(1)
  })

  it('таймаут пакета не повторяет вычисления; следующий запрос может восстановиться', async () => {
    const base = vi.fn(async (u: RequestInfo | URL, _i?: RequestInit) =>
      String(u).endsWith('/rpc_batch')
        ? new Response('{"code":"57014","message":"canceling statement due to statement timeout"}', { status: 500 })
        : new Response(`"${String(u).split('/').pop()}"`, { status: 200 }))
    const f = batchRpc(base as unknown as typeof fetch)
    const a = f(rpc('my_work_mode'), { method: 'POST', headers: hdr(), body: '{}' })
    const b = f(rpc('my_subscriptions'), { method: 'POST', headers: hdr(), body: '{}' })
    await settle()
    expect((await a).status).toBe(500)
    expect((await (await b).json()).code).toBe('57014')
    expect(base.mock.calls.map(c => String(c[0]).split('/').pop())).toEqual(['rpc_batch'])

    base.mockClear()
    base.mockImplementation(async () => new Response(JSON.stringify([{ status: 200, body: 1 }, { status: 200, body: 2 }])))
    const c = f(rpc('my_work_mode'), { method: 'POST', headers: hdr(), body: '{}' })
    const d = f(rpc('my_subscriptions'), { method: 'POST', headers: hdr(), body: '{}' })
    await settle()
    expect(await (await c).json()).toBe(1)
    expect(await (await d).json()).toBe(2)
    expect(base).toHaveBeenCalledTimes(1)
    expect(String(base.mock.calls[0][0])).toBe(rpc('rpc_batch'))
  })

  it('прочая 500 пакета (не таймаут) — каждому тот же ответ, без повторов', async () => {
    const base = vi.fn(async (_u: RequestInfo | URL, _i?: RequestInit) => new Response('{"code":"XX000"}', { status: 500 }))
    const f = batchRpc(base as unknown as typeof fetch)
    const a = f(rpc('my_work_mode'), { method: 'POST', headers: hdr(), body: '{}' })
    const b = f(rpc('my_subscriptions'), { method: 'POST', headers: hdr(), body: '{}' })
    await settle()
    expect((await a).status).toBe(500)
    expect((await (await b).json()).code).toBe('XX000')
    expect(base).toHaveBeenCalledTimes(1)
  })

  it(`в пакете не больше ${MAX_BATCH} вызовов`, async () => {
    const base = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      const n = JSON.parse(String(init?.body)).p_calls.length
      return new Response(JSON.stringify(Array.from({ length: n }, () => ({ status: 200, body: 1 }))), { status: 200 })
    })
    const f = batchRpc(base as unknown as typeof fetch)
    const all = Array.from({ length: MAX_BATCH + 2 }, (_, i) =>
      f(rpc('my_course_access'), { method: 'POST', headers: hdr(), body: `{"p_course_id":"c${i}"}` }))
    await settle()
    await Promise.all(all)
    const sizes = base.mock.calls.map(c => JSON.parse(String(c[1]?.body)).p_calls.length)
    expect(sizes).toEqual([MAX_BATCH, 2])
    expect(MAX_BATCH).toBeLessThanOrEqual(6)
  })

  it('список функций на клиенте совпадает со списком в миграции rpc_batch', () => {
    const sql = readFileSync(resolve(__dirname, '../../../supabase/migrations/20261115131549_rpc_batch_fix_arg_types.sql'), 'utf8')
    const block = sql.slice(sql.indexOf('v_allowed constant text[] := array['), sql.indexOf('];'))
    const names = [...block.matchAll(/'([a-z_]+)'/g)].map(m => m[1]).sort()
    expect(names).toEqual([...READ_RPC].sort())
  })
})
