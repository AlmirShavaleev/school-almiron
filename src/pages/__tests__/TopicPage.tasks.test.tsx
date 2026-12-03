import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import type { TopicTaskRow } from '@/hooks/useTopicTasks'

/**
 * §175. Задачи к уроку на странице темы: одна задача на экране, лента шагов,
 * текущая — в адресе. Здесь проверяется связка страница + лента: `?task=` в
 * адресе страницы восстанавливает задачу, а счёт под переключателем и в
 * ленте — один и тот же (хук один, поднят на страницу — §162). С 15.10
 * задачи — часть раздела «Урок»; у темы без урока раздел «Урок» из них одних.
 */

const TOPIC = 'f0000000-0000-0000-0000-000000000001'
const GROUP = 'g0000000-0000-0000-0000-000000000001'
const PHYSICS_11A = '2e40ec74-4b69-49d4-b7e0-37e388435a20'
const DYNAMICS_FIRST_PART = '39a92adc-d2ff-4909-8096-741d9c6f489f'
let topicId: string
let courseId: string
let topicTitle: string
let hasHomework: boolean

function chain(result: unknown, count = 0) {
  const c: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'order', 'in', 'limit']) c[m] = () => c
  c.single = () => Promise.resolve({ data: result, error: null })
  c.maybeSingle = () => Promise.resolve({ data: result, error: null })
  c.then = (f: (v: unknown) => unknown) => Promise.resolve({ data: result, error: null, count }).then(f)
  return c
}

vi.mock('@/lib/supabase', () => ({
  supabase: {
    from: (table: string) => {
      if (table === 'students') return chain({ id: 'student-1' })
      if (table === 'topics') return chain({
        id: topicId, title: topicTitle, order_index: 0, available_from: null,
        modules: { id: 'mod-1', title: 'Механика', courses: { id: courseId, title: 'Физика', subject: 'physics' } },
      })
      if (table === 'groups') return chain({ id: GROUP, name: '11А' })
      if (table === 'topic_homework' && hasHomework) return chain([{ id: 'hw-1', autocheck: false }], 1)
      return chain(null, 0)
    },
  },
}))

// Профиль — один объект на весь тест: новый объект на каждый рендер перезапускал
// бы загрузку страницы после каждой смены адреса (`?task=`).
const PROFILE = { id: 'u1', role: 'student' }
vi.mock('@/store/authStore', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ profile: PROFILE }),
}))
vi.mock('@/hooks/useTopicMaterialItems', () => ({
  useTopicMaterialItems: () => ({ materials: [], loading: false, error: null }),
}))
vi.mock('@/hooks/useTopicSolutionState', () => ({
  useTopicSolutionState: () => ({ hasSolution: false, unlocked: false, loading: false }),
}))
vi.mock('@/hooks/useTopicSectionMarks', () => ({
  useTopicSectionMarks: () => ({ marks: new Set(), canMark: false, loading: false, toggle: vi.fn() }),
}))
vi.mock('@/hooks/useMyTopicHomeworkState', () => ({
  useMyTopicHomeworkState: () => ({ state: 'none' }),
  TOPIC_HOMEWORK_STATE_LABEL: { none: 'не выдано' },
}))
// На первом открытии отдельной выдачи ещё нет. Задачи приходят из RPC урока.
vi.mock('@/components/courseProgram/TopicVariantStudent', () => ({
  TopicVariantStudent: () => null,
  useTopicStudentVariants: () => ({ variants: [] }),
}))
vi.mock('@/components/courseProgram/TopicHomeworkStudent', () => ({
  TopicHomeworkStudent: ({ allowSubmission }: { allowSubmission?: boolean }) => (
    <div data-testid="homework-pdf" data-allow-submission={String(allowSubmission)} />
  ),
}))
vi.mock('@/components/courseProgram/TopicTestStudent', () => ({ TopicTestStudent: () => null }))
vi.mock('@/components/courseProgram/TopicMaterialItems', () => ({ TopicMaterialItems: () => null }))
vi.mock('@/components/catalog/CatalogTaskContent', () => ({
  CatalogTaskContent: ({ task }: { task: { statement_html: string } }) => (
    <div data-testid="statement">{task.statement_html}</div>
  ),
}))

function row(n: number, patch: Partial<TopicTaskRow> = {}): TopicTaskRow {
  return {
    student_assignment_id: 'sa-1', item_id: `item-${n}`, item_position: n, task_id: `task-${n}`,
    statement_html: `Условие ${n}`, assets: [], max_points: 1, auto_checkable: true,
    answer_raw: null, is_correct: null, attempts_count: 0, closed_by: null,
    solution_shown_at: null, solution_html: null, answer_html: null, ...patch,
  }
}

const initialRows: TopicTaskRow[] = [
  row(1, { closed_by: 'auto', is_correct: true, attempts_count: 1 }),
  row(2),
  // §176: неверный ответ в базе — карточка обязана показать его и на странице.
  row(3, { attempts_count: 1, is_correct: false, answer_raw: '41' }),
]
let rows = initialRows

vi.mock('@/hooks/useTopicTasks', () => ({
  useTopicTasks: () => ({
    rows, total: rows.length,
    solved: rows.filter(r => topicId === DYNAMICS_FIRST_PART ? r.is_correct === true : r.closed_by !== null).length,
    attemptLimit: topicId === DYNAMICS_FIRST_PART ? 3 : undefined,
    loading: false, error: null, busyItem: null,
    answer: vi.fn(async () => true), reveal: vi.fn(async () => null), closeSelf: vi.fn(async () => {}), reload: vi.fn(),
  }),
}))

import { TopicPage } from '@/pages/TopicPage'

function LocationProbe() {
  const loc = useLocation()
  return <div data-testid="location">{loc.pathname + loc.search}</div>
}

function renderPage(search = '') {
  return render(
    <MemoryRouter initialEntries={[`/my-course/${GROUP}/topic/${topicId}${search}`]}>
      <Routes>
        <Route path="/my-course/:groupId/topic/:topicId" element={<><TopicPage /><LocationProbe /></>} />
      </Routes>
    </MemoryRouter>,
  )
}

async function openTasks() {
  // Рубрик урока у темы нет — раздел из одних задач, подписан «Урок».
  const seg = await screen.findByTestId('topic-seg-tasks')
  expect(seg).toHaveTextContent('Урок')
  fireEvent.click(seg)
  await screen.findByTestId('topic-section-test')
}

describe('Страница темы — задачи к уроку (§175)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    topicId = TOPIC
    courseId = 'c1'
    topicTitle = 'Кинематика'
    hasHomework = false
    rows = initialRows
  })

  it('показывает задачи на первом открытии без отдельной выдачи', async () => {
    renderPage()
    await openTasks()

    expect(screen.getAllByTestId('statement')).toHaveLength(1)
    expect(screen.getByTestId('statement')).toHaveTextContent('Условие 2')
    expect(screen.getByTestId('location')).toHaveTextContent(`/topic/${TOPIC}?task=item-2`)
  })

  it('`?task=` в адресе страницы восстанавливает задачу после обновления', async () => {
    renderPage('?task=item-3')
    await openTasks()

    expect(screen.getByTestId('statement')).toHaveTextContent('Условие 3')
    const strip = screen.getByTestId('topic-tasks-strip')
    expect(within(strip).getByRole('button', { name: /Задача 3/ })).toHaveAttribute('aria-current', 'step')
  })

  it('неверный ответ из базы виден на странице: плашка и введённый ответ (§176)', async () => {
    renderPage('?task=item-3')
    await openTasks()

    expect(screen.getByTestId('topic-task-wrong')).toHaveTextContent('Неверно · попытка 1')
    expect(screen.getByLabelText('Ответ на задачу')).toHaveValue('41')
    expect(screen.getByRole('button', { name: /Проверить ещё раз/ })).toBeInTheDocument()
  })

  it('счёт под переключателем и в ленте — одно число', async () => {
    renderPage()
    await openTasks()

    expect(within(screen.getByTestId('topic-tab-group-tasks')).getByTestId('topic-group-tasks-state')).toHaveTextContent('решено 1 из 3')
    expect(screen.getByText(/Решено 1 из 3/)).toBeInTheDocument()
    const squares = within(screen.getByTestId('topic-tasks-strip')).getAllByRole('button')
    expect(squares.filter(b => b.getAttribute('data-state') === 'solved')).toHaveLength(1)
  })

  it('показывает онлайн-задачи и PDF во вкладке ДЗ физики 11А с отключённой сдачей файлов', async () => {
    topicId = DYNAMICS_FIRST_PART
    courseId = PHYSICS_11A
    topicTitle = 'Динамика. Первая часть'
    hasHomework = true
    renderPage('?tab=homework')

    const online = await screen.findByRole('region', { name: 'Задания с автопроверкой' })
    expect(within(online).getByText('Верно 1 из 3')).toBeVisible()
    expect(within(online).getByLabelText('Ответ на задачу')).toBeVisible()
    expect(screen.getByTestId('homework-pdf')).toHaveAttribute('data-allow-submission', 'false')
    expect(screen.getByTestId('topic-group-online-homework-state')).toHaveTextContent('верно 1 из 3')
    await openTasks()
    expect(screen.getByText('Верно 1 из 3')).toBeVisible()
  })

  it('показывает только онлайн-задания в ДЗ теории кинематики 11А', async () => {
    topicId = '98ef4c2f-3810-4320-ad65-eed9449553d4'
    courseId = PHYSICS_11A
    hasHomework = true
    renderPage('?tab=homework&task=item-2')
    const questions = await screen.findByRole('region', { name: 'Задания с автопроверкой' })
    expect(within(questions).getByTestId('statement')).toHaveTextContent('Условие 2')
    expect(within(questions).getByLabelText('Ответ на задачу')).toBeVisible()
    expect(screen.queryByTestId('homework-pdf')).toBeNull()
  })

  it('сохраняет последний шанс после двух ошибок и открывает решение после третьей', async () => {
    topicId = DYNAMICS_FIRST_PART
    hasHomework = true
    rows = [
      row(1, { attempts_count: 2, is_correct: false, answer_raw: '7' }),
      row(2, { attempts_count: 3, is_correct: false, answer_raw: '7' }),
    ]
    renderPage('?tab=homework&task=item-1')
    const online = await screen.findByRole('region', { name: 'Задания с автопроверкой' })
    expect(within(online).getByText('Осталось попыток: 1 из 3')).toBeVisible()
    expect(within(online).queryByRole('button', { name: 'Посмотреть решение' })).toBeNull()
    fireEvent.click(within(online).getByRole('button', { name: /^Задача 2,/ }))
    expect(within(online).getByRole('button', { name: 'Посмотреть решение' })).toBeEnabled()
    expect(within(online).queryByLabelText('Ответ на задачу')).toBeNull()
    expect(within(online).getByText('Не решена · 0 баллов')).toBeVisible()
    expect(within(online).getByText('Верно 0 из 2')).toBeVisible()
  })

  it.each([
    ['другой курс', 'c1', 'Динамика. Первая часть'],
    ['вторая часть', PHYSICS_11A, 'Динамика. Вторая часть'],
  ])('сохраняет обычную вкладку ДЗ — %s', async (_name, course, title) => {
    courseId = course
    topicTitle = title
    hasHomework = true
    renderPage('?tab=homework')

    expect(await screen.findByTestId('homework-pdf')).toHaveAttribute('data-allow-submission', 'true')
    expect(screen.queryByRole('region', { name: 'Задания с автопроверкой' })).toBeNull()
  })
})
