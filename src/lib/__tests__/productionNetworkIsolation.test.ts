import { expect, it, vi } from 'vitest'
import { SUPABASE_URL, supabase } from '@/lib/supabase'
import { takeBatch } from '@/lib/perf/rum'

it('keeps the test client local and rejects unmocked requests', async () => {
  expect(new URL(SUPABASE_URL).hostname).toBe('127.0.0.1')
  for (const endpoint of ['annotation_sets', 'topic_homework_review_tasks', 'topic_homework_attempts',
    'course_curators', 'rpc/rpc_batch', 'rpc/students_telegram_flags']) {
    await expect(fetch('https://external.invalid/rest/v1/' + endpoint)).rejects.toThrow('Unexpected network')
  }
})

it('records one network measurement when two Supabase readers share a response', async () => {
  const network = vi.fn(async () => new Response('[]', { headers: { 'Content-Type': 'application/json' } }))
  vi.stubGlobal('fetch', network)
  try {
    const [first, second] = await Promise.all([
      supabase.from('course_curators').select('course_id'),
      supabase.from('course_curators').select('course_id'),
    ])
    expect(first.data).toEqual([])
    expect(second.data).toEqual([])
    expect(network).toHaveBeenCalledTimes(1)
    expect(takeBatch().filter(event => event.l === 'GET /rest/v1/course_curators')).toHaveLength(1)
  } finally {
    vi.unstubAllGlobals()
  }
})
