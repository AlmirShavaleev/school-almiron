import { expect, it } from 'vitest'
import { SUPABASE_URL } from '@/lib/supabase'

it('keeps the test client local and rejects unmocked requests', async () => {
  expect(new URL(SUPABASE_URL).hostname).toBe('127.0.0.1')
  for (const endpoint of ['annotation_sets', 'topic_homework_review_tasks', 'topic_homework_attempts',
    'course_curators', 'rpc/rpc_batch', 'rpc/students_telegram_flags']) {
    await expect(fetch('https://external.invalid/rest/v1/' + endpoint)).rejects.toThrow('Unexpected network')
  }
})
