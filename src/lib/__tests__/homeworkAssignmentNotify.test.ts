import { describe, expect, it } from 'vitest'
import { buildHomeworkAssignmentTelegramMessage } from '../../../supabase/functions/_shared/homework-assignment'
import { isTelegramPreferenceEnabled } from '../../../supabase/functions/_shared/variant-telegram'

const app = 'https://school.example'
const link = '/my-course/group/topic/topic-id?tab=homework'
const year = new Date().getUTCFullYear()

describe('карточка назначения работы в Telegram', () => {
  it.each([
    ['control', 'Контрольная работа "Законы сохранения"', '📝', 'Новая контрольная работа', 'Законы сохранения', 'Открыть контрольную работу'],
    ['check', 'Проверочная работа: «Закон сохранения энергии»', '✍️', 'Новая самостоятельная работа', 'Закон сохранения энергии', 'Открыть самостоятельную работу'],
    ['lesson', 'Контрольная работа как тема урока', '📚', 'Новое домашнее задание', 'Контрольная работа как тема урока', 'Открыть задание'],
    ['project', 'Исследование', '📝', 'Новая учебная работа', 'Исследование', 'Открыть работу'],
  ])('выбирает шаблон по полю БД %s, сохраняет кнопку с нужной вкладкой', (kind, title, icon, heading, topic, button) => {
    expect(buildHomeworkAssignmentTelegramMessage({
      work_kind: kind, topic_title: title, title: 'Домашнее задание', course_title: 'Физика ЕГЭ 10А', link,
    }, app)).toEqual({
      text: `${icon} <b>${heading}</b>\n\nКурс: Физика ЕГЭ 10А\nТема: ${topic}`,
      replyMarkup: { inline_keyboard: [[{ text: button, url: app + link }]] },
    })
  })

  it('использует время закрытия по Москве и экранирует символы', () => {
    const result = buildHomeworkAssignmentTelegramMessage({
      work_kind: 'check', topic_title: 'Самостоятельная работа — «x < y & «энергия»»', course_title: 'Физика <10А>',
      deadline_at: `${year}-12-07T21:15:00Z`, due_date: `${year}-12-09`,
    }, app)
    expect(result.text).toContain('Курс: Физика &lt;10А&gt;')
    expect(result.text).toContain('Тема: x &lt; y &amp; «энергия»')
    expect(result.text).toContain('Сдать до 8 декабря, 00:15')
    expect(result.text).not.toContain('9 декабря')
  })

  it('показывает дату без часов и сохраняет ссылки старых домашних заданий', () => {
    const result = buildHomeworkAssignmentTelegramMessage({
      title: 'Мёртвая петля', due_date: `${year}-12-13`, entity_id: 'old-id',
    }, app)
    expect(result.text).toMatch(/Тема: Мёртвая петля\nСдать до 13 декабря$/)
    expect(result.replyMarkup).toEqual({ inline_keyboard: [[{ text: 'Открыть задание', url: app + '/homeworks/old-id' }]] })
  })

  it('показывает обе московские даты, если работа заканчивается после полуночи', () => {
    const result = buildHomeworkAssignmentTelegramMessage({
      work_kind: 'check', topic_title: 'Энергия',
      opens_at: `${year}-12-07T20:45:00Z`, deadline_at: `${year}-12-07T21:25:00Z`,
    }, app)
    expect(result.text).toContain('Дата: 7 декабря — 8 декабря')
    expect(result.text).toContain('Начало: 23:45 МСК')
    expect(result.text).toContain('Окончание: 00:25 МСК')
    expect(result.text).toContain('Продолжительность: 40 мин')
    expect(result.text).not.toContain('Сдать до')
  })

  it.each(['new_homework', 'work_assigned', 'new_homework_digest'])('соблюдает переключатели для %s', event => {
    expect(isTelegramPreferenceEnabled(event, { telegram: true, homework: false })).toBe(false)
    expect(isTelegramPreferenceEnabled(event, { telegram: false, homework: true })).toBe(false)
    expect(isTelegramPreferenceEnabled(event, { telegram: true, homework: true })).toBe(true)
  })
})
