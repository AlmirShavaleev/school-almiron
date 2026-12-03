import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@/components/catalog/TaskContentRenderer', () => ({
  TaskContentRenderer: ({ html }: { html: string }) => <div dangerouslySetInnerHTML={{ __html: html }} />,
}))
vi.mock('@/utils/resolveTaskHtml', () => ({ resolveTaskHtml: (html: string) => html ?? '' }))

import { TaskDisplayCard } from '@/components/catalog/TaskDisplayCard'
import type { CatalogTask } from '@/hooks/useCatalog'

const task = {
  id: 't1', section_id: 's1', subject: 'Физика', exam_type: 'ЕГЭ', external_id: 124600, position: 1, is_published: true,
  statement_html: '<p>Условие</p>', has_answer: true, has_solution: false, answer_html: '<p>2</p>', solution_html: null,
  solution_plan_html: null, grade_criteria_html: null, difficulty: 'лёгкая', exam_part: 1, max_points: 1, partial_type: null,
  source_url: null, created_at: null, updated_at: null, is_completed: false,
} as unknown as CatalogTask

describe('TaskDisplayCard — статус решения', () => {
  it.each([false, true])('ручной отметки нет при completed=%s', completed => {
    render(<TaskDisplayCard task={task} number={1} completed={completed} />)
    expect(screen.queryByRole('button', { name: /отметить выполненной|отменить отметку/i })).toBeNull()
  })

  it('бейдж сложности находится в обычном потоке', () => {
    render(<TaskDisplayCard task={task} number={1} />)
    const badge = screen.getByTestId('task-difficulty-badge')
    expect(badge.textContent).toBe('лёгкая')
    expect(badge.className.split(/\s+/)).not.toContain('absolute')
  })
})
