import { beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import type { ReactNode } from 'react'
import { CoursePreview, CoursePreviewButton } from '../CoursePreview'
import { CoursePreviewContext, type PreviewLesson } from '@/lib/coursePreview'
import { StudentViewScope, useStaffModeStore } from '@/store/staffModeStore'
import { useTopicAutocheck } from '@/hooks/useTopicAutocheck'
import { useTopicTestStudent } from '@/hooks/useTopicTest'
import { useTopicTasks } from '@/hooks/useTopicTasks'
import { THEORY_MD_MARKER } from '@/lib/theoryMarkdown'

const profile = { id: 'u1', role: 'teacher' }
const course = { id: 'c1', title: 'Математика', subject: 'math', exam_type: 'ege' }
const topic = { id: 't1', module_id: 'm1', title: 'Векторы', order_index: 1, is_open: false, available_from: '2099-01-01', kind: 'lesson' }
const mod = { id: 'm1', order_index: 1, title: 'Геометрия', topics: [topic] }
const homework = { id: 'hw', topic_id: topic.id, title: 'До публикации', is_published: false, grade_scale: 'five' }
const text = `${THEORY_MD_MARKER}
## Т1. Сумма

$a+b$

![Вектор](fig:theory/vector.svg)

| A | B |
| --- | --- |
| 1 | 2 |

::: check
Сколько будет 1+2? || Подсказка открыта
:::`
const materials = [
  { kind: 'text', content: text },
  { kind: 'link', url: 'https://example.org/simulation' },
  { kind: 'file', storage_path: 't1/doc.pdf', file_name: 'doc.pdf' },
  { kind: 'video', url: 'https://www.youtube.com/watch?v=abcdefghijk' },
  { kind: 'text', content: 'Скрытый материал', is_visible: false },
].map((r, i) => ({ id: 'item' + i, position: i, topic_id: topic.id, is_visible: true, section: 'theory', ...r }))
let permit = true
const writes = vi.fn()
const reads = vi.fn()
const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
  switch (name) {
    case 'can_preview_course': return { data: permit && args.p_course_id === 'c1' && (!args.p_topic_id || args.p_topic_id === 't1') }
    case 'topic_tasks_for_staff': return { data: [{ item_id: 'i', task_id: 'catalog', statement_html: 'Задача', auto_checkable: true }] }
    case 'catalog_task_texts': return { data: [{ task_id: 'catalog', allowed: true, reason: 'staff', solution_plan_html: 'Сложите векторы', answer_html: 'Секретный ответ' }] }
    case 'preview_task_verdict': return { data: args.p_answer_raw === '42' }
    case 'topic_autocheck_state': return { data: { topic_id: 't1', is_staff: true, tasks: [{ id: 'task', answer_value: 42, solution_md: 'Решение' }] } }
    case 'course_preview_autocheck': return { data: args.p_answer === '42' }
    case 'topic_test_assignment_items': return { data: [{ id: 'item', max_points: 2 }] }
    case 'course_preview_test': return { data: [{ item_id: 'item', points: 2 }] }
    case 'subscriptions_enabled': return { data: false }
    default: return { data: null }
  }
})

vi.mock('@/store/authStore', () => ({
  useAuthStore: (select: (s: unknown) => unknown) => select({ profile }),
}))
vi.mock('@/lib/katexLoader', () => ({ getLoadedKatex: () => null, upgradeMathIn: async () => {} }))
vi.mock('@/lib/supabase', () => ({
  supabase: {
    rpc: (name: string, args: Record<string, unknown>) => rpc(name, args),
    from(table: string) {
      reads(table)
      const tables: Record<string, unknown[]> = {
        courses: [course], modules: [mod], topics: [{ ...topic, modules: { ...mod, courses: course } }],
        topic_material_items: materials, topic_homework: [homework],
        topic_test_assignments: [{ id: 'test', topic_id: 't1', topic_tests: { id: 'bank', title: 'Тест' } }],
      }
      let rows = tables[table] ?? []
      const result = () => ({ data: rows, count: rows.length, error: null })
      const chain = new Proxy({}, { get(_, prop) {
        if (prop === 'then') return (fn: (r: unknown) => void) => Promise.resolve(result()).then(fn)
        if (prop === 'maybeSingle' || prop === 'single') return async () => ({ ...result(), data: rows[0] ?? null })
        return (key: string, val: unknown) => {
          if (['insert','update','upsert','delete'].includes(String(prop))) writes(table, prop)
          if (prop === 'eq' && ((key === 'track' && val === 'training') || key === 'is_published')) rows = []
          return chain
        }
      } })
      return chain
    },
  },
}))

beforeEach(() => {
  vi.clearAllMocks()
  profile.role = 'teacher'
  permit = true
  useStaffModeStore.setState({ mode: 'admin', profileId: 'u1' })
})

function Location() {
  return <output data-testid="location">{useLocation().search}</output>
}

it.each(['teacher', 'admin'])('opens a closed lesson directly from a template for %s without writing', async role => {
  profile.role = role
  const exit = vi.fn()
  render(<MemoryRouter initialEntries={['/course-program?courseId=c1&tab=program']}>
    <Location /><CoursePreview courseId="c1" onExit={exit} />
  </MemoryRouter>)
  fireEvent.click(await screen.findByTestId('module-card', {}, { timeout: 30000 }))
  fireEvent.click(await screen.findByText('Векторы'))
  expect(await screen.findByRole('heading', { name: 'Векторы' }, { timeout: 20000 })).toBeInTheDocument()
  expect(rpc).toHaveBeenCalledWith('can_preview_course', { p_course_id: 'c1', p_topic_id: 't1' })
  expect(await screen.findByRole('img', { name: 'Вектор' })).toBeInTheDocument()
  expect(screen.getByRole('table')).toBeInTheDocument()
  expect(document.querySelector('.theory-md')?.textContent).toContain('a+b')
  expect(screen.getByText('https://example.org/simulation')).toHaveAttribute('href', 'https://example.org/simulation')
  expect(screen.getAllByText(/doc.pdf/).length).toBeGreaterThan(0)
  fireEvent.click(screen.getAllByTestId('video-facade')[0])
  expect(document.querySelector('iframe')).toBeTruthy()
  expect(screen.queryByText('Скрытый материал')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Показать ответ' }))
  expect(screen.getByText('Подсказка открыта')).toBeInTheDocument()
  fireEvent.click(screen.getByTestId('topic-seg-tasks'))
  fireEvent.click(await screen.findByRole('button', { name: 'План решения' }))
  expect(screen.getByText('Сложите векторы')).toBeInTheDocument()
  expect(screen.queryByText('Секретный ответ')).toBeNull()
  expect(screen.getByTestId('location').textContent).toBe('?courseId=c1&tab=program')
  fireEvent.click(screen.getByTestId('topic-seg-homework'))
  expect(await screen.findByTestId('hw-start-attempt', {}, { timeout: 5000 })).toBeDisabled()
  fireEvent.click(screen.getByText('Пройти урок заново'))
  await screen.findByTestId('topic-seg-theory')
  expect(screen.queryByText('Подсказка открыта')).toBeNull()
  fireEvent.click(screen.getByText('Назад к разделу'))
  await screen.findByText('Векторы')
  fireEvent.click(screen.getByText('Выйти из предпросмотра'))
  expect(exit).toHaveBeenCalledOnce()
  expect(writes).not.toHaveBeenCalled()
  expect(reads.mock.calls.flat()).not.toContain('groups')
  expect(reads.mock.calls.flat().filter(t => /students|attempt|progress|marks|reviews/.test(t))).toEqual([])
  expect(rpc.mock.calls.map(([name]) => name).filter(n => /submit|attempt|record|watch|notify|_ai|mark/.test(n))).toEqual([])
  expect(useStaffModeStore.getState().mode).toBe('admin')
}, 60000)

it('denies a missing permission or migration before loading the program', async () => {
  permit = false
  render(<><CoursePreviewButton courseId="c1" onOpen={vi.fn()} /><CoursePreview courseId="c1" onExit={vi.fn()} /></>)
  expect(await screen.findByRole('alert')).toHaveTextContent('доступ')
  expect(screen.queryByText('Предпросмотр курса')).toBeNull()
  expect(reads).not.toHaveBeenCalled()
})

it('keeps catalog tasks, automatic homework and bank tests in one disposable lesson session', async () => {
  const lesson: PreviewLesson = {}
  const wrapper = ({ children }: { children: ReactNode }) => (
    <CoursePreviewContext.Provider value={{ courseId: 'c1', moduleId: 'm1', selectModule: vi.fn(), openLesson: vi.fn(), lesson }}>
      <StudentViewScope>{children}</StudentViewScope>
    </CoursePreviewContext.Provider>
  )
  const useTasks = () => ({ task: useTopicTasks('t1'), auto: useTopicAutocheck('t1'), test: useTopicTestStudent('t1') })
  const view = renderHook(useTasks, { wrapper })
  const { result } = view
  await waitFor(() => expect(result.current.task.total).toBe(1))
  expect(result.current.auto.state?.tasks[0].answerValue).toBeNull()
  await act(async () => {
    await result.current.task.answer('i', '42')
    await result.current.auto.check('task', '41')
    await result.current.test.start()
  })
  expect(result.current.auto.state?.tasks[0].attemptsLeft).toBe(2)
  await act(async () => {
    await result.current.auto.check('task', '42')
    await result.current.test.saveAnswer('item', '42')
    await result.current.test.submit()
  })
  expect(result.current.auto.state?.tasks[0].solutionMd).toBe('Решение')
  expect(result.current.test.attempt?.total_points).toBe(2)
  view.unmount()
  const again = renderHook(useTasks, { wrapper })
  await waitFor(() => expect(again.result.current.task.solved).toBe(1))
  expect(again.result.current.auto.state?.grade).toBe(100)
  expect(again.result.current.test.attempt?.status).toBe('completed')
  expect(writes).not.toHaveBeenCalled()
  expect(new Set(rpc.mock.calls.map(([name]) => name))).toEqual(new Set([
    'topic_tasks_for_staff','preview_task_verdict','topic_autocheck_state',
    'course_preview_autocheck','topic_test_assignment_items','course_preview_test',
  ]))
})
