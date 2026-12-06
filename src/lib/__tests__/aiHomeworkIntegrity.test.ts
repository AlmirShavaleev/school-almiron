import { describe, expect, it } from 'vitest'
import { assessIntegrity } from '../../../supabase/functions/check-homework-ai/integrity'

const pages = [{ fileName: 'решение.pdf', page: 2 }, { fileName: 'фото.jpg', page: 1 }]

describe('служебная отметка о самостоятельности ДЗ', () => {
  it('оставляет конкретные признаки с исходной страницей и убирает повторы', () => {
    const phrase = { kind: 'assistant_phrase', page: 1, quote: 'Как языковая модель, могу подсказать.' }
    expect(assessIntegrity([
      phrase,
      phrase,
      { kind: 'chat_interface', page: 3, quote: 'ChatGPT' },
      { kind: 'assistant_phrase', page: 2, quote: 'Ответ 42.' },
    ], true, pages, false)).toEqual({
      level: 'visible_ai_signals',
      evidence: [{ kind: 'assistant_phrase', fileName: 'решение.pdf', page: 2, quote: phrase.quote }],
    })
  })

  it('отличает несовпадение задания от видимого следа ИИ', () => {
    expect(assessIntegrity([{ kind: 'different_problem', page: 2, quote: 'Заряд электрона' }], true, pages, false))
      .toMatchObject({ level: 'review' })
  })

  it('учитывает неполную и нечитаемую сдачу', () => {
    expect(assessIntegrity([], true, pages, false)).toEqual({ level: 'no_signals', evidence: [] })
    expect(assessIntegrity([], true, pages, true)).toEqual({ level: 'insufficient', evidence: [] })
    expect(assessIntegrity([], false, pages, false)).toEqual({ level: 'insufficient', evidence: [] })
    expect(assessIntegrity(undefined, true, pages, false)).toEqual({ level: 'insufficient', evidence: [] })
  })
})
