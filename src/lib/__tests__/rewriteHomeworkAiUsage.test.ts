import { afterEach, beforeAll, expect, it } from 'vitest'
import { ATTEMPT_ID, SERVICE_KEY, loadHandler, resetHarness, state, type Handler } from '@/test/checkHomeworkAiHarness'

const INDEX_PATH = '../../../supabase/functions/rewrite-homework-comment/index.ts'
let handler: Handler
const originalFetch = globalThis.fetch

beforeAll(async () => { handler = await loadHandler(() => import(/* @vite-ignore */ INDEX_PATH)) })
afterEach(() => { globalThis.fetch = originalFetch })

it('сохраняет стоимость переписывания в журнале, а преподавателю возвращает только токены', async () => {
  resetHarness({
    env: { SUPABASE_URL: 'https://harness.invalid', SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, AI_API_KEY: 'mock', SUPABASE_ANON_KEY: 'mock' },
    rpc: { data: true, error: null },
    tables: { topic_homework_review_tasks: [{ no: '1', verdict: 'wrong', expected_answer: '3', position: 1 }] },
    model: { status: 200, body: { id: 'gen-comment', model: 'qwen/test', choices: [{ message: { content: 'Проверьте ответ в задании 1.' } }],
      usage: { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65, cost: 0.0009, cost_details: { internal: 0.0009 } } } },
  })
  const response = await handler(new Request('https://harness.invalid/functions/v1/rewrite-homework-comment', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer teacher' },
    body: JSON.stringify({ attempt_id: ATTEMPT_ID }),
  }))
  expect(response.status).toBe(200)
  expect((await response.json()).usage).toEqual({ prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 })
  expect(state.fetches).toHaveLength(1)
  const start = state.db.find(row => row.target === 'homework_ai_request_start')
  const end = state.db.find(row => row.target === 'homework_ai_request_finish')
  expect(start).toMatchObject({ client: 'service', ops: [['call', { p_request: { operation: 'rewrite', purpose: 'comment', attempt_id: ATTEMPT_ID } }]] })
  expect(end).toMatchObject({ client: 'service', ops: [['call', { p_response: { cost_usd: 0.0009, generation_id: 'gen-comment' } }]] })
})
