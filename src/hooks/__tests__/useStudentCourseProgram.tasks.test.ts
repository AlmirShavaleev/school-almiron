import { describe, expect, it, vi, beforeEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'

/**
 * §182. Задачи к уроку в списке курса: одна RPC на курс, а не запрос на тему.
 *
 * Проверяется поведение хука: числа раскладываются по темам, RPC зовётся один
 * раз с id курса, а её отсутствие (миграция ещё не применена на проде) не
 * роняет экран — «N из M» просто не появляется.
 */

const GROUP = 'g-1'
const COURSE = 'c-1'

const rpcCalls: { name: string; args: Record<string, unknown> }[] = []
let rpcFails = false
let extraTopics: { id: string; order_index: number }[] = []
const materialReads = vi.fn()
const reviewReads = vi.fn()
const reads = vi.fn()
let withAttempts = false

const TASK_ROWS = [
  { topic_id: 'tp1', tasks_total: 7, closed: 3 },
  { topic_id: 'tp2', tasks_total: 4, closed: 4 },
]

function chain(result: unknown) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const c: any = {}
  for (const m of ['select', 'eq', 'order', 'in', 'limit', 'range']) c[m] = () => c
  const one = Array.isArray(result) ? result[0] ?? null : result
  c.single = () => Promise.resolve({ data: one, error: null })
  c.maybeSingle = () => Promise.resolve({ data: one, error: null })
  c.then = (f: (v: unknown) => unknown) => Promise.resolve({ data: result, error: null }).then(f)
  return c
}

const GROUP_ROW = {
  id: GROUP, name: '11А', course_id: COURSE,
  courses: { id: COURSE, title: 'Физика', subject: 'physics', exam_type: 'ege', is_template: false },
  teachers: null, curators: null,
}

vi.mock('@/lib/supabase', () => ({
  supabase: {
    rpc: (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args })
      if (name === 'my_course_topic_locks') return Promise.resolve({ data: { mode: 'progress', topics: [] }, error: null })
      if (name === 'course_topic_tasks_progress_for_student') {
        return rpcFails
          ? Promise.resolve({ data: null, error: { message: 'function public.course_topic_tasks_progress_for_student(uuid) does not exist' } })
          : Promise.resolve({ data: TASK_ROWS, error: null })
      }
      return Promise.resolve({ data: null, error: null })
    },
    from: (table: string) => {
      reads(table)
      if (table === 'topic_homework_reviews') reviewReads()
      if (withAttempts && table === 'topic_homework') {
        const hw = chain([{ id: 'h1', topic_id: 'tp1' }, { id: 'h2', topic_id: 'tp2' }])
        hw.select = (fields: string) => {
          if (!fields.includes('topic_homework_attempts(')) return hw
          expect(fields).not.toContain('!inner')
          const nested = chain(['accepted', 'submitted'].map((status, i) => ({
            id: 'h' + (i + 1), topic_id: 'tp' + (i + 1),
            topic_homework_attempts: [{ homework_id: 'h' + (i + 1), status, attempt_number: 1 }],
          })))
          nested.eq = (key: string, value: string) => {
            expect([key, value]).toEqual(['topic_homework_attempts.student_id', 'st-1'])
            return nested
          }
          return nested
        }
        return hw
      }
      if (withAttempts && table === 'topic_homework_attempts') {
        const verified = chain([
          { id: 'a1', homework_id: 'h1', status: 'accepted', attempt_number: 1, topic_homework_reviews: [
            { attempt_id: 'a1', created_at: '2026-11-03', score: 8, comment: 'new' },
            { attempt_id: 'a1', created_at: '2026-11-02', score: 4, comment: 'old' },
          ] },
          { id: 'a2', homework_id: 'h2', status: 'submitted', attempt_number: 1, topic_homework_reviews: [] },
        ])
        verified.select = (select: string) => {
          expect(select).toContain('topic_homework_reviews(')
          return verified
        }
        return verified
      }
      if (table === 'topic_material_items') {
        const materials = chain([{ topic_id: 'tp1', kind: 'file', section: 'notes' }])
        materials.in = (column: string, ids: string[]) => {
          expect(column).toBe('topic_id')
          materialReads(ids)
          return materials
        }
        return materials
      }
      if (table === 'students') return chain({ id: 'st-1' })
      if (table === 'group_students') return chain([{ group_id: GROUP, groups: GROUP_ROW }])
      if (table === 'modules') return chain([{
        id: 'm1', title: 'Механика', order_index: 1,
        topics: [
          ...extraTopics,
          { id: 'tp1', title: 'Тема 1', order_index: 1, max_score: 100, available_from: null, is_open: true },
          { id: 'tp2', title: 'Тема 2', order_index: 2, max_score: 100, available_from: null, is_open: true },
          { id: 'tp3', title: 'Тема 3', order_index: 3, max_score: 100, available_from: null, is_open: true },
        ],
      }])
      return chain([])
    },
  },
}))

let PROFILE = { id: 'p-1', role: 'student' }
vi.mock('@/store/authStore', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ profile: PROFILE }),
}))

import { useStudentCourseProgram } from '@/hooks/useStudentCourseProgram'

const topicsOf = (modules: { topics: { id: string; tasks_total: number; tasks_closed: number }[] }[]) =>
  Object.fromEntries(modules[0].topics.map(t => [t.id, [t.tasks_total, t.tasks_closed]]))

beforeEach(() => {
  withAttempts = false
  reviewReads.mockClear()
  reads.mockClear()
  extraTopics = []
  materialReads.mockClear()
  rpcCalls.length = 0
  rpcFails = false
  PROFILE = { id: 'p-1', role: 'student' }
})

describe('материалы и проверки программы курса', () => {
  it('выбирает свежую проверку и сохраняет попытки без проверки без дополнительного запроса', async () => {
    withAttempts = true
    const { result } = renderHook(() => useStudentCourseProgram(GROUP))
    await waitFor(() => expect(result.current.loading).toBe(false))
    const [first, second] = result.current.modules[0].topics
    expect(first).toMatchObject({ hw_score: 8, hw_comment: 'new', hw_status: 'accepted' })
    expect(second).toMatchObject({ hw_score: null, hw_comment: null, hw_status: 'submitted' })
    expect(reviewReads).not.toHaveBeenCalled()
  })
  it('для уведомления загружает статусы и замки без материалов, проверок и тестов', async () => {
    withAttempts = true
    const { result } = renderHook(() => useStudentCourseProgram(GROUP, 'events'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.error).toBeNull()
    expect(result.current.modules[0].topics.map(t => t.hw_status)).toEqual(['accepted', 'submitted', null])
    expect(materialReads).not.toHaveBeenCalled()
    expect(reads.mock.calls.map(([t]) => t)).not.toContain('topic_homework_attempts')
    expect(reads.mock.calls.map(([t]) => t)).not.toContain('topic_section_marks')
    expect(reads.mock.calls.map(([t]) => t)).not.toContain('topic_test_assignments')
    expect(rpcCalls.map(r => r.name)).toEqual(['my_course_topic_locks'])
  })

  it('запрашивает большие курсы стабильными порциями без нового RPC', async () => {
    extraTopics = Array.from({ length: 298 }, (_, i) => ({ id: String(298 - i), order_index: i + 4 }))
    const { result } = renderHook(() => useStudentCourseProgram(GROUP))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.error).toBeFalsy()
    const chunks = materialReads.mock.calls.map(([ids]) => ids as string[])
    expect(chunks.map(c => c.length)).toEqual([300, 1])
    expect(chunks.flat()).toEqual([...extraTopics.map(t => t.id), 'tp1', 'tp2', 'tp3'].sort())
    expect(rpcCalls.some(r => r.name === 'course_material_index')).toBe(false)
  })
})

describe('загрузка курса при обновлении профиля', () => {
  it('не перечитывает группу, если поменялся объект профиля с тем же id и ролью', async () => {
    const { result, rerender } = renderHook(() => useStudentCourseProgram(GROUP))
    await waitFor(() => expect(result.current.loading).toBe(false))
    const before = rpcCalls.filter(c => c.name === 'my_course_topic_locks').length
    expect(before).toBe(1)

    PROFILE = { id: 'p-1', role: 'student' }
    rerender()
    expect(rpcCalls.filter(c => c.name === 'my_course_topic_locks')).toHaveLength(before)
  })
})

describe('useStudentCourseProgram — задачи к уроку (§182)', () => {
  it('одна RPC на курс, числа разложены по темам, тема без задач — нули', async () => {
    const { result } = renderHook(() => useStudentCourseProgram(GROUP))
    await waitFor(() => expect(result.current.loading).toBe(false))

    const progressCalls = rpcCalls.filter(c => c.name === 'course_topic_tasks_progress_for_student')
    expect(progressCalls).toHaveLength(1)
    expect(rpcCalls.filter(c => c.name === 'my_course_topic_locks')).toHaveLength(1)
    expect(result.current.courseLocks?.mode).toBe('progress')
    expect(progressCalls[0].args).toEqual({ p_course_id: COURSE })

    expect(topicsOf(result.current.modules)).toEqual({
      tp1: [7, 3],
      tp2: [4, 4],
      tp3: [0, 0],
    })
  })

  it('RPC нет на проде — экран жив, числа нулевые, ошибка не всплывает', async () => {
    rpcFails = true
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const { result } = renderHook(() => useStudentCourseProgram(GROUP))
    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(result.current.error).toBeNull()
    expect(result.current.modules[0].topics).toHaveLength(3)
    expect(topicsOf(result.current.modules)).toEqual({ tp1: [0, 0], tp2: [0, 0], tp3: [0, 0] })
    expect(warn).toHaveBeenCalled()

    warn.mockRestore()
  })
})
