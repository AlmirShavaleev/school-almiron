import { createClient } from '@supabase/supabase-js'
import type { Database } from '@/types/database'
import { timedFetch } from '@/lib/perf/rum'
import { skipMissingRpc } from '@/lib/perf/missingRpc'
import { coalesceReads } from '@/lib/perf/readCoalesce'
import { batchRpc } from '@/lib/perf/rpcBatch'
import { CLOUD_SUPABASE_URL } from '@/lib/cloudProject'

// ВРЕМЕННО (авария self-hosted, ноябрь 2026): сайт смотрит в старый облачный
// проект School, а не в переменные Vercel. Ключ anon публичный — он и так
// уходит в браузер. Чтобы вернуться на свой сервер, убрать CLOUD_FALLBACK
// и читать снова только import.meta.env. См. src/lib/readOnlyMode.ts.
const CLOUD_FALLBACK = {
  url: CLOUD_SUPABASE_URL,
  anonKey:
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imt0aGZvenlmcnVvcndqaHZ2c2J3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODA5MjYzNjQsImV4cCI6MjA5NjUwMjM2NH0.P6SiNXfezXnKqyYWhHL-hUSMQDEtSTOP7A3Ev6tfeLY',
}

// Test code must never inherit the deployed project's URL or credentials.
const unitTest = import.meta.env.MODE === 'test'
const browserTest = import.meta.env.MODE === 'e2e'
const supabaseUrl = unitTest ? 'https://127.0.0.1:54321'
  : browserTest ? import.meta.env.VITE_SUPABASE_URL : CLOUD_FALLBACK.url
const supabaseAnonKey = unitTest ? 'local-test-key'
  : browserTest ? import.meta.env.VITE_SUPABASE_ANON_KEY : CLOUD_FALLBACK.anonKey

if (!supabaseUrl || !supabaseAnonKey) {
  console.warn('Supabase credentials not set. Using demo mode.')
}

export const supabase = createClient<Database>(
  supabaseUrl || 'https://placeholder.supabase.co',
  supabaseAnonKey || 'placeholder-key',
  // §291: длительность каждого запроса — в RUM (только путь, метод, статус, мс).
  // 15.11: RPC, которой нет в базе (PGRST202), 10 минут не зовём повторно;
  // одинаковые чтения — один запрос (readCoalesce.ts); одновременные чтения RPC —
  // одним rpc_batch (rpcBatch.ts).
  { global: { fetch: timedFetch(skipMissingRpc(coalesceReads(batchRpc((input, init) => fetch(input, init))))) } },
)

export const SUPABASE_URL = supabaseUrl || 'https://placeholder.supabase.co'
export const SUPABASE_ANON_KEY = supabaseAnonKey || 'placeholder-key'
