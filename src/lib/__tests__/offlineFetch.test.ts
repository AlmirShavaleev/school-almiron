import { expect, it, vi } from 'vitest'
import { offlineFetch } from '../../test/offlineFetch'

it('holds six unauthenticated RPCs and two fake UUID reads at the test boundary', async () => {
  const downstream = vi.fn<typeof fetch>(async input =>
    new Response(null, { status: String(input).includes('/rpc/') ? 401 : 400 }))
  const origin = 'https://school-example.supabase.co'
  const rpcPaths = ['my_course_demo', 'student_home_courses', 'my_course_assessments',
    'my_course_access', 'rpc_batch', 'students_telegram_flags'].map(name => `rpc/${name}`)
  const paths = [...rpcPaths, 'topic_homework_review_tasks?attempt_id=eq.att-1',
    'topic_homework_attempts?student_id=eq.student-1']
  const send = (network: typeof fetch) => Promise.allSettled(paths.map(path => network(`${origin}/rest/v1/${path}`)))
  const before = await send(downstream)
  expect(before.map(result => result.status === 'fulfilled' && result.value.status)).toEqual([401, 401, 401, 401, 401, 401, 400, 400])
  expect(downstream).toHaveBeenCalledTimes(8)
  downstream.mockClear()
  expect((await send(offlineFetch(downstream))).every(result => result.status === 'rejected')).toBe(true)
  expect(downstream).not.toHaveBeenCalled()
})
