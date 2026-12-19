import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { useCatalogSections, useCatalogTopics, useCatalogTopicTasks } from '@/hooks/useCatalog'

const mocks = vi.hoisted(() => ({
  from: vi.fn(), rpc: vi.fn(), texts: vi.fn(),
  profile: { id: 'student-1', role: 'student' },
}))
vi.mock('@/lib/supabase', () => ({ supabase: { from: mocks.from, rpc: mocks.rpc } }))
vi.mock('@/store/authStore', () => ({ useAuthStore: () => ({ profile: mocks.profile }) }))
vi.mock('@/lib/catalogTaskTexts', async original => ({
  ...await original<typeof import('@/lib/catalogTaskTexts')>(),
  fetchCatalogTaskTexts: mocks.texts,
}))

describe('useCatalogTopicTasks', () => {
  it('запрашивает условия и иллюстрации только для нужных порций после фильтрации всей темы', async () => {
    const index = Array.from({ length: 78 }, (_, i) => ({
      id: `task-${i}`,
      external_id: i,
      position: i === 1 ? 0 : i,
      difficulty: null,
      completed: i % 3 === 0 ? [{ task_id: `task-${i}` }] : [],
    }))
    const bodyRequests: string[][] = []
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const filters: [string, unknown][] = []
    mocks.texts.mockImplementation(async () => new Map())
    mocks.from.mockImplementation((table: string) => ({
      select: (columns: string) => {
        let selectedIds: string[] = []
        const query = {
          eq: (key: string, value: unknown) => { filters.push([key, value]); return query },
          order: () => query,
          limit: () => query,
          range: () => query,
          in: (_column: string, ids: string[]) => {
            expect(columns).toContain('assets:catalog_task_assets')
            selectedIds = ids
            bodyRequests.push(ids)
            return query
          },
          abortSignal: async () => {
            if (table === 'catalog_task_topics') {
              expect(columns).toContain('task:catalog_tasks!inner(')
              expect(columns).toContain('completed:catalog_task_attempts(task_id)')
              return { data: [...index].reverse().map(task => ({ task })), error: null }
            }
            await pending
            return { data: selectedIds.map(id => ({ id, statement_html: 'условие' })), error: null }
          },
        }
        return query
      },
    }))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const options: Parameters<typeof useCatalogTopicTasks>[1] = {
      view: 'exam', retryKey: 0, filter: 'all', difficulties: new Set(), visibleCount: 25, pageSize: 25,
    }
    const { result, rerender } = renderHook(props => useCatalogTopicTasks('topic-1', props), {
      wrapper, initialProps: options,
    })

    // Практика доступна для той же порции ещё до получения условий.
    await waitFor(() => expect(result.current.visibleIds).toEqual(index.slice(0, 25).map(task => task.id)))
    expect(result.current.tasks).toHaveLength(0)
    await act(async () => { release() })
    await waitFor(() => expect(result.current.tasks).toHaveLength(25))
    expect(bodyRequests).toEqual([index.slice(0, 25).map(task => task.id)])
    expect(result.current.totalCount).toBe(78)
    expect(result.current.doneCount).toBe(26)
    expect(filters).toContainEqual(['topic_id', 'topic-1'])
    expect(filters).toContainEqual(['task.is_published', true])
    expect(filters).toContainEqual(['task.completed.profile_id', 'student-1'])
    expect(filters).toContainEqual(['task.completed.verdict', 'correct'])

    rerender({ ...options, visibleCount: 50 })
    await waitFor(() => expect(result.current.tasks).toHaveLength(50))
    expect(bodyRequests).toHaveLength(2)
    expect(bodyRequests[1]).toEqual(index.slice(25, 50).map(task => task.id))

    rerender({ ...options, filter: 'done' })
    await waitFor(() => expect(result.current.tasks).toHaveLength(25))
    expect(result.current.filteredCount).toBe(26)
    const done = index.filter(task => task.completed.length).slice(0, 25)
    expect(result.current.tasks.map(task => task.id)).toEqual(done.map(task => task.id))
    expect(result.current.visibleIds).toEqual(done.map(task => task.id))
    expect(bodyRequests[2]).toEqual(done.filter(task => task.position >= 50).map(task => task.id))
    expect(mocks.texts.mock.calls.map(([ids]) => ids)).toEqual(bodyRequests)

    act(() => result.current.syncCompletion('task-1'))
    await waitFor(() => expect(result.current.tasks.some(task => task.id === 'task-1' && task.is_completed)).toBe(true))
    expect(result.current.doneCount).toBe(27)
    expect(result.current.filteredCount).toBe(27)
    expect(bodyRequests).toHaveLength(3)

    // Новая комбинация фильтров не должна возвращать карточки старше 5 минут.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000)
    try {
      rerender({ ...options, filter: 'todo' })
      await waitFor(() => expect(bodyRequests).toHaveLength(4))
      expect(bodyRequests[3]).toHaveLength(25)
      expect(mocks.texts).toHaveBeenLastCalledWith(bodyRequests[3])
    } finally {
      clock.mockRestore()
    }
  })

  it('сортирует физику после всех порций и не переносит кэш между пользователями и ролями', async () => {
    const links = Array.from({ length: 1001 }, (_, i) => ({
      task: {
        id: String(i).padStart(4, '0'), position: 2, external_id: 1001 - i,
        difficulty: i === 1000 ? 'лёгкая' : 'средняя', completed: i === 1000 ? [{}] : [],
      },
    }))
    const requests: string[][] = []
    const ranges: number[] = []
    const filters = new Set<string>()
    mocks.texts.mockReset().mockImplementation(async () => new Map())
    mocks.from.mockImplementation((table: string) => {
      let ids: string[] = []
      let start = 0
      const query = {
        select: () => query,
        eq: (field: string, value: unknown) => {
          filters.add(field)
          if (field === 'task.completed.profile_id') expect(value).toBe(mocks.profile.id)
          if (field === 'source') expect(value).toBe('ai_physics_v1')
          if (field === 'is_primary') expect(value).toBe(true)
          return query
        },
        order: (column: string) => {
          if (table === 'catalog_task_topics') expect(column).toBe('task_id')
          return query
        },
        limit: (n: number, opts: unknown) => {
          expect([n, opts]).toEqual([1, { referencedTable: 'task.completed' }])
          return query
        },
        range: (from: number) => { start = from; ranges.push(from); return query },
        in: (_: string, values: string[]) => { ids = values; requests.push(ids); return query },
        abortSignal: async () => ({
          data: table === 'catalog_task_topics' ? links.slice(start, start + 1000) : ids.map(id => ({ id })),
          error: null,
        }),
      }
      return query
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const options: Parameters<typeof useCatalogTopicTasks>[1] = {
      view: 'physics-topics', retryKey: 0, filter: 'all', difficulties: new Set(), visibleCount: 3, pageSize: 3,
    }
    const { result, rerender } = renderHook(props => useCatalogTopicTasks('topic-1', props), { wrapper, initialProps: options })
    try {
      await waitFor(() => expect(result.current.tasks.map(t => t.id)).toEqual(['1000', '0999', '0998']))
      expect(ranges).toEqual([0, 1000])
      expect(filters.has('source') && filters.has('is_primary')).toBe(true)
      expect(result.current.totalCount).toBe(1001)
      rerender({ ...options, filter: 'done' })
      await waitFor(() => expect(result.current.tasks).toHaveLength(1))
      expect(requests).toHaveLength(1)
      mocks.profile = { id: 'student-2', role: 'student' }
      rerender({ ...options, filter: 'done' })
      await waitFor(() => expect(requests).toHaveLength(2))
      mocks.profile = { id: 'student-2', role: 'teacher' }
      rerender({ ...options, filter: 'done' })
      await waitFor(() => expect(requests).toHaveLength(3))
      rerender({ ...options, filter: 'done', retryKey: 1 })
      await waitFor(() => expect(requests).toHaveLength(4))
      expect(mocks.texts).toHaveBeenCalledTimes(4)
    } finally {
      mocks.profile = { id: 'student-1', role: 'student' }
    }
  })

  it('общие счётчики используют один запрос правильных попыток и игнорируют старые ручные отметки', async () => {
    mocks.from.mockClear()
    const correct = {
      task_id: 'task-1',
      catalog_tasks: {
        section_id: 'section-1',
        subject: 'Математика',
        exam_type: 'ЕГЭ',
        catalog_task_topics: [{ topic_id: 'topic-1', source: null, is_primary: true }],
      },
    }
    const filters: [string, unknown][] = []
    mocks.from.mockImplementation((table: string) => {
      const data = table === 'catalog_task_attempts' ? [correct, correct] : [{ id: 'section-1', title: 'Раздел' }]
      const query = {
        select: () => query,
        eq: (key: string, value: unknown) => { filters.push([key, value]); return query },
        order: () => query,
        range: () => query,
        abortSignal: () => query,
        then: (resolve: (value: { data: unknown[]; error: null }) => void) => resolve({ data, error: null }),
      }
      return query
    })
    mocks.rpc.mockImplementation(async (name: string) => ({
      data: name === 'get_catalog_section_topic_tree'
        ? [{ id: 'topic-1', title: 'Тема', task_count: 5, completed_count: 4 }]
        : [{ section_id: 'section-1', task_count: 5 }],
      error: null,
    }))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const { result } = renderHook(() => ({
      ...useCatalogSections('Математика', 'ЕГЭ'),
      ...useCatalogTopics('section-1'),
    }), { wrapper })

    await waitFor(() => expect(result.current.sections[0]?.completed_count).toBe(1))
    expect(result.current.topics[0]).toMatchObject({ task_count: 5, completed_count: 1 })
    expect(mocks.from.mock.calls.filter(([table]) => table === 'catalog_task_attempts')).toHaveLength(1)
    expect(filters).toContainEqual(['profile_id', 'student-1'])
    expect(filters).toContainEqual(['verdict', 'correct'])
  })
})
