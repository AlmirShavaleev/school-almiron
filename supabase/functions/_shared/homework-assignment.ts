import { buildLinkButton, escapeHtml, formatDay, formatWhen } from './variant-telegram.ts'

const cards = {
  lesson: { icon: '📚', title: 'Новое домашнее задание', button: 'Открыть задание' },
  control: { icon: '📝', title: 'Новая контрольная работа', button: 'Открыть контрольную работу' },
  check: { icon: '✍️', title: 'Новая самостоятельная работа', button: 'Открыть самостоятельную работу' },
} as const
const other = { icon: '📝', title: 'Новая учебная работа', button: 'Открыть работу' }

const text = (value: unknown) => typeof value === 'string' ? value.trim() : ''

/** The type comes from topics.kind. Prefix cleanup only changes the displayed topic. */
function assignmentTopic(kind: unknown, value: string) {
  const prefix = kind === 'control' ? /^(?:контрольная работа|кр)(?=$|[\s:«"“–—-])/iu
    : kind === 'check' ? /^(?:проверочная работа|самостоятельная работа|ср)(?=$|[\s:«"“–—-])/iu
    : null
  if (!prefix?.test(value)) return value
  return value.replace(prefix, '').replace(/^[\s:–—-]+/, '')
    .replace(/^(?:«(.*)»|"(.*)"|“(.*)”)$/s, '$1$2$3').trim()
}

export function assignmentDeadline(payload: Record<string, unknown>): string {
  const timed = text(payload.deadline_at)
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(timed) && Number.isFinite(Date.parse(timed))) return formatWhen(timed)
  const day = text(payload.due_date)
  return day ? formatDay(day) : ''
}

export function buildHomeworkAssignmentTelegramMessage(payload: Record<string, unknown>, appUrl: string) {
  const kind = payload.work_kind
  const card = kind === 'control' || kind === 'check' ? cards[kind] : kind == null || kind === 'lesson' ? cards.lesson : other
  const topic = assignmentTopic(kind, text(payload.topic_title) || text(payload.title))
  const course = text(payload.course_title)
  const deadline = assignmentDeadline(payload)
  const link = text(payload.link) || (payload.entity_id ? `/homeworks/${String(payload.entity_id)}` : null)
  return {
    text: [
      `${card.icon} <b>${card.title}</b>\n`,
      course && `Курс: ${escapeHtml(course)}`,
      topic && `Тема: ${escapeHtml(topic)}`,
      deadline && `Сдать до ${escapeHtml(deadline)}`,
    ].filter(Boolean).join('\n').trimEnd(),
    replyMarkup: buildLinkButton(link, appUrl, card.button),
  }
}
