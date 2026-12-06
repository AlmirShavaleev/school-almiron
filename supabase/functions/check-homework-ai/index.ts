// Черновик ИИ-проверки домашней работы.
//
// См. PROJECT_STATE §§32-33, 45: права проверяет база через
// topic_homework_ai_request_check, дальше работаем сервисным ключом;
// результат — ЧЕРНОВИК, ученик его не видит; ошибки кладём в
// job.last_error, потому что только оттуда преподаватель узнает причину.
//
// ПРОВАЙДЕР. Запрос идёт в OpenAI-совместимый /chat/completions. Модель здесь
// расходник: сменить её только для ДЗ — HOMEWORK_AI_MODEL; общий AI_MODEL
// остаётся без изменений. По умолчанию Qwen3.8 Flash через OpenRouter.
//
// Координаты рамок — доли страницы (0..1), начало отсчёта в левом верхнем
// углу. Так их ждёт и аннотатор (MIN_REGION_SIZE = 0.015), и CHECK-ограничения
// в topic_homework_ai_findings. Пиксели сюда класть нельзя: страницы
// масштабируются под ширину экрана.
//
// ЗАМЕР (§247). Тело `{ benchmark: true, … }` с заголовком X-Cron-Secret —
// прогон той же работы тем же путём (`runCheck`) другой моделью, результат в
// `ai_benchmark_results`, без заявки, ai_jobs и находок (`handleBenchmark`,
// чистая часть — `benchmark.ts`). Боевой путь от замера не зависит.

import { createClient } from 'jsr:@supabase/supabase-js@2'
import {
  CRITERIA_CHAR_LIMIT,
  CRITERIA_SECTION,
  MAX_REFERENCE_BYTES,
  REFERENCE_CHAR_LIMIT,
  WORKSHEET_CHAR_LIMIT,
  WORKSHEET_SECTION,
  criteriaPromptBlock,
  describeParseFailure,
  isParseUsable,
  nextEngine,
  referencePromptBlock,
  tooLittleTextReason,
  truncateReference,
  worksheetPromptBlock,
  type ParseEngine,
  type ReferenceState,
} from './reference.ts'
import {
  CATEGORIES,
  MAX_FINDINGS,
  MAX_FORMAT_FINDINGS,
  MAX_PRAISE_FINDINGS,
  computeScore,
  deriveConfidence,
  filterFindings,
  isPartialCheck,
  parseTasks,
  planRenderFile,
  renderPageCostMs,
  withLoweredNote,
  withUncheckedNote,
  type Category,
  type FilterResult,
  type FindingDraft,
  type TaskRow,
} from './findings.ts'
import {
  CRITERIA_JSON_EXAMPLE,
  CRITERIA_POINTS_RULES,
  capConfidence,
  gradeByCriteria,
  withCriteriaNote,
  withRoundedNote,
  type CriteriaGrade,
} from './points.ts'
import {
  BENCHMARK_MODEL_TIMEOUT_MS,
  PARSE_DEFAULT_MODEL,
  benchmarkMaxTokens,
  benchmarkRequestBody,
  benchmarkResultRow,
  chatRequestBody,
  checkCronSecret,
  describeBenchmarkError,
  isBenchmarkModel,
  isBenchmarkRequest,
  parseBenchmarkRequest,
  QWEN_FLASH_MODEL,
  type BenchmarkOutcome,
} from './benchmark.ts'
// Рендер PDF в JPEG, разбор PDF в текст и base64 — общие с проверкой пробника (§222b, check-mock-exam-ai).
import { base64, parsePdf, renderPdfPages } from './pdf.ts'
import { COMPACT_GRADE_SYSTEM, compactGradeFormat, decodeCompactGrade } from './compactGrade.ts'
import { assessIntegrity, INTEGRITY_PROMPT } from './integrity.ts'
import { createHomeworkAiUsage, homeworkAiUsageOptions, type HomeworkAiPurpose, type HomeworkAiRetryReason, type HomeworkAiSend } from '../_shared/homeworkAiUsage.ts'

const ATTEMPTS_BUCKET = 'topic-homework-attempts'
const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1'
/** Отдельная модель для ДЗ: общий AI_MODEL других сценариев не затрагиваем. */
function homeworkModel(): string {
  return Deno.env.get('HOMEWORK_AI_MODEL')?.trim() || QWEN_FLASH_MODEL
}
const MAX_INLINE_BYTES = 15 * 1024 * 1024
const IMAGE_MIME = /^image\/(png|jpe?g|webp|heic|heif)$/i
const PDF_MIME = /^application\/pdf$/i
/**
 * Страниц на ВСЮ работу за одну проверку; остаток — текстом в разбор и, с
 * §189, гашением балла.
 *
 * Было 10 и резало обычные работы: рабочий лист на 11–16 страниц — норма, а
 * первый живой прогон v17 дошёл до модели восемью страницами из одиннадцати.
 * Потолок поднят до 20 (вход растёт примерно втрое — см. отчёт board/042).
 *
 * ВАЖНО: для PDF этот потолок редко срабатывает первым — раньше него
 * упирается RENDER_BUDGET_MS (процессорное время, ниже). Работа из фотографий
 * рендера не требует, и для неё 20 — настоящий предел.
 *
 * §193: с пониженной плотностью для длинных работ бюджет отдаёт около
 * 18 страниц, так что эти два предела наконец сошлись почти вплотную.
 */
const MAX_PAGES = 20
const JPEG_QUALITY = 80
/**
 * Потолок по ПРОЦЕССОРНОМУ времени, а не по страницам. У edge-функции жёсткий
 * лимит 2 с CPU на запрос, за ним воркер убивают с кодом 546 — задача осталась
 * бы висеть в `processing`, а преподаватель смотрел бы на вечный спиннер.
 * Недобранные страницы честно уезжают в приписку к разбору.
 *
 * История числа. 1500 уже стояло здесь и было опущено до 1100: работа на
 * 41 страницу всё равно ложилась в 546. §189, замер на проде: при 1100 мс
 * работа из 11 страниц дала 8 — около 140 мс на страницу при 150 DPI, и
 * 11 страниц потребовали бы ~1550 мс. ИМЕННО этот бюджет, а не MAX_PAGES,
 * обрезал первые живые прогоны.
 *
 * §193, почему 1500 теперь можно. Бюджет ограничивает не только сумму, но и
 * ПЕРЕБОР: проверка стоит перед страницей, поэтому цикл выходит за бюджет на
 * одну целую страницу. Раньше это была страница за 220 мс (150 DPI всегда),
 * теперь длинные работы рендерятся на 120/100 DPI (`renderDensityFor`), и
 * перебор стоит 90–110 мс, а суммарный base64 всех страниц стал меньше при
 * большем их числе. Худший случай по времени вырос с ~1260 до ~1580 мс, зато
 * работа из 11 страниц укладывается целиком (~1200 мс при 120 DPI).
 *
 * §196. Это бюджет на ВСЮ РАБОТУ, а не на файл. До §196 он отсчитывался заново
 * внутри `renderPdfPages`, то есть на каждый PDF: работа из трёх файлов стоила
 * до трёх бюджетов (4,5 с) при пределе 2 с CPU — гарантированный код 546 и
 * задача, навсегда зависшая в `processing`. Теперь бюджет делится между файлами
 * (`planRenderFile`): каждому достаётся остаток минус резерв на гарантийные
 * первые страницы следующих, а файл, которому не хватило и на одну страницу, не
 * открывается вовсе и честно называется в разборе. Худший случай перестал
 * зависеть от числа файлов: бюджет плюс одна страница перебора, ~1720 мс.
 *
 * ЧТО ПРОВЕРЯТЬ при следующем изменении — три вещи, в этом порядке:
 *  1) самая длинная известная работа (pub_4656538.pdf, 41 страница) не даёт
 *     код 546 и не виснет в `processing`;
 *  2) работа из НЕСКОЛЬКИХ PDF: каждый открытый файл отдал хотя бы одну
 *     страницу, непроверенные файлы названы в разборе, общее время рендера не
 *     выросло по сравнению с однофайловой работой;
 *  3) 11-страничная работа доезжает всеми 11 страницами (приписки
 *     «взяты страницы 1–N из M» в разборе быть не должно).
 */
const RENDER_BUDGET_MS = 1500
const MODEL_TIMEOUT_MS = 90_000
const QWEN_MODEL_TIMEOUT_MS = 125_000
// Leave time to close the job and respond before the Edge gateway's idle timeout.
const CHECK_DEADLINE_MS = 135_000

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

interface AttemptFile {
  id: string
  storage_path: string
  file_name: string | null
  photo_task_number: string | null
  mime_type: string | null
  position: number
}

/**
 * Страница, уходящая модели. Ключевое поле — `page`: у фотографии всегда 1, у
 * PDF это НАСТОЯЩИЙ номер страницы внутри файла. Аннотатор рисует каждую
 * страницу PDF отдельным слоем и ищет пометки по паре (файл, страница), так что
 * рамка ложится туда же, где модель её увидела, без пересчёта координат.
 */
interface PageImage {
  file: AttemptFile
  page: number
  mime: string
  bytes: Uint8Array
  label: string
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  const deadline = Date.now() + CHECK_DEADLINE_MS

  const url = Deno.env.get('SUPABASE_URL')!
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? Deno.env.get('SUPABASE_PUBLISHABLE_KEY') ?? ''
  const authHeader = req.headers.get('Authorization') ?? ''

  const admin = createClient(url, serviceKey)
  let jobId: string | null = null
  let startedAt: string | null = null

  try {
    const body = await req.json().catch(() => ({}))

    // §247. Замер на других моделях — своя ветка ДО заявки: без
    // topic_homework_ai_request_check, без ai_jobs и находок. Пускает только
    // секрет CRON_SECRET; клиент приложения поля `benchmark` не шлёт.
    if (isBenchmarkRequest(body)) return await handleBenchmark(req, body, admin)

    const attemptId = String(body?.attempt_id ?? '').trim()
    if (!attemptId) return fail(400, 'Не передан идентификатор работы')

    // 01.10. Перепроверка очереди по просьбе владельца (новая модель): та же
    // боевая проверка, но заявку создаёт сервер — пользователя нет, пускает
    // только секрет CRON_SECRET. Модель — из тела (по белому списку замера)
    // или боевая. Результат — обычная задача в ai_jobs, черновик для учителя.
    let modelOverride: string | null = null
    let retryRateLimit = true
    let requestedJobId: string
    if (isQueueRecheckRequest(body)) {
      const queued = await createQueueRecheckJob(req, body, admin, attemptId)
      if (queued instanceof Response) return queued
      requestedJobId = queued.jobId
      modelOverride = queued.model
      retryRateLimit = body.single_grade_request !== true
    } else {
      // Шаг 1. Права и заявка — одним вызовом, от имени преподавателя.
      const asUser = createClient(url, anonKey, {
        global: { headers: { Authorization: authHeader } },
      })
      const { data: newJobId, error: rpcError } = await asUser.rpc('topic_homework_ai_request_check', {
        p_attempt_id: attemptId,
      })
      if (rpcError) return fail(403, rpcError.message)
      requestedJobId = String(newJobId)
    }

    startedAt = new Date().toISOString()
    const { data: claimed, error: claimError } = await admin.from('topic_homework_ai_jobs')
      .update({ status: 'processing', started_at: startedAt })
      .eq('id', requestedJobId)
      .eq('attempt_id', attemptId)
      .eq('status', 'pending')
      .select('id').maybeSingle()
    if (claimError) return fail(500, 'Не удалось начать ИИ-проверку')
    if (!claimed) return json({ job_id: requestedJobId, skipped: 'already_claimed' })
    jobId = requestedJobId

    // Ключ проверяем ПОСЛЕ создания задачи: так преподаватель увидит причину в
    // панели, а не молчаливый отказ на кнопке.
    const apiKey = Deno.env.get('AI_API_KEY') ?? Deno.env.get('OPENROUTER_API_KEY')
    if (!apiKey) throw new Error('Переменная AI_API_KEY не настроена в проекте')
    const model = modelOverride ?? homeworkModel()
    const baseUrl = (Deno.env.get('AI_BASE_URL') || DEFAULT_BASE_URL).replace(/\/+$/, '')

    // Шаги 2–5 — общие с замером §247 (`runCheck`): эталон, условие,
    // критерии, страницы, промпт, модель, таблица и фильтр находок.
    const check = await runCheck(admin, attemptId, { apiKey, baseUrl, model }, {
      requestBody: messages => chatRequestBody(model, messages, providerOf(baseUrl) === 'openrouter.ai'),
      send: createHomeworkAiUsage((name, args) => admin.rpc(name, args), {
        operation: 'check', operationId: jobId, attemptId, jobId,
      }),
      timeoutMs: model === QWEN_FLASH_MODEL ? QWEN_MODEL_TIMEOUT_MS : MODEL_TIMEOUT_MS,
      deadline,
      recoverProviderErrors: true,
      retryRateLimit,
      logTag: { model, jobId },
    })
    const { reference, worksheet, sent, skipped, filtered, tasks, droppedFindings, readable, suggestedScore, confidence, criteriaGrade } = check
    const parsed = check.parsed
    const payload = check.payload

    const rows: Record<string, unknown>[] = filtered.kept.map((f, position) => ({
      file_id: f.target.file.id,
      // Настоящий номер страницы: у фотографии 1, у PDF — та страница,
      // картинку которой мы отрисовали и показали модели.
      page: f.target.page,
      position,
      rect_x: f.rect.x, rect_y: f.rect.y, rect_w: f.rect.w, rect_h: f.rect.h,
      category: f.category,
      text: f.text,
      // §192. Номер задания уже посчитан фильтром (`filterFindings` сверяет его
      // с таблицей и держит лимит «одна находка на задание») — сохраняем его,
      // чтобы панель связывала строку с находкой по данным, а не угадывала
      // номер из текста. Пусто — модель номера не назвала, так и пишем null.
      task: f.task || null,
    }))

    const usage = payload?.usage ?? {}
    const result = {
      provider: providerOf(baseUrl),
      model,
      readable,
      suggested_score: suggestedScore,
      confidence,
      // §180. Таблица по заданиям — преподавателю и для сравнения версий.
      tasks,
      dropped_findings: droppedFindings,
      // §260. Баллы по критериям — только у работы, где они есть. У обычного
      // ДЗ эти ключи в запись не попадают вовсе: запись та же, что до §260,
      // и не зависит от того, применена ли уже миграция PENDING_260.
      ...(criteriaGrade.grading
        ? {
          points_total: criteriaGrade.total,
          points_max: criteriaGrade.max,
          grade_table: criteriaGrade.gradeTable,
          grading: criteriaGrade.grading,
        }
        : {}),
      reference_state: reference.state,
      reference_chars: reference.text.length || null,
      // §149.1. След в базе, что условие дошло: без него не отличить «модель
      // не поняла» от «лист не распознался».
      worksheet_state: worksheet.state,
      worksheet_chars: worksheet.text.length || null,
      integrity_assessment: assessIntegrity(parsed.integrity_evidence, readable,
        sent.map(item => ({ page: item.page, fileName: item.file.file_name ?? item.label })), skipped.length > 0),
      // Пропущенные страницы и несверенные задания дописываем в разбор:
      // преподаватель должен видеть, что модель смотрела не всю работу и что
      // не вошло в балл, иначе «замечаний нет» соврёт.
      summary: withWorksheetNote(
        withReferenceNote(
          withSkipNote(
            // §189. Понижения вердикта — отдельной строкой сразу после
            // несверенных: преподаватель должен видеть, что балл поправила
            // система, а не модель.
            // §260. Расхождение критериев и неокруглённые ответы — следом.
            withCriteriaNote(
              withRoundedNote(
                withLoweredNote(withUncheckedNote(String(parsed.summary ?? ''), tasks), filtered.lowered),
                filtered.rounded,
              ),
              criteriaGrade,
            ),
            skipped,
          ),
          reference,
        ),
        worksheet,
      ).slice(0, 8000) || null,
      // Причина «эталона нет» / «условия нет» не теряется: преподаватель видит
      // её в разборе, диагностика — здесь. Проверка при этом прошла, статус done.
      last_error: [reference.error, worksheet.error].filter(Boolean).join(' | ') || null,
      input_tokens: numberOrNull(usage.prompt_tokens),
      output_tokens: numberOrNull(usage.completion_tokens),
    }
    const { data: finished, error: doneError } = await admin.rpc('topic_homework_ai_finish', {
      p_job_id: jobId,
      p_started_at: startedAt,
      p_result: result,
      p_findings: rows,
    })
    if (doneError) throw new Error(`Не удалось сохранить результат проверки: ${doneError.message}`)
    if (!finished) return json({ job_id: jobId, skipped: 'claim_expired' })

    return json({ job_id: jobId, findings: rows.length })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (jobId && startedAt) {
      const { error: failedUpdate } = await admin.from('topic_homework_ai_jobs').update({
        status: 'failed',
        last_error: message.slice(0, 1000),
        completed_at: new Date().toISOString(),
      }).eq('id', jobId).eq('status', 'processing').eq('started_at', startedAt)
      if (failedUpdate) console.error('Не удалось закрыть задачу ИИ-проверки', { jobId, code: failedUpdate.code })
    }
    return fail(200, message, jobId)
  }
})

/** Находка с рамкой и страницей — то, что проходит фильтр и ложится в базу. */
type PlacedFinding = FindingDraft & { target: PageImage; rect: { x: number; y: number; w: number; h: number } }

/**
 * Следы прогона для замера §247: что успели узнать до провала. Боевой путь
 * его не передаёт — ему нужна только причина ошибки, она в тексте исключения.
 */
interface CheckProbe {
  /** Сырой ответ поставщика — токены и стоимость даже у неразобранного ответа. */
  payload?: unknown
  /** Время запроса к модели, мс. */
  modelMs?: number
  pagesSent?: number
  pagesSkipped?: string[]
  referenceState?: ReferenceState
  worksheetState?: ReferenceState
  criteriaState?: ReferenceState
}

/** Всё, что общий путь узнал о работе: из этого боевой путь пишет ai_jobs, замер — свою строку. */
interface CheckResult {
  reference: ReferenceResult
  worksheet: ReferenceResult
  criteria: ReferenceResult
  sent: PageImage[]
  skipped: string[]
  // Ответ поставщика и разобранный JSON — чужие данные без схемы.
  // deno-lint-ignore no-explicit-any
  payload: any
  // deno-lint-ignore no-explicit-any
  parsed: Record<string, any>
  filtered: FilterResult<PlacedFinding>
  droppedFindings: number
  tasks: TaskRow[]
  readable: boolean
  suggestedScore: number | null
  confidence: string | null
  /** §260. Сумма и оценка по критериям; `grading: null` — баллов по критериям нет. */
  criteriaGrade: CriteriaGrade
}

/**
 * Шаги 2–5 проверки — ОБЩИЕ у боевого пути и у замера §247: эталон, условие,
 * критерии, страницы, промпт, запрос к модели, разбор ответа, таблица,
 * фильтр находок, балл и уверенность. Ничего не пишет ни в ai_jobs, ни в
 * находки (кэш разбора PDF — да, он общий и никому не показывается).
 * Ошибки — исключениями с тем же текстом, что был до §247: боевой путь кладёт
 * их в job.last_error, замер — в строку результата.
 *
 * Отличается у путей только тело запроса к модели (`requestBody`), метка в
 * логе и, у замера, предельное время ответа модели.
 */
async function runCheck(
  admin: ReturnType<typeof createClient>,
  attemptId: string,
  ai: { apiKey: string; baseUrl: string; model: string },
  opts: {
    requestBody: (messages: unknown[]) => Record<string, unknown>
    send: HomeworkAiSend
    logTag: Record<string, unknown>
    probe?: CheckProbe
    timeoutMs?: number
    deadline?: number
    recoverProviderErrors?: boolean
    retryRateLimit?: boolean
    compact?: boolean
  },
): Promise<CheckResult> {
  const { apiKey, baseUrl, model } = ai
  const probe = opts.probe

  // Шаг 2. Условие задания и решение из материалов темы — контекст для модели.
  const { data: attempt } = await admin
    .from('topic_homework_attempts')
    .select('id, homework_id, status, photo_task_numbers, homework:topic_homework!inner(id, title, instructions, grade_scale, topic_id)')
    .eq('id', attemptId)
    .single()

  const homework = (attempt as Record<string, any> | null)?.homework
  const topicId: string | null = homework?.topic_id ?? null
  const gradeScale: string | null = homework?.grade_scale ?? null
  const photoNumbers: string[] = attempt?.photo_task_numbers ?? []
  if (photoNumbers.length && attempt?.status === 'draft') {
    throw new Error('ИИ-проверка доступна после сдачи работы.')
  }

  // Шаг 3. Страницы работы.
  const { data: rawFiles } = await admin
    .from('topic_homework_attempt_files')
    .select('id, storage_path, file_name, mime_type, photo_task_number, position')
    .eq('attempt_id', attemptId)
    .order('position', { ascending: true })

  const all = (rawFiles ?? []) as AttemptFile[]
  if (all.length === 0) throw new Error('В работе нет файлов')

  const usable = all.filter(f => {
    const mime = f.mime_type ?? guessMime(f)
    return IMAGE_MIME.test(mime) || PDF_MIME.test(mime)
  })
  if (usable.length === 0) {
    throw new Error('В работе нет ни фотографий, ни PDF — проверять нечего')
  }

  const { pages: sent, skipped } = await collectPages(admin, usable)
  if (probe) {
    probe.pagesSent = sent.length
    probe.pagesSkipped = skipped
  }
  // Причину НЕЛЬЗЯ терять: без неё в панели остаётся «ИИ не смог» без единого
  // слова о том, что чинить. Один раз уже наступили — три работы упали, а
  // почему, пришлось выяснять запросами к базе.
  if (sent.length === 0) {
    throw new Error(skipped.length > 0
      ? `Не удалось прочитать ни одной страницы: ${skipped.join('; ')}`
      : 'Не удалось прочитать ни одной страницы работы')
  }

  if (photoNumbers.length) {
    const actual = new Set(sent.map(page => page.file.photo_task_number))
    const readFileCount = new Set(sent.map(page => page.file.id)).size
    if (skipped.length || readFileCount !== all.length || [...actual].some(number => !number || !photoNumbers.includes(number))) {
      throw new Error(`Не удалось прочитать все файлы по номерам.${skipped.length ? ' ' + skipped.join('; ') : ''}`)
    }
  }

  // Эталон. До §135 здесь стояло `.eq('kind','text')`, а на проде ВСЕ 844
  // решения рубрики `solution` — PDF-файлы: эталон не доезжал до модели ни
  // разу, и она сверяла ученика со своим же решением.
  // Любой сбой эталона — это «проверим без эталона», а не падение всей
  // проверки: за всё время было восемь попыток, ещё одна причина падать нам
  // не нужна (требование владельца 16.08).
  const parsedMaterials = new Map<string, { text: string; engine: ParseEngine }>()
  let reference: ReferenceResult
  try {
    reference = await loadMaterialText(admin, topicId, { apiKey, baseUrl, send: opts.send }, SOLUTION_SPEC, parsedMaterials)
  } catch (err) {
    reference = {
      text: '', truncated: false, state: 'failed', engine: null, cached: false,
      error: `Эталон не получен: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300),
    }
  }
  const solutionText = reference.text
  if (probe) probe.referenceState = reference.state

  // §149.1. Условие ДЗ — рабочий лист. Поле `instructions` пустое почти везде,
  // и до этого модель узнавала состав заданий из решения, с обратной стороны.
  // Тот же путь и те же правила, что у эталона: разбор бесплатным движком,
  // кэш по материалу, провал — «проверим без условия», а не падение.
  let worksheet: ReferenceResult
  try {
    worksheet = await loadMaterialText(admin, topicId, { apiKey, baseUrl, send: opts.send }, WORKSHEET_SPEC, parsedMaterials)
  } catch (err) {
    worksheet = {
      text: '', truncated: false, state: 'failed', engine: null, cached: false,
      error: `Условие не получено: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300),
    }
  }
  if (probe) probe.worksheetState = worksheet.state

  // §240. Ответы и критерии оценивания (проверочная/контрольная) — тем же
  // путём и с тем же правилом «провал — проверим без них». У обычного ДЗ
  // рубрики нет: 'missing', блока в промпте нет.
  let criteria: ReferenceResult
  try {
    criteria = await loadMaterialText(admin, topicId, { apiKey, baseUrl, send: opts.send }, CRITERIA_SPEC, parsedMaterials)
  } catch (err) {
    criteria = {
      text: '', truncated: false, state: 'failed', engine: null, cached: false,
      error: `Критерии не получены: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300),
    }
  }
  if (probe) probe.criteriaState = criteria.state

  const availablePhotoNumbers = new Set(sent.map(page => page.file.photo_task_number))
  const checkedPhotoNumbers = photoNumbers.filter(number => availablePhotoNumbers.has(number))
  const missingPhotoNumbers = photoNumbers.filter(number => !availablePhotoNumbers.has(number))
  const content: Record<string, unknown>[] = []
  for (const [index, item] of sent.entries()) {
    const number = item.file.photo_task_number
    const taskLabel = number ? `Задание №${number} · ` : ''
    content.push({ type: 'text', text: `Страница #${index + 1}: ${taskLabel}${item.label}` })
    content.push({ type: 'image_url', image_url: { url: `data:${item.mime};base64,${base64(item.bytes)}` } })
  }

  // §260. Баллы по критериям просим и читаем, только когда критерии ДОШЛИ до
  // модели. У обычного ДЗ (и при сбое разбора критериев) промпт и подсчёт —
  // прежние, `computeScore`.
  const withPoints = criteria.state === 'used' && criteria.text.trim().length > 0

  // Шаг 4. Запрос к модели.
  const prompt = buildPrompt({
    title: homework?.title ?? 'Домашнее задание',
    instructions: homework?.instructions ?? '',
    worksheetText: worksheet.text,
    worksheetTruncated: worksheet.truncated,
    solutionText,
    referenceTruncated: reference.truncated,
    criteriaText: criteria.text,
    criteriaTruncated: criteria.truncated,
    criteriaPoints: withPoints,
    gradeScale,
    pageCount: sent.length,
    photoNumbers: checkedPhotoNumbers,
  }, opts.compact)

  // Тело — `chatRequestBody` (бой; max_tokens по модели, у Gemini 16000) или
  // `benchmarkRequestBody` (замер §247); сообщения у обоих одни и те же.
  const requestInit: RequestInit = {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://alminion.ru',
      'X-Title': 'School Almiron',
    },
    body: JSON.stringify({
      ...opts.requestBody([
        ...(opts.compact ? [{ role: 'system', content: COMPACT_GRADE_SYSTEM }] : []),
        { role: 'user', content: [{ type: 'text', text: prompt }, ...content] },
      ]),
      ...homeworkAiUsageOptions(baseUrl),
    }),
  }
  const send = async (retryReason: 'rate_limit_429' | null = null) => {
    const remaining = (opts.deadline ?? Number.POSITIVE_INFINITY) - Date.now()
    const timeoutMs = Math.min(opts.timeoutMs ?? MODEL_TIMEOUT_MS, remaining)
    if (timeoutMs <= 0) throw new Error('Истекло время подготовки работы к проверке')
    const signal = AbortSignal.timeout(timeoutMs)
    try {
      return await opts.send(baseUrl, model, 'grade', 'vision', { ...requestInit, signal }, retryReason)
    } catch (error) {
      if (signal.aborted) {
        throw new Error(`ИИ не прислал полный ответ за ${Math.ceil(timeoutMs / 1000)} с. Проверка не завершена.`, { cause: error })
      }
      throw error
    }
  }
  let result = await send()
  const recover = opts.recoverProviderErrors && providerOf(baseUrl) === 'openrouter.ai'
  if (recover && opts.retryRateLimit !== false && result.response.status === 429) {
    const delay = retryDelay(result.response.headers.get('Retry-After'))
    if (delay <= 5_000) {
      await new Promise(resolve => setTimeout(resolve, delay))
      result = await send('rate_limit_429')
    }
  }

  const { response, payload } = result
  if (probe) {
    probe.payload = payload
    probe.modelMs = result.durationMs
  }
  if (recover && response.status === 402) {
    throw new Error('OpenRouter 402: недостаточно средств или превышен бюджет ключа. Проверьте баланс и запустите проверку снова.')
  }
  if (recover && response.status === 429) {
    const seconds = Math.ceil(retryDelay(response.headers.get('Retry-After')) / 1_000)
    throw new Error(`OpenRouter 429: лимит запросов. Повторите проверку через ${seconds} с или позже.`)
  }
  if (!response.ok || payload?.error) {
    const detail = payload?.error?.message ?? `HTTP ${response.status}`
    throw new Error(`Модель отказала: ${response.status} ${detail}`)
  }

  const finishReason = payload?.choices?.[0]?.finish_reason
  const nativeFinishReason = payload?.choices?.[0]?.native_finish_reason
  if (finishReason === 'length' || /^(?:max_tokens|length)$/i.test(String(nativeFinishReason ?? ''))) {
    throw new Error('Не удалось разобрать ответ модели: ответ обрезан по лимиту токенов')
  }
  const text = extractText(payload)
  if (!text) throw new Error('Модель вернула пустой ответ')
  const raw = parseJson(text)
  const parsed: typeof raw = opts.compact && raw ? decodeCompactGrade(raw, withPoints) : raw
  if (!parsed) throw new Error('Не удалось разобрать ответ модели: неверный JSON или неполная структура')

  // Шаг 5. Таблица заданий и находки (§180).
  //
  // Балл считает КОД из таблицы, а не модель: в выгрузке 15.09 «ошибка в
  // одной задаче из шести» давала 5 из 5, а две ошибки из 16 — 94. Число из
  // ответа модели в базу не идёт (кроме случая, когда таблицы нет вовсе —
  // тогда оно сохраняется с confidence low, и панель его не показывает).
  const tasksRaw = parseTasks(parsed.tasks, { points: withPoints })
  if (checkedPhotoNumbers.length) {
    const checked = new Set(tasksRaw.map(task => task.no))
    if (tasksRaw.length !== checkedPhotoNumbers.length || checkedPhotoNumbers.some(number => !checked.has(number))) {
      throw new Error('ИИ вернул другой список номеров. Запустите проверку повторно или проверьте работу вручную.')
    }
  }

  for (const no of missingPhotoNumbers) {
    tasksRaw.push({ no, verdict: 'unchecked', student_answer: '', expected_answer: '', note: 'Решение не приложено' })
  }

  // Рамки проверяем ДО фильтра по таблице: если первую находку строки
  // отбросить после лимита «одна на задание», строка останется без находки,
  // хотя у второй рамка была годной. Кривые выбрасываем поштучно: одна
  // плохая рамка не должна отменять весь разбор.
  const findings = Array.isArray(parsed.findings) ? parsed.findings : []
  let badRects = 0
  const drafts: PlacedFinding[] = []
  for (const raw of findings) {
    const index = Number(raw?.page_index ?? raw?.file_index)
    const target = sent[Number.isFinite(index) ? index - 1 : -1]
    if (!target) { badRects += 1; continue }
    const task = String(raw?.task ?? raw?.task_no ?? '').trim().slice(0, 16)
    if (target.file.photo_task_number && target.file.photo_task_number !== task.replace(/^№\s*/, '')) {
      badRects += 1
      continue
    }

    const rect = raw?.rect ?? {}
    const x = clamp01(rect.x)
    const y = clamp01(rect.y)
    let w = clamp01(rect.w)
    let h = clamp01(rect.h)
    if (x === null || y === null || w === null || h === null || w <= 0 || h <= 0) { badRects += 1; continue }
    w = Math.min(w, 1 - x)
    h = Math.min(h, 1 - y)
    if (w <= 0 || h <= 0) { badRects += 1; continue }

    const note = String(raw?.text ?? '').trim().slice(0, 2000)
    if (!note) { badRects += 1; continue }

    const category: Category = (CATEGORIES as readonly string[]).includes(raw?.category) ? raw.category : 'comment'
    drafts.push({
      category,
      text: note,
      task,
      target,
      rect: { x, y, w, h },
    })
  }

  // Самопротиворечия («должно быть 0,78, а не 0,78»), находки по верным
  // строкам, лимиты praise/format, потолок — всё здесь, в проверяемом тестом
  // модуле. Счётчик отброшенных — в лог и в столбец dropped_findings.
  const filtered = filterFindings(drafts, tasksRaw)
  const tasks = filtered.tasks
  const droppedFindings = filtered.dropped + badRects
  if (droppedFindings > 0) {
    console.log(`findings: отброшено ${droppedFindings} —`, { ...filtered.droppedBy, badRect: badRects, ...opts.logTag })
  }
  // §189. Понижения вердикта считаем ОТДЕЛЬНО от dropped_findings: там мера
  // выдумок модели, а это правка кода по числам, и её видно в summary.
  if (filtered.lowered.length > 0) {
    console.log(`tasks: понижено вердиктов ${filtered.lowered.length} —`, { tasks: filtered.lowered, ...opts.logTag })
  }

  // §260. Сумма и оценка по критериям учителя — кодом, со сверкой таблицы.
  // `grading: null` — баллов по критериям нет, балл прежний (`computeScore`).
  const criteriaGrade = withPoints
    ? gradeByCriteria({ tasks, gradeTable: parsed.grade_table, maxTotal: parsed.max_total, scale: gradeScale })
    : gradeByCriteria({ tasks: [], gradeTable: null, maxTotal: null, scale: gradeScale })
  if (criteriaGrade.grading) {
    console.log(`criteria: ${criteriaGrade.grading} ${criteriaGrade.total}/${criteriaGrade.max} → ${criteriaGrade.score}`, {
      problem: criteriaGrade.problem, ...opts.logTag,
    })
  }

  const readable = parsed.readable !== false
  const score = computeScore(tasks, gradeScale)
  // Таблицы нет — модель не выполнила формат. Её свободное число сохраняем
  // для истории, но с confidence low: панель такой балл не показывает
  // (shouldShowScore), а в сравнении версий он виден.
  const modelScore = numberOrNull(parsed.suggested_score)
  // §189. Работа прочитана не целиком — балла не будет ни своего, ни
  // модельного. Балл по двум третям работы выглядит как результат проверки и
  // принимается не глядя; «балл не выводится» заставляет открыть работу.
  const pagesSkipped = skipped.length > 0
  const partialCheck = isPartialCheck({ tasks, pagesSkipped })
  const suggestedScore = partialCheck
    ? null
    : tasks.length > 0
      // §260. С баллами по критериям — их оценка (null при расхождении).
      ? (criteriaGrade.grading ? criteriaGrade.score : score.score)
      : (readable && modelScore !== null ? Math.max(0, Math.round(modelScore)) : null)
  const confidence = capConfidence(
    tasks.length > 0 || !readable
      ? deriveConfidence(parsed.confidence, { tasks, readable, referenceState: reference.state, pagesSkipped })
      : 'low',
    criteriaGrade,
  )

  return {
    reference, worksheet, criteria, sent, skipped, payload, parsed, filtered,
    droppedFindings, tasks, readable, suggestedScore, confidence, criteriaGrade,
  }
}

/**
 * §247. Замер: та же работа тем же путём (`runCheck`), но другой моделью и с
 * результатом в `ai_benchmark_results` — не в ai_jobs/находки, ученик и
 * преподаватель его не видят. Зовёт оркестратор, не приложение:
 *
 *   POST /functions/v1/check-homework-ai
 *   X-Cron-Secret: <CRON_SECRET>
 *   { "benchmark": true, "attempt_id": "…", "model": "google/gemini-3.8-flash", "run_id": "2026-10-01-a" }
 *
 * Без верного секрета — 401 и ни одного обращения к базе и модели. Кривое
 * тело или модель не из списка — 400. Провал проверки (модель, разбор,
 * страницы) — строка со `status = 'error'` и причиной, HTTP 200: замер
 * должен оставлять след, а не 500 без следа. Повтор с тем же
 * (run_id, attempt_id, model) перезаписывает строку.
 */
/** Запуск сервером с X-Cron-Secret, в том числе для уже созданной заявки GPT Action. */
function isQueueRecheckRequest(body: unknown): boolean {
  return !!body && typeof body === 'object' && (body as Record<string, unknown>).queue_recheck === true
}

/**
 * Заявка перепроверки без пользователя. Повторяет проверки
 * `topic_homework_ai_request_check` (работа есть и сдана, активную задачу не
 * плодим), кроме прав учителя — их заменяет секрет. `requested_by` пустой:
 * просил сервер, а не человек.
 */
async function createQueueRecheckJob(
  req: Request,
  body: unknown,
  admin: ReturnType<typeof createClient>,
  attemptId: string,
): Promise<Response | { jobId: string; model: string | null }> {
  if (!checkCronSecret(req.headers.get('X-Cron-Secret'), Deno.env.get('CRON_SECRET'))) {
    return json({ error: 'Unauthorized' }, 401)
  }
  const currentModel = homeworkModel()
  const rawModel = (body as Record<string, unknown>).model
  const model = typeof rawModel === 'string' && rawModel.trim() ? rawModel.trim() : null
  if (model && !isBenchmarkModel(model, currentModel)) {
    return json({ error: `Модель не из белого списка: ${model}` }, 400)
  }
  const { data: attempt, error: attemptError } = await admin
    .from('topic_homework_attempts').select('id, status').eq('id', attemptId).maybeSingle()
  if (attemptError) return json({ error: attemptError.message }, 500)
  if (!attempt) return json({ error: 'Работа не найдена' }, 404)
  if ((attempt as { status: string }).status === 'draft') return json({ error: 'Работа ещё не сдана' }, 409)
  const queuedJob = (body as Record<string, unknown>).job_id
  if (queuedJob !== undefined) {
    if ((attempt as { status: string }).status !== 'submitted') {
      return json({ error: 'Работа больше не ждёт проверки' }, 409)
    }
    if (typeof queuedJob !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(queuedJob)) {
      return json({ error: 'Некорректный идентификатор проверки' }, 400)
    }
    return { jobId: queuedJob, model }
  }
  const { data: active } = await admin
    .from('topic_homework_ai_jobs').select('id').eq('attempt_id', attemptId)
    .in('status', ['pending', 'processing']).limit(1)
  if (active && active.length > 0) {
    return json({ skipped: 'active_job', job_id: (active[0] as { id: string }).id }, 409)
  }
  const { data: inserted, error: insertError } = await admin
    .from('topic_homework_ai_jobs').insert({ attempt_id: attemptId, requested_by: null }).select('id').single()
  if (insertError || !inserted) return json({ error: insertError?.message ?? 'Заявка не создалась' }, 500)
  return { jobId: String((inserted as { id: string }).id), model }
}

async function handleBenchmark(
  req: Request,
  body: unknown,
  admin: ReturnType<typeof createClient>,
): Promise<Response> {
  const secret = Deno.env.get('CRON_SECRET')
  if (!checkCronSecret(req.headers.get('X-Cron-Secret'), secret)) {
    if (!secret) console.error('check-homework-ai: замер отклонён — CRON_SECRET не настроен')
    else console.warn('check-homework-ai: замер отклонён (нет или неверный X-Cron-Secret)')
    return json({ error: 'Unauthorized' }, 401)
  }

  const currentModel = homeworkModel()
  const request = parseBenchmarkRequest(body, currentModel)
  if (!request.ok) return json({ error: request.error }, 400)
  const bench = request.value

  // Строка результата ссылается на попытку: без неё писать некуда.
  const { data: attemptRow, error: attemptError } = await admin
    .from('topic_homework_attempts')
    .select('id')
    .eq('id', bench.attemptId)
    .maybeSingle()
  if (attemptError) return json({ error: `Работа не прочиталась: ${attemptError.message}` }, 500)
  if (!attemptRow) return json({ error: 'Работа не найдена' }, 404)

  const startedAt = Date.now()
  const probe: CheckProbe = {}
  let outcome: BenchmarkOutcome
  try {
    const apiKey = Deno.env.get('AI_API_KEY') ?? Deno.env.get('OPENROUTER_API_KEY')
    if (!apiKey) throw new Error('Переменная AI_API_KEY не настроена в проекте')
    const baseUrl = (Deno.env.get('AI_BASE_URL') || DEFAULT_BASE_URL).replace(/\/+$/, '')
    const openRouter = providerOf(baseUrl) === 'openrouter.ai'
    if (bench.variant && !openRouter) {
      return json({ error: 'Компактный замер доступен только через OpenRouter' }, 400)
    }
    const check = await runCheck(admin, bench.attemptId, { apiKey, baseUrl, model: bench.model }, {
      requestBody: messages => benchmarkRequestBody(bench.model, messages, {
        maxTokens: bench.maxTokens, variant: bench.variant, openRouter,
      }),
      compact: Boolean(bench.variant),
      send: createHomeworkAiUsage((name, args) => admin.rpc(name, args), {
        operation: 'benchmark', operationId: crypto.randomUUID(), attemptId: bench.attemptId, benchmarkRunId: bench.runId,
      }),
      logTag: { model: bench.model, benchmark: bench.runId },
      probe,
      timeoutMs: BENCHMARK_MODEL_TIMEOUT_MS,
    })
    outcome = {
      tasks: check.tasks,
      suggestedScore: check.suggestedScore,
      readable: check.readable,
      error: null,
      payload: check.payload,
      latencyMs: probe.modelMs ?? null,
      meta: {
        confidence: check.confidence,
        dropped_findings: check.droppedFindings,
        lowered: check.filtered.lowered,
        // §260. Оценка по критериям — чтобы замер сравнивал и её.
        grading: check.criteriaGrade.grading,
        points_total: check.criteriaGrade.total,
        points_max: check.criteriaGrade.max,
      },
    }
  } catch (err) {
    console.log('benchmark: провал —', { model: bench.model, run: bench.runId, attempt: bench.attemptId })
    outcome = {
      tasks: null,
      suggestedScore: null,
      readable: null,
      error: describeBenchmarkError(err, probe.payload),
      payload: probe.payload,
      latencyMs: probe.modelMs ?? null,
    }
  }
  outcome.meta = {
    ...(outcome.meta ?? {}),
    pages_sent: probe.pagesSent ?? null,
    pages_skipped: (probe.pagesSkipped ?? []).slice(0, 20),
    reference_state: probe.referenceState ?? null,
    worksheet_state: probe.worksheetState ?? null,
    criteria_state: probe.criteriaState ?? null,
    max_tokens: bench.maxTokens ?? benchmarkMaxTokens(bench.model),
    ...(bench.variant ? { prompt_variant: bench.variant } : {}),
    total_ms: Date.now() - startedAt,
  }

  const row = benchmarkResultRow(bench, outcome, new Date())
  const { error: saveError } = await admin
    .from('ai_benchmark_results')
    .upsert(row, { onConflict: 'run_id,attempt_id,model' })
  if (saveError) return json({ error: `Не удалось сохранить результат замера: ${saveError.message}` }, 500)

  return json({
    status: row.status,
    run_id: row.run_id,
    attempt_id: row.attempt_id,
    model: row.model,
    tasks: row.tasks?.length ?? 0,
    suggested_score: row.suggested_score,
    latency_ms: row.latency_ms,
    cost_usd: row.cost_usd,
    error: row.error,
  })
}

/**
 * Страницы работы в том виде, в каком их понимает модель, — картинками.
 *
 * Фотография проходит как есть. PDF рендерится здесь же, на сервере: в
 * OpenAI-совместимом протоколе PDF не передашь как image_url, а разбор его в
 * текст убил бы координаты — рамку стало бы некуда ставить. Рендерим PDFium
 * (WASM), кодируем в JPEG.
 *
 * Почему на сервере, а не при загрузке учеником: так чинятся и уже сданные
 * работы, телефон ученика ничего не считает, и — главное — не появляется
 * второй копии работы, которая может разъехаться с оригиналом.
 */
async function collectPages(
  admin: ReturnType<typeof createClient>,
  files: AttemptFile[],
): Promise<{ pages: PageImage[]; skipped: string[] }> {
  const pages: PageImage[] = []
  const skipped: string[] = []
  let total = 0

  const budgetLeft = () => MAX_PAGES - pages.length

  // §196. Бюджет рендера один на всю работу, и делится он здесь.
  //
  // Фотографии в счёт не идут — они не рендерятся. Цена страницы берётся по
  // самой дорогой ступени §193: сколько в файле страниц, до его открытия
  // неизвестно, а занизить резерв опаснее, чем завысить.
  const mimeOf = (file: AttemptFile) => file.mime_type ?? guessMime(file)
  const pdfPageCost = renderPageCostMs()
  const pdfTotal = files.filter(f => PDF_MIME.test(mimeOf(f))).length
  let pdfSeen = 0
  let pdfOpened = 0
  let renderSpent = 0

  for (const file of files) {
    const mime = mimeOf(file)
    const isPdf = PDF_MIME.test(mime)
    if (isPdf) pdfSeen += 1

    if (budgetLeft() <= 0) {
      skipped.push(`${nameOf(file)} — не поместился в лимит ${MAX_PAGES} страниц`)
      continue
    }

    // §196. Доля общего бюджета этому файлу — и решение, открывать ли его
    // вообще. Файлов может быть больше, чем помещается в бюджет даже по одной
    // странице на файл; такой файл не скачивается и не открывается, но молчать
    // о нём нельзя: без строки в разборе работа выглядит так, будто файла не
    // было, и преподаватель поверит разбору без половины решения.
    const plan = isPdf
      ? planRenderFile({
        budgetMs: RENDER_BUDGET_MS,
        budgetLeftMs: RENDER_BUDGET_MS - renderSpent,
        filesAfter: pdfTotal - pdfSeen,
        pageCostMs: pdfPageCost,
        opened: pdfOpened,
      })
      : { open: true, sliceMs: 0 }
    if (!plan.open) {
      skipped.push(`${nameOf(file)} — файл не проверен: не хватило времени рендера`)
      continue
    }

    const { data: blob, error: dlError } = await admin.storage.from(ATTEMPTS_BUCKET).download(file.storage_path)
    if (dlError || !blob) {
      skipped.push(`${nameOf(file)} — файл не скачался`)
      continue
    }
    const raw = new Uint8Array(await blob.arrayBuffer())

    if (!isPdf) {
      if (total + raw.length > MAX_INLINE_BYTES) {
        skipped.push(`${nameOf(file)} — слишком большой файл`)
        continue
      }
      total += raw.length
      pages.push({ file, page: 1, mime, bytes: raw, label: nameOf(file) })
      continue
    }

    const renderStartedAt = Date.now()
    pdfOpened += 1
    try {
      const rendered = await renderPdfPages(raw, budgetLeft(), plan.sliceMs, JPEG_QUALITY)
      renderSpent += rendered.spentMs
      if (rendered.total > rendered.images.length) {
        skipped.push(`${nameOf(file)} — взяты страницы 1–${rendered.images.length} из ${rendered.total}`)
      }
      for (const image of rendered.images) {
        if (total + image.bytes.length > MAX_INLINE_BYTES) {
          skipped.push(`${nameOf(file)}, стр. ${image.page} — не поместилась в лимит размера`)
          break
        }
        total += image.bytes.length
        pages.push({
          file,
          page: image.page,
          mime: 'image/jpeg',
          bytes: image.bytes,
          label: `${nameOf(file)}, стр. ${image.page}`,
        })
      }
    } catch (err) {
      // §196. Время, съеденное упавшим файлом, всё равно списываем с общего
      // бюджета: иначе PDF, сломавшийся на середине рендера, вернёт следующему
      // файлу полный бюджет — и работа снова будет стоить несколько бюджетов.
      renderSpent += Date.now() - renderStartedAt
      // Один битый PDF не должен отменять проверку остальных страниц.
      skipped.push(`${nameOf(file)} — ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return { pages, skipped }
}

function nameOf(file: AttemptFile): string {
  return file.file_name ?? file.storage_path.split('/').pop() ?? 'без имени'
}

/**
 * Приписка про эталон. Преподаватель обязан понимать, чему верит: проверка без
 * авторского решения — другой уровень доверия, и молчать об этом нельзя.
 */
function withReferenceNote(summary: string, reference: ReferenceResult): string {
  if (reference.state === 'used') return summary
  const note = reference.state === 'failed'
    ? `Проверено без эталона: ${reference.error ?? 'авторское решение не удалось прочитать'}.`
    : 'Проверено без эталона: у темы нет авторского решения.'
  return summary ? `${summary}\n\n${note}` : note
}

/**
 * Приписка про условие (§149.1) — по тому же принципу: преподаватель обязан
 * видеть, что модель составила представление о заданиях без рабочего листа.
 */
function withWorksheetNote(summary: string, worksheet: ReferenceResult): string {
  if (worksheet.state === 'used') return summary
  const note = worksheet.state === 'failed'
    ? `Проверено без условия: ${worksheet.error ?? 'рабочий лист не удалось прочитать'}.`
    : 'Проверено без условия: у темы нет рабочего листа ДЗ.'
  return summary ? `${summary}\n\n${note}` : note
}

/** Приписка о непроверенных страницах — в конец разбора, отдельным абзацем. */
function withSkipNote(summary: string, skipped: string[]): string {
  if (skipped.length === 0) return summary
  const note = ['Проверено не всё:', ...skipped.map(s => `— ${s}`)].join('\n')
  return summary ? `${summary}\n\n${note}` : note
}

/** Материалы решения лежат в приватном бакете тем; у старых — в легаси-бакете. */
const MATERIAL_BUCKETS = ['topic-materials', 'course-materials'] as const

/**
 * Модель для РАЗБОРА PDF. Нам от неё не нужно ни слова: текст приходит в
 * `file_annotations`, поэтому просим `max_tokens: 1`. Отдельная переменная
 * позволяет владельцу поставить самую дешёвую текстовую модель, не трогая
 * модель проверки и не передеплоивая функцию.
 */
const parseModelOf = () => Deno.env.get('AI_PARSE_MODEL') || PARSE_DEFAULT_MODEL

interface ReferenceResult {
  text: string
  truncated: boolean
  state: ReferenceState
  /** Причина, по которой эталона нет. Уходит в разбор и в last_error. */
  error: string | null
  engine: ParseEngine | null
  /** Взяли из кэша, а не разбирали заново. */
  cached: boolean
}

const NO_REFERENCE = (state: ReferenceState, error: string | null = null): ReferenceResult =>
  ({ text: '', truncated: false, state, error, engine: null, cached: false })

/**
 * Что именно грузим из материалов темы. Две рубрики идут одним путём (§149.1):
 * эталон — `solution`, условие — рабочий лист `worksheet_homework`. У каждой
 * СВОЙ потолок: при общем длинное решение вытеснило бы условие или наоборот.
 */
interface MaterialSpec {
  section: string
  purpose: HomeworkAiPurpose
  limit: number
  /** Как называть материал в причинах отказа и в приписках. */
  label: string
  fallbackName: string
}

const SOLUTION_SPEC: MaterialSpec = {
  section: 'solution', purpose: 'solution_pdf', limit: REFERENCE_CHAR_LIMIT, label: 'авторское решение', fallbackName: 'solution.pdf',
}
const WORKSHEET_SPEC: MaterialSpec = {
  section: WORKSHEET_SECTION, purpose: 'worksheet_pdf', limit: WORKSHEET_CHAR_LIMIT, label: 'рабочий лист ДЗ', fallbackName: 'worksheet.pdf',
}
const CRITERIA_SPEC: MaterialSpec = {
  section: CRITERIA_SECTION, purpose: 'criteria_pdf', limit: CRITERIA_CHAR_LIMIT, label: 'критерии оценивания', fallbackName: 'criteria.pdf',
}

/**
 * Текст материала темы для промпта: авторское решение или рабочий лист.
 *
 * Для эталона берём ТОЛЬКО рубрику `solution` — это решение домашней работы.
 * `task_solution` (решения задач урока) не трогаем: подсунуть разбор урока
 * вместо разбора ДЗ хуже, чем не дать ничего.
 *
 * Провал разбора НЕ валит проверку: возвращаем `state: 'failed'`, работа
 * проверяется без этого материала. Ещё одна причина падать нам не нужна — за
 * всё время было восемь попыток проверки.
 */
async function loadMaterialText(
  admin: ReturnType<typeof createClient>,
  topicId: string | null,
  ai: { apiKey: string; baseUrl: string; send: HomeworkAiSend },
  spec: MaterialSpec,
  parsedMaterials: Map<string, { text: string; engine: ParseEngine }>,
): Promise<ReferenceResult> {
  if (!topicId) return NO_REFERENCE('missing')

  const { data: materials } = await admin
    .from('topic_material_items')
    .select('id, title, content, kind, storage_path, size_bytes, mime_type')
    .eq('topic_id', topicId)
    .eq('section', spec.section)
    // §234: эталон и рабочий лист — только из материалов ДЗ курса. У тренировки
    // те же рубрики (`solution`, `worksheet_homework`), и без фильтра в эталон
    // реального ДЗ попали бы решения задачника.
    .eq('track', 'ege')
    .order('position', { ascending: true })

  const rows = (materials ?? []) as Record<string, any>[]
  if (rows.length === 0) return NO_REFERENCE('missing')

  // Текстовые материалы, если они когда-нибудь появятся, — самый дешёвый путь.
  const textual = rows
    .filter(m => m.kind === 'text')
    .map(m => [m.title, m.content].filter(Boolean).join('\n'))
    .filter(Boolean)
    .join('\n\n')
    .trim()
  if (textual) {
    const block = truncateReference(textual, spec.limit)
    return { ...block, state: 'used', error: null, engine: null, cached: true }
  }

  const pdf = rows.find(m => m.storage_path && (m.mime_type === 'application/pdf'
    || String(m.storage_path).toLowerCase().endsWith('.pdf')))
  if (!pdf) return NO_REFERENCE('missing')

  // Reuse the full text of the same Storage file. Each rubric applies its own limit.
  const key = JSON.stringify([pdf.storage_path, Number(pdf.size_bytes ?? 0)])
  const alreadyParsed = parsedMaterials.get(key)
  if (alreadyParsed) {
    return { ...truncateReference(alreadyParsed.text, spec.limit), state: 'used', error: null, engine: alreadyParsed.engine, cached: true }
  }

  // 1. Кэш. Файл могли заменить, оставив ту же строку материала, — сверяем
  // путь и размер.
  const { data: cached } = await admin
    .from('topic_material_text_cache')
    .select('text, storage_path, size_bytes, engine')
    .eq('material_id', pdf.id)
    .maybeSingle()

  if (
    cached
    && cached.storage_path === pdf.storage_path
    && Number(cached.size_bytes ?? 0) === Number(pdf.size_bytes ?? 0)
  ) {
    const text = String(cached.text ?? '')
    const engine = cached.engine as ParseEngine
    if (text.trim() && engine) parsedMaterials.set(key, { text, engine })
    return { ...truncateReference(text, spec.limit), state: 'used', error: null, engine, cached: true }
  }

  if (Number(pdf.size_bytes ?? 0) > MAX_REFERENCE_BYTES) {
    return NO_REFERENCE(
      'failed',
      `${capitalize(spec.label)} больше ${Math.round(MAX_REFERENCE_BYTES / 1024 / 1024)} МБ — не разбирали`,
    )
  }

  // 2. Файл из приватного бакета.
  let bytes: Uint8Array | null = null
  for (const bucket of MATERIAL_BUCKETS) {
    const { data } = await admin.storage.from(bucket).download(pdf.storage_path)
    if (data) { bytes = new Uint8Array(await data.arrayBuffer()); break }
  }
  if (!bytes) return NO_REFERENCE('failed', `Файл (${spec.label}) не скачался из хранилища`)

  // 3. Разбор: сначала бесплатный движок, платный — только если тот не смог.
  const dataUrl = `data:application/pdf;base64,${base64(bytes)}`
  const fileName = String(pdf.storage_path).split('/').pop() || spec.fallbackName
  let engine = nextEngine(null)
  // §149. Причины собираем по КАЖДОМУ движку, а не держим последнюю: пять
  // прогонов подряд (06–10.09) в last_error лежал только отказ платного
  // mistral-ocr по балансу, и что случилось с бесплатным cloudflare-ai, который
  // шёл первым, узнать было неоткуда.
  const reasons: string[] = []
  let retryReason: HomeworkAiRetryReason = null

  while (engine) {
    try {
      const parsed = await parsePdf({ ...ai, parseModel: parseModelOf() }, { dataUrl, fileName, engine }, { send: ai.send, purpose: spec.purpose, retryReason })
      if (parsed.text && isParseUsable(parsed.text, parsed.pages)) {
        parsedMaterials.set(key, { text: parsed.text, engine })
        await admin.from('topic_material_text_cache').upsert({
          material_id: pdf.id,
          storage_path: pdf.storage_path,
          size_bytes: pdf.size_bytes ?? null,
          engine,
          text: parsed.text,
          chars: parsed.text.length,
          created_at: new Date().toISOString(),
        })
        const block = truncateReference(parsed.text, spec.limit)
        return { ...block, state: 'used', error: null, engine, cached: false }
      }
      // Молча принятый мусор — единственный способ этой работой сделать хуже,
      // чем было: каша легла бы в кэш как эталон, и модель валила бы ученика
      // за расхождение с ней.
      // «Мало» без числа неотличимо от «пусто» — даём символы и страницы.
      reasons.push(tooLittleTextReason(engine, parsed.text, parsed.pages))
      retryReason = 'pdf_text_unusable'
    } catch (err) {
      reasons.push(`движок ${engine}: ${err instanceof Error ? err.message : String(err)}`)
      retryReason = 'pdf_parser_error'
    }
    engine = nextEngine(engine)
  }

  return NO_REFERENCE('failed', describeParseFailure(reasons, spec.label))
}

function capitalize(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text
}

/**
 * Промпт. Три вещи в нём важнее формулировок:
 *  — модель сначала решает задачу САМА и только потом сверяет. Иначе она
 *    соглашается с ходом ученика и подтверждает его же ошибку;
 *  — координаты просим долями страницы и повторяем это дважды, потому что
 *    пиксели — самый частый способ промахнуться мимо строки;
 *  — с v17 (§180) модель отдаёт ТАБЛИЦУ по заданиям, а балл считает код
 *    (`findings.ts`): свободное число модели не следовало из её же разбора;
 *  — §260: у работы с критериями учителя в строках ещё и баллы по критериям,
 *    а в корне — таблица перевода и максимум ИЗ КРИТЕРИЕВ. Сумму и оценку
 *    считает код со сверкой (`points.ts`); без критериев промпт прежний.
 */
function buildPrompt(ctx: {
  title: string
  instructions: string
  /** Рабочий лист ДЗ, распознанный текст; пусто — условия нет (§149.1). */
  worksheetText: string
  worksheetTruncated: boolean
  solutionText: string
  /** Эталон показан не целиком — модель обязана знать об этом. */
  referenceTruncated: boolean
  /** §240. Ответы и критерии оценивания; пусто — блока нет. */
  criteriaText?: string
  criteriaTruncated?: boolean
  /** §260. Критерии дошли — просим баллы по заданиям и таблицу перевода. */
  criteriaPoints?: boolean
  gradeScale: string | null
  pageCount: number
  photoNumbers: string[]
}, compact = false): string {
  const scale = ctx.gradeScale === 'five'
    ? 'Оценка по пятибалльной шкале: целое число от 2 до 5.'
    : ctx.gradeScale === 'hundred'
      ? 'Оценка по стобалльной шкале: целое число от 0 до 100.'
      : 'Шкала оценки не задана — предложи балл от 0 до 100.'

  return [
    compact ? '' : 'Ты опытный учитель физики и математики. Проверяешь рукописную работу ученика по фотографиям и сканам.',
    '',
    `ЗАДАНИЕ: ${ctx.title}`,
    ctx.instructions && (ctx.worksheetTruncated || ctx.instructions.trim() !== ctx.worksheetText.trim())
      ? `УСЛОВИЕ: ${ctx.instructions}` : '',
    // §149.1. Порядок: условие → решение → работа. Рабочий лист идёт первым,
    // чтобы модель знала состав заданий и что в каждом требуется, ДО того как
    // увидит эталон и работу. Без листа — честно сказать, а не додумывать.
    ctx.worksheetText
      ? worksheetPromptBlock({ text: ctx.worksheetText, truncated: ctx.worksheetTruncated })
      : (ctx.instructions
        ? ''
        : 'УСЛОВИЯ ДЗ НЕТ: состав заданий восстанавливай по авторскому решению и работе ученика; не считай задание ответным, если этого не видно из решения.'),
    '',
    ctx.solutionText
      ? referencePromptBlock({ text: ctx.solutionText, truncated: ctx.referenceTruncated })
      : 'АВТОРСКОГО РЕШЕНИЯ НЕТ: сверять не с чем, оценивай по существу и не завышай уверенность.',
    '',
    // §240. Критерии — отдельным блоком после эталона; у обычного ДЗ пусто.
    criteriaPromptBlock({ text: ctx.criteriaText ?? '', truncated: !!ctx.criteriaTruncated }),
    'ПОРЯДОК РАБОТЫ:',
    '1. Сначала реши задачу сам, не подглядывая в ход ученика.',
    '2. Потом прочитай работу ученика и сравни со своим решением.',
    // Ради этой строки всё и затевалось: без неё модель считает эталоном
    // СВОЁ решение и снижает балл за любое расхождение с ним.
    ctx.solutionText
      ? '3. Если твой ответ расходится с авторским решением — прав автор, а не ты. Считай своё решение ошибочным и перепроверь.'
      : '',
    // §180. Сначала таблица по заданиям, потом находки только по неверным.
    // Прежний шаг «отметь удачные ходы» убран: он и породил поток praise —
    // 39 % находок в выгрузке 15.09, по одной похвале на каждую верную задачу.
    ctx.photoNumbers.length
      ? `4. Составь ТАБЛИЦУ ПО ЗАДАНИЯМ. Проверь только номера ${ctx.photoNumbers.join(', ')} и верни ровно по одной строке на каждый номер. Используй точные номера в поле no. Перед каждой страницей указан номер задания. Несколько страниц с одним номером относятся к одному решению. В строке укажи номер, вердикт, прочитанный ответ, ожидаемый ответ и короткую заметку.`
      : '4. Составь ТАБЛИЦУ ПО ЗАДАНИЯМ — по одной строке на каждое задание работы. Список заданий бери из условия (рабочего листа); если условия нет — из того, что нашёл в работе. В строке: номер, вердикт, ответ ученика КАК ТЫ ЕГО ПРОЧИТАЛ, ожидаемый ответ (по эталону или своему решению), короткая заметка.',
    '5. Находки — ТОЛЬКО по строкам таблицы с вердиктом wrong или partial: не больше одной на задание, с рамкой ровно на месте ошибки. По верным заданиям находок не пиши.',
    '',
    `Тебе передано страниц: ${ctx.pageCount}. Перед каждой идёт строка «Страница #N: имя». Многостраничный PDF разложен на страницы, у каждой свой номер.`,
    '',
    ...(compact ? compactGradeFormat(Boolean(ctx.criteriaPoints)) : [
    'ОТВЕТЬ СТРОГО ОДНИМ JSON-объектом, без пояснений и без markdown:',
    '{',
    '  "readable": true,',
    '  "summary": "разбор для учителя на русском: что верно, что нет, на что обратить внимание",',
    '  "tasks": [',
    ...(ctx.criteriaPoints
      ? [
        '    {"no": "3", "verdict": "wrong", "points": 0, "max_points": 1, "student_answer": "0,82", "expected_answer": "0,78", "note": "потерян знак при переносе"},',
        `    ${CRITERIA_JSON_EXAMPLE.task}`,
        '  ],',
        `  ${CRITERIA_JSON_EXAMPLE.root}`,
      ]
      : [
        '    {"no": "3", "verdict": "wrong", "student_answer": "0,82", "expected_answer": "0,78", "note": "потерян знак при переносе"},',
        '    {"no": "4", "verdict": "correct", "student_answer": "12", "expected_answer": "12", "note": ""}',
        '  ],',
        '  "suggested_score": 4,',
      ]),
    '  "confidence": "high",',
    '  "findings": [',
    '    {"task": "3", "page_index": 1, "rect": {"x": 0.12, "y": 0.34, "w": 0.4, "h": 0.06},',
    '     "category": "calc", "text": "Здесь потерян знак минус при переносе"}',
    '  ]',
    '}',
    ]),
    '',
    'ПРАВИЛА:',
    `- ${scale}`,
    '- verdict: "correct" — верный результат и верный ход (или верный ответ там, где условие требует только ответа); "partial" — ответ верный, но ход с изъяном или его нет там, где условие требует развёрнутого решения, либо верный ход с арифметическим сбоем в конце; "wrong" — неверный результат или неверный ход; "unchecked" — сверить нельзя (не прочитать, страницы нет, проверить не по чему).',
    // §180. Балл из таблицы считает код; своё число модель может написать для
    // самопроверки, но в базу оно не идёт. Правило названо в промпте, чтобы
    // модель заполняла таблицу, понимая, во что она превращается.
    // §260. С критериями балл — сумма баллов по ним, оценка — по их таблице.
    ...(ctx.criteriaPoints
      ? CRITERIA_POINTS_RULES
      : ['- БАЛЛ считает система по таблице: (correct + 0,5·partial) / (все задания, кроме unchecked). По стобалльной — в процентах; по пятибалльной — 5 от 90 %, 4 от 70 %, 3 от 50 %, иначе 2. Своё suggested_score напиши для самопроверки — оно будет пересчитано по таблице.']),
    '- Совпавший ответ исключает замечание о неверном числе. Ошибка в обязательном обосновании или схеме при совпавшем ответе остаётся ошибкой решения. Никогда не пиши «должно быть X, а не X» для одинаковых значений.',
    // §189. Обратное направление того же правила. В живой таблице стояло
    // «student_answer 12, expected_answer 30, note: ответ неверен: должно быть
    // 30» — и вердикт correct. Система теперь такую строку понижает сама, но
    // сказать об этом модели дешевле, чем править за ней.
    '- И наоборот: если ответ ученика НЕ совпадает с ожидаемым, вердикт НЕ может быть correct — это wrong (или partial, если ход верен, а сбой арифметический). Система сверяет эти два поля числами и вердикт correct с разошедшимися ответами понижает сама.',
    '- Задание с верным результатом и верным ходом — "correct" ПОЛНОСТЬЮ, даже если запись неаккуратна.',
    '- Замечания по оформлению (category "format") на вердикт НЕ влияют: это советы. Вердикт снижают только неверный результат и неверный ход.',
    // §149. Правило «нет хода решения — ноль» модель выдумала сама: разборы
    // 10.09 на 0 и 3 балла («все задания засчитаны как неверные из-за
    // отсутствия хода решения», «нет решения, только ответы») — при том, что в
    // рабочем листе ученик по условию и пишет только ответы. Ограничитель
    // обязателен: полный балл вслепую за верный ответ без выкладок там, где
    // условие требует развёрнутого решения (вторая часть ЕГЭ), — ошибка того
    // же сорта, что и ноль вслепую.
    '- Смотри на условие и критерии. Если требуется только ответ, верный ответ засчитывается "correct". Если требуется решение или вывод, оцени доказательную связь между исходными законами и результатом. Одна конечная формула или подстановка в неё без требуемого обоснования — missing_derivation. Верного хода может быть достаточно в одной-двух строках.',
    '- В физике отдельно проверь обязательный рисунок или схему сил. Если ученик использует рисунок в выводе, проверь его как часть вывода. Проверь тело, действующие на него силы, их подписи, направления, оси и связь с уравнениями. Ошибки в направлениях, силы на другом теле и проекции, принятые за отдельные силы, относятся к incorrect_force_diagram. Отсутствие требуемой схемы — missing_force_diagram. Принимай эквивалентные рисунки и обозначения. Нечитаемую стрелку пометь для ручной сверки. За отсутствие необязательной схемы балл не снижай.',
    '- При missing_derivation, missing_force_diagram или incorrect_force_diagram укажи код в tasks.reasoning_issue (в компактном формате последним элементом строки) и конкретику в note. Для верного результата с таким недочётом без явных критериев ставь "partial". При явных критериях ставь ровно предусмотренные ими баллы, в том числе ноль при требовании вывести формулу. Замечание к рисунку или выводу отмечай как "logic". Для других ошибок поле reasoning_issue не добавляй.',
    '- Если все задания верны — findings пустой, summary: «Все верно» и одна-две фразы по делу. Похвалу отдельными находками не пиши.',
    `- Похвала ("praise") — не больше ${MAX_PRAISE_FINDINGS} на работу и только если есть хотя бы одна ошибка. Замечаний по оформлению ("format") — не больше ${MAX_FORMAT_FINDINGS}.`,
    '- Другой верный способ решения — не ошибка. Пришёл к верному результату верным рассуждением — "correct".',
    '- Не разобрал почерк — не ошибка: строке дай "unchecked", находку "comment" с текстом «проверьте вручную», понизь confidence.',
    // §149. Прогон 11.09 («Теория», балл 89 при справедливых 100): модель
    // прочитала рукописную «1» как «7» в задании с тремя вариантами, написала
    // «почерк читаем» и с высокой уверенностью засчитала ошибку. Это не предел
    // зрения, а отсутствие правила на случай конфликта прочитанного с эталоном.
    '- КОНФЛИКТ С ЭТАЛОНОМ: если прочитанный ответ ученика расходится с эталоном, но похож на него по написанию (1/7, 4/9, 0/6, 5/6, 3/8) или невозможен по условию (нет такого варианта, не та размерность) — это вероятная ошибка РАСПОЗНАВАНИЯ, а не ученика. Ошибку не засчитывай ("unchecked" или "correct"), понизь confidence и напиши в заметке «проверьте вручную».',
    '- В спорном случае решай в пользу ученика: твой разбор — предложение, вердикт всё равно ставит преподаватель.',
    '- confidence: "high" — работа читается уверенно и решение однозначно; "medium" — есть сомнения; "low" — почерк плохо разбирается или задание непонятно.',
    // §149. Без эталона модель всё равно ставила балл — и ставила ноль: пять
    // прогонов 06–10.09 с reference_state='failed' дали 50, 3, 83, 0, 0. Ноль,
    // выставленный вслепую, для преподавателя хуже отсутствия балла: он
    // выглядит как результат проверки. Честный выход — не занижать, а сказать.
    ctx.solutionText
      ? ''
      : '- Авторского решения нет: не считай ответ неверным лишь потому, что не с чем сверить. Засчитывай то, что проверил сам. Если ответ проверить нельзя — строке "unchecked", не "wrong"; confidence "low"; в summary прямо перечисли, какие задания остались не сверены.',
    '- Если работу невозможно прочитать: "readable": false, "tasks": [], "findings": [], "confidence": "low".',
    '- task в находке — номер строки таблицы (поле "no"), к которой она относится.',
    '- page_index — номер страницы из строки «Страница #N», начиная с 1.',
    '- КООРДИНАТЫ — ДОЛИ СТРАНИЦЫ ОТ 0 ДО 1, начало отсчёта в левом верхнем углу. Не пиксели.',
    '- Координаты считай относительно ТОЙ страницы, на которую ставишь рамку, а не всей работы.',
    '- x + w не больше 1, y + h не больше 1. Рамка должна плотно охватывать нужные строки, а не всю страницу.',
    `- Не больше ${MAX_FINDINGS} находок. Лучше меньше, но по делу.`,
    '- category: "calc" — арифметика и знаки, "logic" — неверный ход решения, "format" — оформление и единицы измерения, "praise" — удачный ход, "comment" — всё остальное (в том числе «не разобрать»).',
    '- text — по-русски, обращение к ученику на «ты», одно-два предложения, без общих слов.',
    ...INTEGRITY_PROMPT,
  ].filter(Boolean).join('\n')
}

/** Ответ OpenAI-совместимого API. Запасные ветки — на случай другого поставщика. */
function extractText(payload: unknown): string {
  const p = payload as Record<string, any> | null
  const message = p?.choices?.[0]?.message
  if (typeof message?.content === 'string' && message.content.trim()) return message.content.trim()
  if (Array.isArray(message?.content)) {
    const joined = message.content.map((x: Record<string, any>) => x?.text ?? '').join('').trim()
    if (joined) return joined
  }
  const alt = p?.candidates?.[0]?.content?.parts?.[0]?.text ?? p?.text
  return typeof alt === 'string' ? alt.trim() : ''
}

/** Модель иногда оборачивает JSON в ```json — вытаскиваем объект по скобкам. */
function parseJson(text: string): Record<string, any> | null {
  const direct = tryParse(text)
  if (direct) return direct
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  return tryParse(text.slice(start, end + 1))
}

function tryParse(text: string): Record<string, any> | null {
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null
  } catch {
    return null
  }
}

function clamp01(value: unknown): number | null {
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.min(1, Math.max(0, n))
}

function numberOrNull(value: unknown): number | null {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function providerOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname.replace(/^api\./, '')
  } catch {
    return 'unknown'
  }
}

function retryDelay(value: string | null): number {
  if (!value?.trim()) return 2_000
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000)
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : 2_000
}

function guessMime(file: { storage_path: string; file_name: string | null }): string {
  const name = (file.file_name ?? file.storage_path).toLowerCase()
  if (name.endsWith('.pdf')) return 'application/pdf'
  if (name.endsWith('.png')) return 'image/png'
  if (name.endsWith('.webp')) return 'image/webp'
  if (name.endsWith('.heic')) return 'image/heic'
  if (name.endsWith('.heif')) return 'image/heif'
  return 'image/jpeg'
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  })
}

/**
 * Отказ отдаём кодом 200, когда задача уже создана: supabase-js превращает
 * не-2xx в FunctionsHttpError без тела, и панель показала бы «Edge Function
 * returned a non-2xx status code» вместо настоящей причины. Причина при этом
 * лежит и в job.last_error — панель читает именно её.
 */
function fail(status: number, message: string, jobId?: string | null): Response {
  return json({ error: message, job_id: jobId ?? null }, jobId ? 200 : status)
}
