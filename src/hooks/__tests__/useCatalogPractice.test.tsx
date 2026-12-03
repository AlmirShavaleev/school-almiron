import { describe, expect, it, vi, beforeEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'

const state = {
  calls: [] as Array<[string, Record<string, unknown> | undefined]>,
  check: null as unknown,
  checkError: null as string | null,
  practiceError: null as string | null,
}
vi.mock('@/lib/supabase', () => ({
  supabase: {
    rpc: (fn: string, args?: Record<string, unknown>) => {
      state.calls.push([fn, args])
      if (fn === 'catalog_practice_state') {
        if (state.practiceError) return Promise.resolve({ data: null, error: { message: state.practiceError } })
        return Promise.resolve({ data: {
          rules: { low: 0.4, high: 0.7, zones: [{ key: 'growth', per_task: 5, milestones: [{ at: 10, bonus: 30 }] }] },
          number: null,
          tasks: [{ task_id: 't1', checkable: true, attempts: 0, solved: false, counted: false, revealed: false }],
        }, error: null })
      }
      if (fn === 'catalog_check_answer') {
        if (state.checkError) return Promise.resolve({ data: null, error: { message: state.checkError } })
        return Promise.resolve({ data: state.check, error: null })
      }
      if (fn === 'catalog_reveal_answer') return Promise.resolve({ data: { answer_html: '<p>7</p>', solved_before: false }, error: null })
      // §262: раскрытие пачкой — отметка + тексты по правилу (после отметки — revealed).
      if (fn === 'catalog_reveal_answers') return Promise.resolve({ data: [{
        task_id: 't1', allowed: true, reason: 'revealed', answer_html: '<p>7</p>', solution_html: '<p>2^4 = 16</p>',
        solution_plan_html: null, grade_criteria_html: null, has_plan: false, has_criteria: false,
      }], error: null })
      return Promise.resolve({ data: null, error: { message: 'нет функции' } })
    },
  },
}))

import { useCatalogPractice } from '@/hooks/useCatalogPractice'

beforeEach(() => {
  state.calls = []
  state.checkError = null
  state.practiceError = null
  state.check = { verdict: 'correct', already_solved: false, counted: true, revealed_before: false, subject: 'math', n: 6, zone: 'growth', points: 5, solved: 4, milestone_bonus: 0, daily_bonus: 0, weekly_bonus: 0, answer_html: '<p>7</p>' }
})

describe('useCatalogPractice (§256)', () => {
  it('без задач или для персонала состояние не запрашивается', async () => {
    renderHook(() => useCatalogPractice([], true))
    renderHook(() => useCatalogPractice(['t1'], false))
    await act(async () => { await Promise.resolve() })
    expect(state.calls).toEqual([])
  })

  it.each(['math', 'physics'])('%s: загружает только состояние задач и проверяет ответ', async subject => {
    state.check = { ...(state.check as object), subject }
    const { result } = renderHook(() => useCatalogPractice(['t1'], true))
    await waitFor(() => expect(result.current.state?.tasks.t1.checkable).toBe(true))
    let out: Awaited<ReturnType<typeof result.current.check>> | null = null
    await act(async () => { out = await result.current.check('t1', '7') })

    expect(result.current.state?.tasks.t1).toMatchObject({ solved: true, counted: true, attempts: 1, lastVerdict: 'correct' })
    expect(out!.result?.verdict).toBe('correct')
    expect(state.calls).toEqual([
      ['catalog_practice_state', { p_section_id: null, p_task_ids: ['t1'] }],
      ['catalog_check_answer', { p_task_id: 't1', p_answer: '7' }],
    ])
  })

  it('раскрытие отмечается в базе и возвращает ответ и решение одним запросом', async () => {
    const { result } = renderHook(() => useCatalogPractice(['t1'], true))
    await waitFor(() => expect(result.current.state).not.toBeNull())
    let texts: Awaited<ReturnType<typeof result.current.reveal>> = null
    await act(async () => { texts = await result.current.reveal('t1') })
    // §262: одним вызовом — отметка и тексты ответа и решения.
    expect(state.calls).toContainEqual(['catalog_reveal_answers', { p_task_ids: ['t1'] }])
    expect(state.calls.some(([f]) => f === 'catalog_reveal_answer')).toBe(false)
    expect(texts!.answer_html).toBe('<p>7</p>')
    expect(texts!.solution_html).toBe('<p>2^4 = 16</p>')
    expect(result.current.state!.tasks.t1.revealed).toBe(true)
  })

  it('ошибка базы — текст для ученика; функции нет — каталог как раньше (state null)', async () => {
    const { result } = renderHook(() => useCatalogPractice(['t1'], true))
    await waitFor(() => expect(result.current.state).not.toBeNull())
    state.checkError = 'RATE_LIMIT: не больше 30 проверок в минуту'
    let out: Awaited<ReturnType<typeof result.current.check>> | null = null
    await act(async () => { out = await result.current.check('t1', '7') })
    expect(out!.error).toBe('Слишком много проверок подряд — подождите минуту')

    state.practiceError = 'Could not find the function public.catalog_practice_state'
    const r2 = renderHook(() => useCatalogPractice(['t1'], true))
    await waitFor(() => expect(r2.result.current.error).toContain('catalog_practice_state'))
    expect(r2.result.current.state).toBeNull()
  })
})
