import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { afterEach, expect, it, vi } from 'vitest'
import { savePush } from '@/lib/studentPush'

const invoke = vi.hoisted(() => vi.fn(async (name: string, args: object) => ({ data: { ok: true }, name, args })))
vi.mock('@/lib/supabase', () => ({ supabase: {
  auth: { getSession: async () => ({ data: { session: { user: { id: 'pilot' }, access_token: 'token' } } }) },
  functions: { invoke },
} }))
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

it('replaces the old test key only on consent, saves per-device choices and unsubscribes', async () => {
  const requestPermission = vi.fn().mockResolvedValueOnce('denied').mockResolvedValue('granted')
  vi.stubGlobal('Notification', { permission: 'default', requestPermission })
  const old = { options: { applicationServerKey: new ArrayBuffer(65) }, unsubscribe: vi.fn() }
  const fresh = { endpoint: 'push', unsubscribe: vi.fn(), toJSON: () => ({endpoint: 'push'}) }
  const pushManager = {
    getSubscription: vi.fn().mockResolvedValueOnce(old).mockResolvedValue(fresh),
    subscribe: vi.fn().mockResolvedValue(fresh),
  }
  const reg = { pushManager } as unknown as ServiceWorkerRegistration
  const key = Buffer.alloc(65, 1).toString('base64url')
  const prefs = { assigned: false, reviewed: true }
  await expect(savePush('pilot', reg, key, prefs)).rejects.toThrow('permission')
  expect(old.unsubscribe).not.toHaveBeenCalled()
  expect(invoke).not.toHaveBeenCalled()
  await savePush('pilot', reg, key, prefs)
  expect(old.unsubscribe).toHaveBeenCalledOnce()
  expect(invoke.mock.calls[0][1]).toMatchObject({body: {action:'subscribe', endpoint:'push', ...prefs}})
  await savePush('pilot', reg, key, { assigned: false, reviewed: false })
  expect(invoke.mock.calls[1][1]).toMatchObject({body: {action:'unsubscribe', endpoint:'push'}})
  expect(fresh.unsubscribe).toHaveBeenCalledOnce()
  expect(requestPermission).toHaveBeenCalledTimes(2)
})

it('only shows generic messages and opens the fixed local homework route', async () => {
  const handlers: Record<string, (event: object) => void> = {}
  const showNotification = vi.fn()
  const openWindow = vi.fn()
  const self = {
    addEventListener(name: string, handler: (event: object) => void) { handlers[name] = handler },
    location: { origin: 'https://school.test' }, registration: { showNotification },
    clients: { matchAll: async () => [], openWindow },
  }
  runInNewContext(readFileSync('pwa/worker.js','utf8'), { self, VERSION: 'test', URL })
  for (const kind of ['unknown', 'assigned', 'reviewed']) {
    handlers.push({data: {json: () => ({kind, tag:'abc', comment:'private', url:'https://remote.test'})}, waitUntil: vi.fn()})
  }
  expect(showNotification).toHaveBeenCalledTimes(2)
  expect(JSON.stringify(showNotification.mock.calls)).not.toMatch(/private|remote/)
  expect(showNotification.mock.calls[0][1].body).toContain('задание')
  expect(showNotification.mock.calls[1][1].body).toContain('проверил')
  const waitUntil = vi.fn()
  handlers.notificationclick({ notification: {data:{homework:true}, close:vi.fn()}, waitUntil })
  await waitUntil.mock.calls[0][0]
  expect(openWindow).toHaveBeenCalledWith('https://school.test/my-homework')
  for (const kind of ['submitted','resubmitted']) {
    handlers.push({data: {json: () => ({kind, tag:'abc', student:'private'})}, waitUntil: vi.fn()})
  }
  expect(showNotification.mock.calls[2][1].body).toContain('Новая работа')
  expect(showNotification.mock.calls[3][1].body).toContain('повторно')
  expect(JSON.stringify(showNotification.mock.calls)).not.toContain('private')
  handlers.notificationclick({ notification: { data:showNotification.mock.calls[3][1].data, close:vi.fn() }, waitUntil })
  await waitUntil.mock.calls[1][0]
  expect(openWindow).toHaveBeenLastCalledWith('https://school.test/homework-queue')
})
