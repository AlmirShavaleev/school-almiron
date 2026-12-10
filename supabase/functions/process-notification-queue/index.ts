import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  buildLinkButton,
  buildMockExamResultTelegramMessage,
  buildMockExamAssignedTelegramMessage,
  buildMockExamSoonTelegramMessage,
  buildMockExamStartTelegramMessage,
  buildHomeworkReminderTelegramMessage,
  buildVariantAssignedTelegramMessage,
  buildVariantDeadlineTelegramMessage,
  classifyTelegramError,
  escapeHtml,
  formatDay,
  formatWhen,
  isTelegramPreferenceEnabled,
} from '../_shared/variant-telegram.ts'
import { buildHomeworkDigestTelegramMessage } from '../_shared/homework-digest.ts'
import { assignmentDeadline, buildHomeworkAssignmentTelegramMessage } from '../_shared/homework-assignment.ts'
import {
  REMINDER_KINDS,
  STUDENT_REMINDER_EVENT,
  buildStudentReminderTelegramMessage,
  isQuietMsk,
  isReminderStale,
  outOfQuiet,
  studentReminderAllowedByPrefs,
} from '../_shared/student-reminders.ts'

const TG_API    = 'https://api.telegram.org'
const MAX_RETRY = 3

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let res = 0
  for (let i = 0; i < a.length; i++) res |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return res === 0
}

interface QueueItem {
  id:                string
  profile_id:        string
  event_type:        string
  entity_type?:      string | null
  entity_id?:        string | null
  payload:           Record<string, unknown>
  attempts:          number
}

type QueueClient = ReturnType<typeof createClient>
type TopicDetails = { kind: string; title: string }
type WorkWindow = { opens_at: string | null; closes_at: string | null }

function assignmentTopicRecord(topics: TopicDetails | TopicDetails[] | null) {
  return Array.isArray(topics) ? topics[0] : topics
}

async function refreshHomeworkAssignment(client: QueueClient, item: QueueItem) {
  // The parent, group window and recipient's override are read in one snapshot.
  // The left embed retains assignments whose recipient has no personal window.
  const { data, error } = await client.from('topic_homework').select(
    'is_published, due_at, opens_at, closes_at, topics!inner(kind,title), personal:topic_homework_personal_windows(opens_at,closes_at,students!inner(profile_id))',
  ).eq('id', item.entity_id).eq('personal.students.profile_id', item.profile_id).maybeSingle()
  if (error) throw new Error('Work assignment details lookup failed')
  const work = data as (WorkWindow & {
    is_published: boolean; due_at: string | null; topics: TopicDetails | TopicDetails[] | null; personal: WorkWindow[]
  }) | null
  if (!work?.is_published) return null
  const topic = assignmentTopicRecord(work.topics)
  if (!topic) return null
  const window = topic.kind === 'control' || topic.kind === 'check' ? work.personal?.[0] ?? work : null
  return {
    ...item.payload, work_kind: topic.kind, topic_title: topic.title, due_date: work.due_at,
    opens_at: window?.opens_at ?? null, deadline_at: window?.closes_at ?? null,
  }
}

const topicUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function digestTopicId(item: Record<string, unknown>): string | null {
  if (typeof item.topic_id === 'string' && topicUuid.test(item.topic_id)) return item.topic_id
  // Older digests have only the canonical topic link.
  const linked = typeof item.link === 'string' ? /^\/my-course\/[^/]+\/topic\/([^/?#]+)(?:[?#]|$)/.exec(item.link)?.[1] : null
  return linked && topicUuid.test(linked) ? linked : null
}

async function refreshHomeworkDigest(client: QueueClient, payload: Record<string, unknown>) {
  if (!Array.isArray(payload.items)) return payload
  const entries = payload.items
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    .map(item => ({ item, topicId: digestTopicId(item) }))
  const ids = [...new Set(entries.flatMap(({ topicId }) => topicId ? [topicId] : []))]
  const deadlines = new Map<string, string | null>()
  for (let offset = 0; offset < ids.length; offset += 100) {
    const { data, error } = await client.from('topic_homework').select('topic_id,due_at,topics!inner(kind)')
      .eq('is_published', true).eq('topics.kind', 'lesson').in('topic_id', ids.slice(offset, offset + 100))
    if (error) throw new Error('Homework digest deadlines lookup failed')
    for (const work of data ?? []) deadlines.set(work.topic_id, work.due_at)
  }
  const items = entries.flatMap(({ item, topicId }) => !topicId ? [item]
    : deadlines.has(topicId) ? [{ ...item, due_date: deadlines.get(topicId) }] : [])
  return items.length ? { ...payload, count: items.length, items } : null
}

/**
 * Скриншоты к обращению. Бакет приватный, поэтому ссылки подписываются прямо
 * перед отправкой и живут десять минут: Telegram успевает скачать файл сам, а
 * долгоживущая ссылка на чужой скриншот никому не нужна. Хранить подписанные
 * ссылки в payload нельзя по той же причине.
 *
 * Сбой здесь не трогает статус строки: текст обращения уже доставлен, и терять
 * его из-за картинки хуже, чем прислать письмо без вложения.
 */
async function sendSupportAttachments(
  supabase: { storage: { from: (b: string) => { createSignedUrls: (paths: string[], expiresIn: number) => Promise<{ data: Array<{ signedUrl: string | null }> | null; error: unknown }> } } },
  botToken: string,
  chatId:   string,
  payload:  Record<string, unknown>,
) {
  const paths = Array.isArray(payload.attachments)
    ? (payload.attachments as unknown[]).filter((p): p is string => typeof p === 'string' && p.length > 0)
    : []
  if (paths.length === 0) return

  const { data, error } = await supabase.storage
    .from('support-attachments')
    .createSignedUrls(paths, 600)

  if (error || !data) {
    console.warn('process-notification-queue: не удалось подписать ссылки на скриншоты обращения')
    return
  }

  const urls = data.map(d => d.signedUrl).filter((u): u is string => typeof u === 'string' && u.length > 0)
  if (urls.length === 0) return

  const single = urls.length === 1
  const res = await fetch(`${TG_API}/bot${botToken}/${single ? 'sendPhoto' : 'sendMediaGroup'}`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify(single
      ? { chat_id: chatId, photo: urls[0] }
      : { chat_id: chatId, media: urls.map(u => ({ type: 'photo', media: u })) }),
    signal: AbortSignal.timeout(20_000),
  })

  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    console.warn('process-notification-queue: скриншоты обращения не ушли:',
      res.status, (body as { description?: string }).description ?? '')
  }
}

function buildMessage(item: QueueItem, appUrl: string) {
  const p = item.payload
  const esc = escapeHtml

  // Курс и тема — одной строкой через «·» (сквозное решение, утверждено
  // 2026-08-03). Пустой курс не должен оставлять висящий разделитель.
  const headline = (course: string, subject: string) =>
    [course, subject].filter(s => s && s.length > 0).join(' · ')

  // Ссылку во всех карточках отдаём одинаково — кнопкой под сообщением.
  // Почему кнопка, а не `<a href>` в тексте — см. buildLinkButton в
  // `_shared/variant-telegram.ts`: битый href Telegram глотает молча.
  const button = (link: unknown, label: string) => {
    const raw    = typeof link === 'string' && link ? link : null
    const markup = buildLinkButton(raw, appUrl, label)
    if (raw && !markup) {
      console.warn(
        `process-notification-queue: кнопка не собрана (event=${item.event_type}). ` +
        'Проверьте ссылку и публичный адрес APP_URL.',
      )
    }
    return markup
  }

  switch (item.event_type) {
    // Тексты ниже утверждены владельцем 2026-08-03 целиком
    // (ТЕКСТЫ_ТГ_КАРТОЧЕК.md). Сквозные решения: не обращаемся к читателю,
    // курс и тема — одной строкой через «·», исход в заголовке, на кнопке
    // глагол действия, даты по-русски.

    case 'new_homework':
    case 'work_assigned': {
      const message = buildHomeworkAssignmentTelegramMessage(p, appUrl)
      if (p.link && !message.replyMarkup) {
        console.warn(`process-notification-queue: кнопка не собрана (event=${item.event_type}). Проверьте ссылку и APP_URL.`)
      }
      return message
    }

    // §243. Сводка новых ДЗ: одна карточка на ученика вместо поштучных
    // `new_homework` (ставит topic_homework_digest_flush по крону). Одно ДЗ —
    // та же карточка, что выше; 2–9 — список по курсам; 10+ — число и курсы.
    // Тексты и тест — `_shared/homework-digest.ts`.
    case 'new_homework_digest':
      return buildHomeworkDigestTelegramMessage(p, appUrl)

    // §288.1. Урок открылся по прохождению (закрыт предыдущий) — ставит
    // _topic_unlock_events_for. Галочка — «Домашние задания» (см. variant-telegram).
    case 'topic_unlocked':
      return {
        text: (
        `🔓 <b>Открыт урок</b>

` +
        `${headline(esc(p.course_title), esc(p.title))}`
        ),
        replyMarkup: button(p.link, 'Открыть урок'),
      }

    // §290. За сутки до конца пробного/подписки без автопродления — ставит
    // subscription_ending_soon_tick (cron раз в час, один раз на дату окончания).
    case 'subscription_ending':
      return {
        text: (
        `⏳ <b>${p.trial ? 'Пробный период заканчивается завтра' : 'Подписка заканчивается завтра'}</b>

` +
        `Курс «${esc(p.course_title ?? 'Курс')}». Оформите подписку, чтобы продолжить без перерыва — прогресс сохранится.`
        ),
        replyMarkup: button(p.link, 'Моя подписка'),
      }

    // Приветствие при добавлении в курс. Ссылок на ДЗ и списка заданий здесь
    // намеренно нет — решение владельца: рассылка по старым ДЗ была бы спамом.
    case 'course_enrolled':
      return {
        text: (
        `🎓 <b>Ты добавлен в курс «${esc(p.course_title ?? 'Курс')}»</b>` +
        (p.teacher_name ? `\n\nПреподаватель: ${esc(p.teacher_name)}` : '')
        ),
        replyMarkup: button(
          p.link,
          typeof p.button_text === 'string' && p.button_text ? p.button_text : 'Открыть курс',
        ),
      }

    // Зачисление глазами преподавателя. Вторая ветка того же триггера, что и
    // `course_enrolled`, но со своим ключом дедупликации и своим получателем.
    //
    // Почты ученика здесь нет и быть не должно: Telegram — канал вне нашего
    // контроля, персоналу хватает имени и курса. Почта уходит только в
    // карточку внутри приложения.
    case 'course_student_enrolled':
      return {
        text: (
        `👤 <b>Новый ученик в курсе</b>\n\n` +
        `${esc(p.student_name ?? 'Имя не заполнено')}\n` +
        headline(esc(p.course_title), esc(p.group_name))
        ),
        replyMarkup: button(
          p.link,
          typeof p.button_text === 'string' && p.button_text ? p.button_text : 'Открыть ученика',
        ),
      }

    // ── Новый контур ДЗ (topic_homework) ──────────────────────────────────

    case 'topic_homework_submitted': {
      const retry = Number(p.attempt_number) > 1
      return {
        text: (
        `📥 <b>Работа на проверку</b>\n\n` +
        `${esc(p.student_name ?? 'Ученик')}` +
        (retry ? ` · пересдача (попытка ${esc(p.attempt_number)})` : '') + `\n` +
        headline(esc(p.course_title), esc(p.title))
        ),
        replyMarkup: button(p.link, 'Проверить работу'),
      }
    }

    case 'topic_homework_reviewed': {
      const accepted = p.decision === 'accepted'
      const comment  = typeof p.comment === 'string' && p.comment.trim()
        ? (p.comment.length > 300 ? p.comment.slice(0, 300) + '…' : p.comment)
        : null
      const scored = accepted && p.score != null && p.max_score != null
      return {
        text: (
        (accepted
          ? `✅ <b>Работа принята${scored ? ` — ${esc(p.score)} из ${esc(p.max_score)}` : ''}</b>`
          : `🔄 <b>Работа на доработку</b>`) + `\n\n` +
        headline(esc(p.course_title), esc(p.title)) +
        (comment ? `\n\n${esc(comment)}` : '')
        ),
        replyMarkup: button(p.link, 'Посмотреть разбор'),
      }
    }

    case 'lesson_reminder': {
      const is24h = p.reminder_type === '24h'
      const time  = esc(p.time_hhmm ?? p.scheduled_at ?? '')
      // zoom_link — внешний абсолютный URL, appUrl к нему не приклеивается
      const markup = button(p.zoom_link, 'Подключиться')

      if (is24h) {
        return {
          text: (
          `📅 <b>Завтра в ${time} — занятие</b>\n\n` +
          headline(esc(p.course_title), esc(p.title ?? 'Занятие')) +
          (p.teacher_name ? `\nПреподаватель: ${esc(p.teacher_name)}` : '')
          ),
          replyMarkup: markup,
        }
      }
      // За час имя преподавателя уже ничего не решает — время и кнопка.
      return {
        text: (
        `⏰ <b>Занятие через час, в ${time}</b>\n\n` +
        headline(esc(p.course_title), esc(p.title ?? 'Занятие'))
        ),
        replyMarkup: markup,
      }
    }

    case 'lesson_rescheduled':
      return {
        text: (
        `🔄 <b>Занятие перенесено</b>\n\n` +
        `${esc(p.title ?? 'Занятие')}\n` +
        `<s>${esc(formatWhen(p.old_scheduled_at))}</s> → <b>${esc(formatWhen(p.new_scheduled_at))}</b>`
        ),
        replyMarkup: null,
      }

    case 'lesson_cancelled':
      return {
        text: (
        `❌ <b>Занятие отменено</b>\n\n` +
        `${esc(p.title ?? 'Занятие')}\n` +
        `${esc(formatWhen(p.scheduled_at))}` +
        (p.group_name ? ` · ${esc(p.group_name)}` : '')
        ),
        replyMarkup: null,
      }

    case 'homework_reviewed': {
      const statusLabel = p.status === 'checked' ? '✅ Принято' : '🔄 На доработку'
      return {
        text: (
        `📝 <b>Домашнее задание проверено</b>\n\n` +
        `Тема: ${esc(p.title)}\n` +
        `Статус: ${statusLabel}\n` +
        (p.score != null ? `Баллы: ${esc(p.score)}/${esc(p.max_score)}\n` : '') +
        (p.feedback ? `Комментарий: ${esc(p.feedback)}` : '')
        ),
        replyMarkup: null,
      }
    }

    // «Сборник», а не «домашнее задание»: заголовок слово в слово совпадал с
    // new_homework, и в списке чатов два разных события выглядели одинаково.
    case 'collection_assigned': {
      const deadline = assignmentDeadline({ deadline_at: p.due_at, due_date: p.due_at })
      return {
        text: `📚 <b>Новый сборник задач</b>\n\n«${esc(p.title ?? 'Без названия')}»` +
          (deadline ? `\nСдать до ${esc(deadline)}` : ''),
        replyMarkup: button(p.link, 'Открыть сборник'),
      }
    }

    case 'collection_submitted':
    case 'collection_resubmitted':
      return {
        text: `${item.event_type === 'collection_resubmitted' ? '🔄 <b>Пересдача на проверку</b>' : '📥 <b>Работа на проверку</b>'}\n\n` +
          `${esc(p.student_name ?? 'Ученик')} · «${esc(p.title ?? 'Без названия')}»`,
        replyMarkup: button(p.link, 'Проверить работу'),
      }

    case 'collection_reviewed': {
      const accepted = p.status === 'accepted'
      const head = accepted
        ? `✅ <b>Сборник принят${p.score != null ? ` — ${esc(p.score)} баллов` : ''}</b>`
        : p.status === 'returned'
          ? `🔄 <b>Сборник на доработку</b>`
          : `❌ <b>Сборник отклонён</b>`
      return {
        text: `${head}\n\n«${esc(p.title ?? 'Без названия')}»` +
          (p.comment ? `\n\n${esc(p.comment)}` : ''),
        replyMarkup: button(p.link, 'Открыть сборник'),
      }
    }

    // Ветки `variant_graded` здесь нет: карточка о проверке тестирования
    // убрана решением владельца 04.08 вместе с производителем в
    // `finalize_grading`. `variant_assigned` (выдача варианта) остаётся.

    // Обращение «Сообщить о проблеме» — админам и владельцу. Текст целиком
    // приходит из строки support_requests, здесь только оформление.
    case 'support_request': {
      const shots = Array.isArray(p.attachments) ? p.attachments.length : 0
      // Заголовок постоянный, тема пользователя — строкой ниже. Раньше тема
      // стояла заголовком, и карточка «🛠 ыфвыф» не сообщала, что это вообще
      // такое: тему пишет человек в спешке, полагаться на неё как на название
      // события нельзя.
      const subject = typeof p.subject === 'string' && p.subject.trim() ? p.subject.trim() : null
      return {
        text: (
        `🛠 <b>Сообщение о проблеме</b>\n\n` +
        (subject ? `${esc(subject)}\n` : '') +
        `${esc(p.author_name ?? 'Пользователь')} · ${esc(p.author_role ?? '—')}\n` +
        (p.page_path ? `Страница: ${esc(p.page_path)}\n` : '') +
        (p.created_at ? `${esc(p.created_at)}\n` : '') +
        `\n${esc(p.message ?? '')}` +
        (shots > 0 ? `\n\n📎 Скриншотов: ${shots}` : '')
        ),
        // Ссылки пока нет: страницы истории обращений в интерфейсе тоже нет.
        // Появится — придёт в payload, кнопка соберётся сама.
        replyMarkup: button(p.link, 'Открыть обращение'),
      }
    }

    case 'variant_assigned': {
      const { text, replyMarkup } = buildVariantAssignedTelegramMessage({
        title: typeof p.title === 'string' ? p.title : undefined,
        subject: typeof p.subject === 'string' ? p.subject : null,
        exam_type: typeof p.exam_type === 'string' ? p.exam_type : null,
        group_name: typeof p.group_name === 'string' ? p.group_name : null,
        tasks_count: typeof p.tasks_count === 'number' ? p.tasks_count : null,
        due_at: typeof p.due_at === 'string' ? p.due_at : null,
        available_from: typeof p.available_from === 'string' ? p.available_from : null,
        link: typeof p.link === 'string' ? p.link : null,
        button_text: typeof p.button_text === 'string' ? p.button_text : null,
      }, appUrl)
      return { text, replyMarkup }
    }

    case 'variant_deadline_changed': {
      const { text, replyMarkup } = buildVariantDeadlineTelegramMessage({
        title: typeof p.title === 'string' ? p.title : undefined,
        due_at: typeof p.due_at === 'string' ? p.due_at : null,
        link: typeof p.link === 'string' ? p.link : null,
        button_text: typeof p.button_text === 'string' ? p.button_text : null,
      }, appUrl)
      return { text, replyMarkup }
    }

    // §219. Результат пробника по кнопке «Уведомить» — сборка текста в
    // `_shared/variant-telegram.ts`, там же и тест.
    case 'mock_exam_result':
      return buildMockExamResultTelegramMessage(p)

    // §224. Напоминания о пробнике — ставит триггер на mock_exams заранее
    // (scheduled_for); тексты и тест — там же, в `_shared/variant-telegram.ts`.
    case 'mock_exam_assigned':
      return buildMockExamAssignedTelegramMessage(p, appUrl)
    case 'mock_exam_soon':
      return buildMockExamSoonTelegramMessage(p)
    case 'mock_exam_started':
      return buildMockExamStartTelegramMessage(p, appUrl)

    // §233. «Срок ДЗ прошёл» — кнопка «Напомнить всем» на главной
    // преподавателя (remind_overdue_homework). Текст и тест — в
    // `_shared/variant-telegram.ts`; галочка — «Просроченное ДЗ».
    case 'topic_homework_reminder':
      return buildHomeworkReminderTelegramMessage(p, appUrl)

    // §264. Автоматические напоминания ученику (ставит edge-функция
    // student-reminders по крону). Текст — без эмодзи, по макету §264;
    // «через сколько» считается от момента отправки. Тексты и тест —
    // `_shared/student-reminders.ts`. Метка — строкой, а не константой: метки
    // case вычисляются по порядку, и константа здесь — лишняя зависимость.
    case 'student_reminder':
      return buildStudentReminderTelegramMessage(p, appUrl)

    case 'student_work_plan': {
      const published = p.kind === 'published'
      const replyMarkup = button(p.link, published ? 'Перейти к плану' : 'Открыть план')
      if (published && p.starts_on && p.ends_on && p.due_on) {
        const start = String(p.starts_on)
        const end = String(p.ends_on)
        const period = start === end ? formatDay(end)
          : start.slice(0, 7) === end.slice(0, 7) ? `${Number(start.slice(8, 10))}–${formatDay(end)}`
          : `${formatDay(start)} — ${formatDay(end)}`
        const quantity = typeof p.task_count === 'number'
          ? `📝 ${p.has_unquantified_homework ? 'Онлайн-задач' : 'Количество задач'}: ${p.task_count}`
          : `📝 Пунктов плана: ${esc(p.item_count)}`
        return {
          text: [
            `📚 <b>${esc(p.title ?? 'Тебе назначен новый план работы!')}</b>\n`,
            p.course_titles ? `📖 Курс: ${esc(p.course_titles)}` : '',
            `🎯 План: ${esc(p.plan_title ?? p.message)}`,
            `📅 Период: ${esc(period)}`,
            quantity,
            `⏳ Срок выполнения: ${esc(formatDay(p.due_on))}`,
          ].filter(Boolean).join('\n'),
          replyMarkup,
        }
      }
      return {
        text: `<b>${esc(p.title ?? 'План работы')}</b>\n${esc(p.message ?? '')}`,
        replyMarkup,
      }
    }

    default:
      return {
        text: `📬 Новое уведомление: ${esc(p.title ?? item.event_type)}`,
        replyMarkup: button(p.link, 'Открыть'),
      }
  }
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return new Response('Method Not Allowed', { status: 405 })
  }

  // Fail-closed: без CRON_SECRET функция не запускается
  const cronSecret = Deno.env.get('CRON_SECRET')
  if (!cronSecret) {
    console.error('process-notification-queue: CRON_SECRET not configured')
    return new Response(JSON.stringify({ error: 'CRON_SECRET not configured' }), { status: 500 })
  }
  const got = req.headers.get('X-Cron-Secret') ?? ''
  if (!safeEqual(got, cronSecret)) {
    console.warn('process-notification-queue: rejected (bad or missing X-Cron-Secret)')
    return new Response('Unauthorized', { status: 401 })
  }

  const botToken = Deno.env.get('TELEGRAM_BOT_TOKEN')
  const appUrl   = Deno.env.get('APP_URL') ?? ''

  if (!botToken) {
    console.error('process-notification-queue: TELEGRAM_BOT_TOKEN not configured')
    return new Response(JSON.stringify({ error: 'Bot token not configured' }), { status: 500 })
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )

  // Атомарно захватываем пачку (claim также восстанавливает зависшие processing > 10 мин)
  const { data: items, error: claimErr } = await supabase
    .rpc('claim_notification_queue', { batch_size: 20 })

  if (claimErr) {
    console.error('claim_notification_queue error:', claimErr.message)
    return new Response(JSON.stringify({ error: 'Queue claim failed' }), { status: 500 })
  }

  const results = { sent: 0, failed: 0, skipped: 0 }

  async function retryDelivery(item: QueueItem, reason: string, retryAfter?: unknown) {
    const attempts = item.attempts + 1
    const final = attempts >= MAX_RETRY
    const wait = typeof retryAfter === 'number' && Number.isSafeInteger(retryAfter) && retryAfter > 0
      ? retryAfter : item.event_type === 'student_work_plan' ? 60 * attempts : null
    const { error } = await supabase.from('notification_queue').update({
      status: final ? 'failed' : 'pending',
      attempts,
      processing_at: null,
      last_error: reason,
      ...(!final && wait != null ? { scheduled_for: new Date(Date.now() + wait * 1_000).toISOString() } : {}),
    }).eq('id', item.id)
    if (error) console.error('process-notification-queue: retry status could not be saved:', error.message)
  }

  for (const item of (items ?? []) as QueueItem[]) {
    try {
      // Проверяем активное Telegram-подключение
      const { data: conn, error: connectionError } = await supabase
        .from('telegram_connections')
        .select('telegram_chat_id, is_enabled')
        .eq('profile_id', item.profile_id)
        .is('disconnected_at', null)
        .maybeSingle()
      if (connectionError) throw new Error('Telegram connection lookup failed')

      if (!conn?.is_enabled || !conn.telegram_chat_id) {
        await supabase
          .from('notification_queue')
          .update({ status: 'cancelled' })
          .eq('id', item.id)
        results.skipped++
        continue
      }

      // Проверяем настройки уведомлений
      // §264: у напоминаний ученика — свои выключатели по видам (remind_*).
      const isReminder = item.event_type === STUDENT_REMINDER_EVENT
      const isWorkPlan = item.event_type === 'student_work_plan'
      const prefCols = 'telegram, homework, lesson, checked, lesson_changed, telegram_variant_assignments, overdue' +
        (isReminder ? ', ' + REMINDER_KINDS.map(k => k.prefColumn).join(', ') : '') +
        (isWorkPlan ? ', remind_hw_due_tomorrow' : '')
      const { data: prefs, error: prefsError } = await supabase
        .from('notification_prefs')
        .select(prefCols)
        .eq('user_id', item.profile_id)
        .maybeSingle()
      if (prefsError) throw new Error('Telegram preferences lookup failed')

      // Напоминание ученика гасится, если ученик выключил вид, если очередь
      // взяла его в тишину (22:00–08:00 МСК) или слишком поздно (проверочная
      // уже началась, окно уже закрылось).
      const now = new Date()
      const planKind = item.payload?.kind
      const channelEnabled = isTelegramPreferenceEnabled(item.event_type, isWorkPlan
        ? { ...prefs, telegram: prefs?.telegram ?? true } : prefs)
      const prefEnabled = channelEnabled &&
        (!isWorkPlan || ['published', 'updated', 'deadline', 'completed'].includes(planKind) &&
          (planKind !== 'deadline' || prefs?.remind_hw_due_tomorrow !== false)) &&
        (!isReminder || (
          studentReminderAllowedByPrefs(item.payload?.kind, prefs as Record<string, unknown> | null) &&
          !isQuietMsk(now) &&
          !isReminderStale(item.payload ?? {}, now)
        ))

      if (!prefEnabled) {
        await supabase
          .from('notification_queue')
          .update({ status: 'cancelled' })
          .eq('id', item.id)
        results.skipped++
        continue
      }
      if (isWorkPlan && isQuietMsk(now)) {
        await supabase.from('notification_queue').update({
          status: 'pending', processing_at: null, scheduled_for: outOfQuiet(now).toISOString(),
        }).eq('id', item.id)
        continue
      }

      // Read again on each delivery attempt, after preferences and quiet hours.
      const isTopicAssignment = (item.event_type === 'new_homework' || item.event_type === 'work_assigned')
        && item.entity_type === 'topic_homework' && item.entity_id
      const payload = isTopicAssignment ? await refreshHomeworkAssignment(supabase, item)
        : item.event_type === 'new_homework_digest' ? await refreshHomeworkDigest(supabase, item.payload)
        : item.payload
      if (!payload) {
        await supabase.from('notification_queue').update({ status: 'cancelled', processing_at: null }).eq('id', item.id)
        results.skipped++
        continue
      }
      item.payload = payload
      const message = buildMessage(item, appUrl)
      if (isWorkPlan && planKind === 'published' && !message.replyMarkup) {
        await retryDelivery(item, 'Could not build the work plan link')
        results.failed++
        continue
      }
      const tgRes = await fetch(`${TG_API}/bot${botToken}/sendMessage`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          chat_id:                  conn.telegram_chat_id,
          text:                     message.text,
          parse_mode:               'HTML',
          disable_web_page_preview: true,
          reply_markup:             message.replyMarkup ?? undefined,
        }),
        signal: AbortSignal.timeout(10_000),
      })

      if (tgRes.ok) {
        if (item.event_type === 'support_request') {
          await sendSupportAttachments(supabase, botToken, String(conn.telegram_chat_id), item.payload)
        }
        const { error: sendStatusError } = await supabase
          .from('notification_queue')
          .update({
            status:   'sent',
            sent_at:  new Date().toISOString(),
            attempts: item.attempts + 1,
            processing_at: null,
            last_error: null,
          })
          .eq('id', item.id)
        if (sendStatusError) console.error('process-notification-queue: sent status could not be saved:', sendStatusError.message)
        results.sent++
        continue
      }

      // Обрабатываем ошибку Telegram
      const tgBody    = await tgRes.json().catch(() => ({}))
      const tgDesc    = (tgBody as { description?: string }).description ?? 'unknown'
      const errInfo   = classifyTelegramError(tgRes.status, tgDesc)
      const newAttempts = item.attempts + 1

      if (errInfo.isBotBlocked) {
        // Отключаем Telegram-подключение пользователя
        await supabase
          .from('telegram_connections')
          .update({
            is_enabled:        false,
            disconnected_at:   new Date().toISOString(),
            disconnect_reason: `Bot blocked: ${tgDesc.substring(0, 200)}`,
          })
          .eq('profile_id', item.profile_id)
          .is('disconnected_at', null)

        await supabase
          .from('notification_prefs')
          .update({ telegram: false })
          .eq('user_id', item.profile_id)

        await supabase
          .from('notification_queue')
          .update({
            status:     'failed',
            attempts:   newAttempts,
            last_error: `Bot blocked by user`,
          })
          .eq('id', item.id)

        console.warn(`process-notification-queue: bot blocked for profile, connection disabled`)
        results.failed++
        continue
      }

      if (errInfo.isPermanent) {
        // Постоянная ошибка — не повторяем
        await supabase
          .from('notification_queue')
          .update({
            status:     'failed',
            attempts:   newAttempts,
            last_error: errInfo.safeMessage,
          })
          .eq('id', item.id)
        results.failed++
        continue
      }

      // Временная ошибка (429, 5xx, network) — retry если < MAX_RETRY
      await retryDelivery(item, errInfo.safeMessage, tgRes.status === 429 ? tgBody.parameters?.retry_after : undefined)
      results.failed++

    } catch (e) {
      // Сетевой сбой / timeout — временная ошибка
      const errMsg = e instanceof Error ? e.message.replaceAll(botToken, '[redacted]') : 'network error'
      await retryDelivery(item, `Delivery: ${errMsg.substring(0, 200)}`)

      console.error('process-notification-queue: network error:', errMsg)
      results.failed++
    }
  }

  console.log('process-notification-queue results:', JSON.stringify(results))
  return new Response(JSON.stringify({ ok: true, ...results }), {
    headers: { 'Content-Type': 'application/json' },
  })
})
