import { afterEach, expect, it, vi } from 'vitest'
import { rumTransport } from '../perf/rumTransport'

type Session = { access_token: string; expires_at: number } | null
const auth = vi.hoisted(() => ({
  getSession: async () => ({ data: { session: null } }),
  onAuthStateChange: vi.fn<(cb: (event: string, session: Session) => void) => void>(),
}))

vi.mock('@/lib/supabase', () => ({
  supabase: { auth }, SUPABASE_URL: 'https://example.test', SUPABASE_ANON_KEY: 'anon',
}))

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('не отправляет keepalive с истёкшим JWT и возобновляет отправку после обновления', () => {
  vi.useFakeTimers()
  vi.setSystemTime(100_000)
  const send = vi.fn().mockResolvedValue(new Response())
  vi.stubGlobal('fetch', send)
  const notify = auth.onAuthStateChange.mock.calls[0][0]
  notify('INITIAL_SESSION', { access_token: 'old', expires_at: 101 })
  expect(rumTransport.signedIn()).toBe(true)

  vi.setSystemTime(101_000)
  rumTransport.sendOnExit([])
  expect(send).not.toHaveBeenCalled()
  expect(rumTransport.signedIn()).toBe(false)

  notify('TOKEN_REFRESHED', { access_token: 'fresh', expires_at: 200 })
  expect(rumTransport.signedIn()).toBe(true)
  rumTransport.sendOnExit([])
  expect(send).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
    keepalive: true, headers: expect.objectContaining({ Authorization: 'Bearer fresh' }),
  }))
  notify('SIGNED_OUT', null)
  rumTransport.sendOnExit([])
  expect(send).toHaveBeenCalledTimes(1)
})
