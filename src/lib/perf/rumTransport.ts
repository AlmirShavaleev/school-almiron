/**
 * §291. Куда RUM отправляет пачки: RPC `perf_ingest` (обычно) и keepalive-запрос
 * при уходе со страницы (sendBeacon не умеет заголовок авторизации).
 * Токен — из сессии supabase-js; без входа не шлём.
 */
import { supabase, SUPABASE_ANON_KEY, SUPABASE_URL } from '@/lib/supabase'
import type { PerfEvent, RumTransport } from './rum'

let token: string | null = null
let expiresAt = 0

// При уходе со страницы fetch обходит обновление сессии в supabase-js.
function activeToken() {
  return Date.now() < expiresAt ? token : null
}

// В тестах supabase бывает подменён без auth — RUM молчит, приложение цело.
try {
  // Включая INITIAL_SESSION при восстановлении вкладки.
  supabase.auth.onAuthStateChange((_e, session) => {
    token = session?.access_token ?? null
    expiresAt = (session?.expires_at ?? 0) * 1000
  })
} catch {
  token = null
}

export const rumTransport: RumTransport = {
  signedIn: () => !!activeToken(),
  send: (events: PerfEvent[]) => Promise.resolve(supabase.rpc('perf_ingest' as never, { p_events: events } as never)),
  sendOnExit: (events: PerfEvent[]) => {
    const bearer = activeToken()
    if (!bearer) return
    void fetch(`${SUPABASE_URL}/rest/v1/rpc/perf_ingest`, {
      method: 'POST',
      keepalive: true,
      headers: {
        'Content-Type': 'application/json',
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify({ p_events: events }),
    }).catch(() => {})
  },
}
