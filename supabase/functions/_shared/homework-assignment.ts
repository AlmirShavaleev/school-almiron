import { buildLinkButton, escapeHtml, formatDay, formatWhen } from './variant-telegram.ts'

const cards = {
  lesson: { icon: '📚', title: 'Новое домашнее задание', button: 'Открыть задание' },
  control: { icon: '📝', title: 'Новая контрольная работа', button: 'Открыть контрольную работу' },
  check: { icon: '✍️', title: 'Новая самостоятельная работа', button: 'Открыть самостоятельную работу' },
} as const
const other = { icon: '📝', title: 'Новая учебная работа', button: 'Открыть работу' }

const text = (value: unknown) => typeof value === 'string' ? value.trim() : ''
const moscowDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
})
const moscowClock = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit',
})

function timestamp(value: unknown): Date | null {
  const raw = text(value)
  return /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw) && Number.isFinite(Date.parse(raw))
    ? new Date(raw) : null
}

function assignmentWindow(payload: Record<string, unknown>): string[] {
  const start = timestamp(payload.opens_at)
  const end = timestamp(payload.deadline_at)
  if (!start || !end || end <= start) return []
  const startDay = moscowDay.format(start)
  const endDay = moscowDay.format(end)
  const day = startDay === endDay ? formatDay(startDay) : `${formatDay(startDay)} — ${formatDay(endDay)}`
  const minutes = Math.round((end.getTime() - start.getTime()) / 60_000)
  const hours = Math.floor(minutes / 60)
  const remainder = minutes % 60
  const duration = [hours ? `${hours} ч` : '', remainder || !hours ? `${remainder} мин` : ''].filter(Boolean).join(' ')
  return [
    `Дата: ${day}`,
    `Начало: ${moscowClock.format(start)} МСК`,
    `Окончание: ${moscowClock.format(end)} МСК`,
    `Продолжительность: ${duration}`,
  ]
}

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
  const window = kind === 'check' || kind === 'control' ? assignmentWindow(payload) : []
  const deadline = window.length ? '' : assignmentDeadline(payload)
  const link = text(payload.link) || (payload.entity_id ? `/homeworks/${String(payload.entity_id)}` : null)
  return {
    text: [
      `${card.icon} <b>${card.title}</b>\n`,
      course && `Курс: ${escapeHtml(course)}`,
      topic && `Тема: ${escapeHtml(topic)}`,
      ...window,
      deadline && `Сдать до ${escapeHtml(deadline)}`,
    ].filter(Boolean).join('\n').trimEnd(),
    replyMarkup: buildLinkButton(link, appUrl, card.button),
  }
}
