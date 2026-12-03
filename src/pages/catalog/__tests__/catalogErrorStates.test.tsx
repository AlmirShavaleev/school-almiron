import { describe, expect, it, beforeEach, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

const mocks = vi.hoisted(() => ({
  useCatalogSections: vi.fn(),
  useCatalogSectionHeader: vi.fn(),
  useCatalogTopics: vi.fn(),
  useCatalogPhysicsTopicSections: vi.fn(),
  useCatalogSearch: vi.fn(),
  useCatalogTopicTasks: vi.fn(),
  useCatalogDirections: vi.fn(),
}))

vi.mock('@/hooks/useCatalog', async original => ({
  ...await original<typeof import('@/hooks/useCatalog')>(),
  useCatalogTaskIdSearch: () => ({ data: undefined }),
  useCatalogSections: (...args: unknown[]) => mocks.useCatalogSections(...args),
  useCatalogSectionHeader: (...args: unknown[]) => mocks.useCatalogSectionHeader(...args),
  useCatalogTopics: (...args: unknown[]) => mocks.useCatalogTopics(...args),
  useCatalogPhysicsTopicSections: (...args: unknown[]) => mocks.useCatalogPhysicsTopicSections(...args),
  useCatalogSearch: (...args: unknown[]) => mocks.useCatalogSearch(...args),
  useCatalogTopicTasks: (...args: unknown[]) => mocks.useCatalogTopicTasks(...args),
  ALL_SUBJECTS: ['Математика', 'Физика'],
  SUBJECT_SLUGS: { 'Математика': 'math', 'Физика': 'physics' },
  SUBJECT_FROM_SLUG: { math: 'Математика', physics: 'Физика' },
  EXAM_FROM_SLUG: { ege: 'ЕГЭ', oge: 'ОГЭ' },
  EXAM_SLUGS: { 'ЕГЭ': 'ege', 'ОГЭ': 'oge' },
  // taskCount теперь часть константы — счётчики направлений больше не грузятся.
  DIRECTIONS: [
    { key: 'math-ege', subject: 'Математика', examType: 'ЕГЭ', subjectSlug: 'math', examSlug: 'ege', label: 'Математика ЕГЭ', desc: 'desc', taskCount: 9515 },
  ],
}))

vi.mock('@/hooks/useCatalogDirections', () => ({
  useCatalogDirections: (...args: unknown[]) => mocks.useCatalogDirections(...args),
}))

vi.mock('@/store/authStore', () => ({
  useAuthStore: (selector?: (s: { profile: { id: string; role: string } }) => unknown) => {
    const state = { profile: { id: 'student-1', role: 'student' } }
    return selector ? selector(state) : state
  },
}))

import { CatalogPage } from '@/pages/catalog/CatalogPage'
import { CatalogSectionPage } from '@/pages/catalog/CatalogSectionPage'
import { CatalogTopicPage } from '@/pages/catalog/CatalogTopicPage'

describe('Catalog error states', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.useCatalogSections.mockReturnValue({ sections: [], loading: false, error: null })
    mocks.useCatalogSectionHeader.mockReturnValue({
      section: { id: 'sec-1', title: 'Раздел 1', subject: 'Математика', exam_number: 1 },
      locked: false,
      error: null,
    })
    mocks.useCatalogTopics.mockReturnValue({ topics: [], loading: false, error: null })
    mocks.useCatalogPhysicsTopicSections.mockReturnValue({ sections: [], loading: false, error: null })
    mocks.useCatalogSearch.mockReturnValue({ results: [], loading: false, error: null })
    mocks.useCatalogTopicTasks.mockReturnValue({
      tasks: [],
      loading: false,
      error: null,
      filteredCount: 0,
    })
  })

  it('лендинг каталога: ошибка доступа — направления скрыты, «Повторить» есть', () => {
    mocks.useCatalogDirections.mockReturnValue({ directions: undefined, loading: false, error: true, retry: vi.fn() })
    render(
      <MemoryRouter initialEntries={['/catalog']}>
        <Routes>
          <Route path="/catalog" element={<CatalogPage />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.queryByRole('navigation', { name: 'Направления каталога' })).toBeNull()
    expect(screen.getByTestId('catalog-home-error')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument()
    expect(document.querySelector('.animate-pulse')).toBeNull()
  })

  it('shows a retryable error state on section page when topics fail', () => {
    mocks.useCatalogTopics.mockReturnValue({
      topics: [],
      loading: false,
      error: 'topics failed',
    })

    render(
      <MemoryRouter initialEntries={['/catalog/sec-1?subject=math&exam=ege']}>
        <Routes>
          <Route path="/catalog/:sectionId" element={<CatalogSectionPage />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.getByText('Не удалось загрузить каталог')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument()
    expect(screen.getByText('topics failed')).toBeInTheDocument()
    expect(mocks.useCatalogSectionHeader).toHaveBeenCalledWith('sec-1', 'Математика', 'ЕГЭ', expect.any(Number), 'exam')
    expect(mocks.useCatalogSections).not.toHaveBeenCalled()
  })

  it('shows a retryable error state on topic page when tasks fail', () => {
    mocks.useCatalogTopics.mockReturnValue({
      topics: [{ id: 'topic-1', title: 'Тема 1', external_id: 1, parent_id: null, slug: null, position: 1 }],
      loading: false,
      error: null,
    })
    mocks.useCatalogTopicTasks.mockReturnValue({
      tasks: [],
      loading: false,
      error: 'tasks failed',
    })

    render(
      <MemoryRouter initialEntries={['/catalog/sec-1/topic/topic-1?subject=math&exam=ege']}>
        <Routes>
          <Route path="/catalog/:sectionId/topic/:topicId" element={<CatalogTopicPage />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.getByText('Не удалось загрузить каталог')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument()
    expect(screen.getByText('tasks failed')).toBeInTheDocument()
    expect(mocks.useCatalogSectionHeader).toHaveBeenCalledWith('sec-1', 'Математика', 'ЕГЭ', expect.any(Number), 'exam')
    expect(mocks.useCatalogSections).not.toHaveBeenCalled()
  })

  it('passes physics-topics view into hooks and preserves it in breadcrumbs', () => {
    mocks.useCatalogSectionHeader.mockReturnValue({
      section: { id: 'sec-1', title: 'Механика', subject: 'Физика', exam_number: null },
      locked: false, error: null,
    })
    mocks.useCatalogTopics.mockReturnValue({
      topics: [{ id: 'topic-1', title: 'Кинематика', external_id: 1, parent_id: null, slug: null, position: 1 }],
      loading: false,
      error: null,
    })

    render(
      <MemoryRouter initialEntries={['/catalog/sec-1/topic/topic-1?subject=physics&exam=ege&view=physics-topics']}>
        <Routes>
          <Route path="/catalog/:sectionId/topic/:topicId" element={<CatalogTopicPage />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(mocks.useCatalogTopicTasks).toHaveBeenCalledWith('topic-1', expect.objectContaining({ view: 'physics-topics' }))
    expect(mocks.useCatalogSectionHeader).toHaveBeenCalledWith('sec-1', 'Физика', 'ЕГЭ', expect.any(Number), 'physics-topics')
    expect(mocks.useCatalogPhysicsTopicSections).not.toHaveBeenCalled()
    expect(mocks.useCatalogTopics).toHaveBeenCalledWith('sec-1', expect.any(Number), 'physics-topics', 'Физика', 'ЕГЭ')

    const catalogLink = screen.getByRole('link', { name: 'Каталог' })
    const sectionLink = screen.getByRole('link', { name: 'Механика' })
    expect(catalogLink.getAttribute('href')).toContain('view=physics-topics')
    expect(sectionLink.getAttribute('href')).toContain('view=physics-topics')
  })

  it('shows a human error state for section search failures', () => {
    mocks.useCatalogTopics.mockReturnValue({
      topics: [{ id: 'topic-1', title: 'Тема 1', external_id: 1, parent_id: null, slug: null, position: 1, task_count: 1, completed_count: 0 }],
      loading: false,
      error: null,
    })
    mocks.useCatalogSearch.mockReturnValue({
      results: [],
      loading: false,
      error: 'search failed',
    })

    render(
      <MemoryRouter initialEntries={['/catalog/sec-1?subject=math&exam=ege']}>
        <Routes>
          <Route path="/catalog/:sectionId" element={<CatalogSectionPage />} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.change(screen.getByTestId('catalog-search-input'), { target: { value: '12' } })

    expect(screen.getByText('Не удалось загрузить каталог')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument()
    expect(screen.getByText('search failed')).toBeInTheDocument()
  })
})
