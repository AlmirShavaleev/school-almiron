import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { useCatalogSections, useCatalogTopics, useCatalogTopicTasks } from '@/hooks/useCatalog'

const mocks = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn(), texts: vi.fn() }))
vi.mock('@/lib/supabase', () => ({ supabase: { from: mocks.from, rpc: mocks.rpc } }))
vi.mock('@/store/authStore', () => ({ useAuthStore: () => ({ profile: { id: 'student-1', role: 'student' } }) }))
vi.mock('@/lib/catalogTaskTexts', async original => ({
  ...await original<typeof import('@/lib/catalogTaskTexts')>(),
  fetchCatalogTaskTexts: mocks.texts,
}))

describe('useCatalogTopicTasks', () => {
  it('запрашивает условия и иллюстрации только для нужных порций после фильтрации всей темы', async () => {
    const index = Array.from({ length: 78 }, (_, i) => ({
      id: `task-${i}`,
      external_id: i,
      position: i,
      difficulty: null,
      completed: i % 3 === 0 ? [{ task_id: `task-${i}` }] : [],
    }))
    const bodyRequests: string[][] = []
    const filters: [string, unknown][] = []
    mocks.texts.mockImplementation(async () => new Map())
    mocks.from.mockImplementation(() => ({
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
            if (columns.includes('links:')) {
              expect(columns).toContain('completed:catalog_task_attempts(task_id)')
              return { data: index, error: null }
            }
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

    await waitFor(() => expect(result.current.tasks).toHaveLength(25))
    expect(bodyRequests).toEqual([index.slice(0, 25).map(task => task.id)])
    expect(result.current.totalCount).toBe(78)
    expect(result.current.doneCount).toBe(26)
    expect(filters).toContainEqual(['completed.profile_id', 'student-1'])
    expect(filters).toContainEqual(['completed.verdict', 'correct'])

    rerender({ ...options, visibleCount: 50 })
    await waitFor(() => expect(result.current.tasks).toHaveLength(50))
    expect(bodyRequests).toHaveLength(2)
    expect(bodyRequests[1]).toEqual(index.slice(25, 50).map(task => task.id))

    rerender({ ...options, filter: 'done' })
    await waitFor(() => expect(result.current.tasks).toHaveLength(25))
    expect(result.current.filteredCount).toBe(26)
    expect(bodyRequests[2]).toEqual(index.filter(task => task.completed.length).slice(0, 25).map(task => task.id))
    expect(mocks.texts.mock.calls.map(([ids]) => ids)).toEqual(bodyRequests)

    act(() => result.current.syncCompletion('task-1'))
    await waitFor(() => expect(result.current.tasks.some(task => task.id === 'task-1' && task.is_completed)).toBe(true))
    expect(result.current.doneCount).toBe(27)
    expect(result.current.filteredCount).toBe(27)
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
