import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { ReviewTaskTable } from '@/components/courseProgram/ReviewTaskTable'
import { referenceNotice, worksheetNotice, type AiJobRow } from '@/lib/aiHomeworkCheck'

/**
 * §135. Проверка без авторского эталона — другой уровень доверия: модель
 * сверяла работу со СВОИМ решением. Преподаватель обязан это видеть, иначе
 * он верит разбору так же, как разбору с эталоном.
 */

const job = (over: Partial<AiJobRow> = {}): AiJobRow => ({
  id: 'j1',
  attempt_id: 'a1',
  status: 'done',
  provider: 'openrouter',
  model: 'qwen/qwen3-vl-235b-a22b-instruct',
  readable: true,
  suggested_score: 80,
  confidence: 'medium',
  summary: 'Разбор',
  last_error: null,
  reference_state: 'used',
  reference_chars: 4200,
  worksheet_state: 'used',
  worksheet_chars: null,
  accepted_at: null,
  created_at: '2026-08-18T10:00:00Z',
  completed_at: '2026-08-18T10:01:00Z',
  ...over,
})

const panel = (over: Partial<AiJobRow> = {}, onUseText?: (text: string) => void) => render(
  <ReviewTaskTable
    job={job(over)}
    findings={[]}
    running={false}
    error={null}
    onRun={async () => {}}
    onUseText={onUseText}
  />,
)

describe('referenceNotice', () => {
  it('с эталоном — молчит', () => {
    expect(referenceNotice(job({ reference_state: 'used' }))).toBeNull()
  })

  it('у темы нет решения — говорит прямо', () => {
    expect(referenceNotice(job({ reference_state: 'missing' }))).toMatch(/без эталона/i)
  })

  it('разбор PDF не удался — тоже говорит', () => {
    expect(referenceNotice(job({ reference_state: 'failed' }))).toMatch(/не удалось прочитать/i)
  })

  it('пока проверка идёт — не говорит ничего', () => {
    expect(referenceNotice(job({ status: 'processing', reference_state: null }))).toBeNull()
  })

  it('у старых проверок (до §135) плашки нет', () => {
    // Там эталона не было гарантированно, но врать задним числом не будем:
    // столбец пустой, значит и сказать нечего.
    expect(referenceNotice(job({ reference_state: null }))).toBeNull()
  })
})

describe('ReviewTaskTable — плашка «без эталона»', () => {
  it('при разборе без эталона плашка видна', () => {
    panel({ reference_state: 'missing' })
    expect(screen.getByTestId('ai-check-no-reference')).toHaveTextContent('без эталона')
  })

  it('при разборе с эталоном плашки нет', () => {
    panel({ reference_state: 'used' })
    expect(screen.queryByTestId('ai-check-no-reference')).not.toBeInTheDocument()
  })

  it('плашка не заменяет собой балл', () => {
    panel({ reference_state: 'failed' })
    expect(screen.getByTestId('ai-check-no-reference')).toBeInTheDocument()
    expect(screen.getByTestId('ai-check-score')).toHaveTextContent('80')
  })

  it('§207. Резюме ИИ с экрана убрано — от него остались балл и «Проверить заново»', () => {
    panel({ reference_state: 'used' })
    expect(screen.queryByTestId('ai-check-summary')).not.toBeInTheDocument()
    expect(screen.queryByTestId('ai-check-summary-toggle')).not.toBeInTheDocument()
    expect(screen.getByTestId('ai-check-score')).toBeInTheDocument()
    expect(screen.getByTestId('ai-check-run')).toBeInTheDocument()
  })
})

describe('ReviewTaskTable — служебная отметка', () => {
  it('показывает цитату и страницу, а ученику передаёт только разбор задачи', () => {
    const onUseText = vi.fn()
    panel({ integrity_assessment: {
      level: 'visible_ai_signals',
      evidence: [{ kind: 'chat_interface', fileName: 'решение.pdf', page: 2, quote: 'ChatGPT' }],
    } }, onUseText)
    expect(screen.getByTestId('ai-integrity-assessment')).toHaveTextContent('решение.pdf · стр. 2 · ChatGPT')
    expect(screen.getByTestId('ai-check-score')).toHaveTextContent('80')
    fireEvent.click(screen.getByTestId('ai-check-use-text'))
    expect(onUseText).toHaveBeenCalledWith('Разбор')
  })

  it('не показывает отметку в старых проверках', () => {
    panel()
    expect(screen.queryByTestId('ai-integrity-assessment')).not.toBeInTheDocument()
  })
})

/** §149.1. Условие ДЗ — след в панели по тому же образцу, что и эталон. */
describe('worksheetNotice', () => {
  it('при дошедшем листе молчит', () => {
    expect(worksheetNotice(job({ worksheet_state: 'used' }))).toBeNull()
  })

  it('без листа у темы — говорит об этом', () => {
    expect(worksheetNotice(job({ worksheet_state: 'missing' }))).toMatch(/без условия/i)
  })

  it('при провале разбора — «не удалось прочитать»', () => {
    expect(worksheetNotice(job({ worksheet_state: 'failed' }))).toMatch(/не удалось прочитать/i)
  })

  it('у старых проверок (null) подписи нет', () => {
    expect(worksheetNotice(job({ worksheet_state: null }))).toBeNull()
  })
})
