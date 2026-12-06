import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  MoreHorizontal,
  Plus,
  Save,
  Sparkles,
  Trash2,
} from 'lucide-react'
import {
  FINDING_UNION_LABEL,
  aiTasksOf,
  criteriaMismatchReason,
  isPartialCheck,
  partialCheckReason,
  referenceNotice,
  shouldShowScore,
  summarizeTasks,
  taskNoOfFinding,
  worksheetNotice,
  aiErrorMessage,
  type AiFindingRow,
  type AiJobRow,
  type AiTaskRow,
} from '@/lib/aiHomeworkCheck'
import {
  REVIEW_TASK_VERDICTS,
  REVIEW_TASK_VERDICT_LABEL,
  aiCheckIsNewerThanTable,
  pointsText,
  reviewCriteriaGrade,
  taskPointsText,
  filterReviewTasks,
  reviewTasksScore,
  summarizeReviewTasks,
  toggleReviewTaskFilter,
  type ReviewTaskFilter,
  type ReviewTaskPatch,
  type ReviewTaskRow,
  type ReviewTaskVerdict,
  type ReviewTasksSummary,
} from '@/lib/homeworkReviewTasks'
import {
  VERDICT_CONFLICT_LABEL,
  answerView,
  answersDiverge,
  noteTaskKey,
  notesOfTask,
  orphanNotes,
  pendingFindings,
  reviewRowTone,
  uncheckedIds,
  verdictConflictsWithNotes,
  type ReviewNote,
} from '@/lib/reviewNotes'
import type { ReviewTasksSaveState } from '@/hooks/useHomeworkReviewTasks'
import type { GradeScale } from '@/lib/topicHomework'
import { plural } from '@/lib/plural'
import { acceptSuggestionPatch, classifyRow, triageRank, type RowTriage, type TriageReason, type TriageSuggestion } from '@/lib/reviewTriage'
import { HintNote } from '@/components/shared/HintNote'
import { cn } from '@/utils/cn'
import { MARK_OF_REVIEW_VERDICT, VerdictMark, type VerdictMarkState } from '@/components/ui/VerdictMark'
import { CriteriaPointsHeader, PointsStepper } from './CriteriaPoints'

/**
 * Значок и цвет вердикта строки. Цвет тут несёт смысл, а не украшает: по
 * столбцу надо пробегать глазами, не читая слов.
 *
 * §209. Слово рядом со значком в строке больше не печатается: восемь
 * одинаковых «верно» подряд — колонна шума, а значок читается быстрее. Слова
 * остались там, где выбирают, — в списке вердиктов и в подсказке под знаком
 * вопроса, так что неразличающий цвет человек их по-прежнему получает.
 */
const VERDICT_STYLE: Record<ReviewTaskVerdict, { mark: VerdictMarkState; className: string }> = {
  /*
   * §225. Значки — метки состояния дизайн-системы v2 (`VerdictMark`): у
   * каждого вердикта своя форма (галка в круге, крест, полукруг, «?»
   * пунктиром, пустой круг) и свой цвет, в печати остаётся форма.
   *
   * §214 требовал, чтобы «не решено» отличалось от «не сверено» на глаз, а не
   * по подписи. Так и осталось, только наоборот по цвету, как в макете: «не
   * сверено» — синий пунктир с вопросом (ждёт человека), «не решено» — пустой
   * серый круг (решения нет).
   */
  correct: { mark: MARK_OF_REVIEW_VERDICT.correct, className: 'text-verdict-ok-ink bg-verdict-ok-tint border-transparent' },
  wrong: { mark: MARK_OF_REVIEW_VERDICT.wrong, className: 'text-verdict-bad-ink bg-verdict-bad-tint border-transparent' },
  partial: { mark: MARK_OF_REVIEW_VERDICT.partial, className: 'text-verdict-part-ink bg-verdict-part-tint border-transparent' },
  unchecked: { mark: MARK_OF_REVIEW_VERDICT.unchecked, className: 'text-verdict-unk-ink bg-verdict-unk-tint border-transparent' },
  unsolved: { mark: MARK_OF_REVIEW_VERDICT.unsolved, className: 'text-verdict-none-ink bg-verdict-none-tint border-transparent' },
}

/** §209. Одна клавиша — один вердикт. Мнемоника названа в подсказке. */
const VERDICT_KEYS: Record<string, ReviewTaskVerdict> = {
  '1': 'correct',
  '2': 'wrong',
  '3': 'partial',
  '4': 'unchecked',
  // §214. Пятая в тот же ряд: порядок клавиш повторяет порядок в списке.
  '5': 'unsolved',
}

const NO_ROWS: ReviewTaskRow[] = []
const NO_NOTES: ReviewNote[] = []
const NO_FINDINGS: AiFindingRow[] = []
const NO_IDS: readonly string[] = []

/**
 * §207. Пояснения, которые раньше стояли на экране абзацами. Тексты верные,
 * поэтому не выброшены, — но читают их один раз, а место они занимали всегда.
 *
 * §209. Абзац про правую колонку убран: колонки больше нет. Вместо него —
 * список клавиш: самое сильное ускорение для того, кто проверяет каждый день,
 * бесполезно, пока о нём не сказано.
 */
const TABLE_HINTS = [
  'Счётчики сверху — фильтры: «неверно» оставляет в списке только неверные, повторное нажатие или «все» возвращает остальные.',
  'Клик по заданию раскрывает его: эталон, замечания, предложение ИИ и вердикт. Рамка на фото подписана тем же номером и окрашена вердиктом; пунктир — «не сверено».',
  'Замечание — это рамка на работе. «+ Замечание» у выбранного задания включает рисование: обведите место, выберите тип, напишите текст. Текст правится кликом по нему, «стр. N» ведёт к рамке.',
  'Клавиши: ↑ ↓ — по заданиям, 1 верно, 2 неверно, 3 частично, 4 не сверено, 5 не решено, Enter — новое замечание, Esc — выйти.',
  'ИИ может ошибиться в чтении почерка и в самом решении. Таблицу выше вы правите, и ученик увидит именно её — вместе с вашим вердиктом.',
]

/**
 * Таблица проверки работы — бывшая «панель ИИ» (§186), с §199 это уже не
 * черновик, а результат.
 *
 * Что здесь главное: таблица по заданиям — СВОЯ, `topic_homework_review_tasks`,
 * а не `topic_homework_ai_jobs.tasks`. Слепок модели неприкосновенен (по нему
 * сравнивают версии проверки и считают выдумки), поэтому таблица преподавателя
 * рождается его копией и дальше живёт сама.
 *
 * §209. Единственная сущность на экране — задание. У него номер, ответ, статус
 * и замечания; замечание — рамка на работе, привязанная к заданию. Отдельного
 * списка «Комментарии» больше нет: он был второй жизнью тех же данных, и
 * из-за него экран читался как два документа.
 *
 * Чего здесь больше нет:
 * — списка находок ИИ (§199) и правой колонки «Комментарии» (§209);
 * — блока «Резюме ИИ» со вторым рядом счётчиков (§207);
 * — кнопки «Перенести рамки» (§209): её роль взяли «взять» у каждой находки.
 *   Молча тащить находки в разбор нельзя — именно от этого мусора владелец и
 *   просил избавиться, а выбрасывать их совсем тоже нельзя: модель часто
 *   права, и работа по их получению уже оплачена.
 *
 * Ученик этой панели не видит никогда: RLS отдаёт `topic_homework_ai_*` только
 * персоналу курса. Свои строки таблицы он видит после вердикта — отдельным
 * блоком (`ReviewTaskList`).
 */
export function ReviewTaskTable({
  job,
  findings = NO_FINDINGS,
  running,
  error,
  onRun,
  duplicateFrames = 0,
  onRemoveDuplicates,
  onUseText,
  tasks,
  gradeScale,
  saveState = 'idle',
  onAddTask,
  onSeedTasks,
  onRefillFromAi,
  onPatchTask,
  onRemoveTask,
  notes = NO_NOTES,
  activeNoteId = null,
  dismissedFindings = NO_IDS,
  takenFindingIds = NO_IDS,
  onStartNote,
  onFocusNote,
  onDeleteNote,
  onEditNote,
  onTakeFinding,
  onSkipFinding,
  onBulkVerdict,
  onShowReference,
  triage = false,
  criteriaRecheck = false,
}: {
  job: AiJobRow | null
  findings?: AiFindingRow[]
  running: boolean
  error: string | null
  onRun: () => void
  /** §207. Сколько на работе точных повторов рамок; 0 — кнопки нет. */
  duplicateFrames?: number
  /** §207. Убрать повторы. Возвращает, сколько рамок убрано. */
  onRemoveDuplicates?: () => Promise<number>
  /** Подставляет текст разбора в поле комментария вердикта. */
  onUseText?: (text: string) => void
  /** Строки таблицы преподавателя. Пусто — показываем слепок ИИ для чтения. */
  tasks?: ReviewTaskRow[]
  /** Шкала курса — из неё считается балл по таблице. */
  gradeScale?: GradeScale | null
  saveState?: ReviewTasksSaveState
  onAddTask?: () => Promise<boolean> | void
  /** Забрать таблицу ИИ себе, когда сама она почему-то не забралась. */
  onSeedTasks?: () => Promise<boolean> | void
  /** §207. Заменить таблицу строками свежей проверки ИИ. */
  onRefillFromAi?: () => Promise<boolean> | void
  onPatchTask?: (id: string, patch: ReviewTaskPatch) => Promise<boolean> | void
  onRemoveTask?: (id: string) => Promise<boolean> | void
  /** §209. Замечания-рамки, как их видит аннотатор. */
  notes?: readonly ReviewNote[]
  /** §209. Рамка, выделенная кликом на работе, — её строка подсвечена. */
  activeNoteId?: string | null
  /** §209. Находки, по которым нажали «мимо». */
  dismissedFindings?: readonly string[]
  /** §209. Находки, уже ставшие замечаниями. */
  takenFindingIds?: readonly string[]
  /** §209. Включить рисование рамки под замечание к заданию. */
  onStartNote?: (taskNo: string) => void
  onFocusNote?: (id: string) => void
  onDeleteNote?: (id: string) => Promise<boolean> | void
  onEditNote?: (id: string, text: string) => Promise<boolean> | void
  onTakeFinding?: (finding: AiFindingRow) => Promise<boolean> | void
  onSkipFinding?: (finding: AiFindingRow) => Promise<boolean> | void
  /** §209. «Все не сверенные — верные». */
  onBulkVerdict?: (ids: string[], verdict: ReviewTaskVerdict) => Promise<boolean> | void
  /**
   * §226. Эталон не разбит по заданиям — авторское решение целиком лежит
   * отдельным сворачиваемым блоком колонки. Ссылка из выбранного задания
   * раскрывает его и докручивает до него.
   */
  onShowReference?: () => void
  /**
   * §238. «Светофор»: жёлтые задания сверху, зелёные («ИИ: верно, ответ
   * совпал с эталоном») свёрнуты. Включает экран проверки; без таблицы ИИ
   * (старые проверки, ручная таблица) список остаётся прежним.
   */
  triage?: boolean
  /**
   * §260. У работы есть «Ответы и критерии» (проверочная, контрольная): если
   * последняя проверка ИИ была без баллов по критериям (старее §260), кнопка
   * повторного прогона называется «Перепроверить по критериям».
   */
  criteriaRecheck?: boolean
}) {
  const [deduping, setDeduping] = useState(false)
  const [applyError, setApplyError] = useState<string | null>(null)

  const aiTasks = aiTasksOf(job)
  const aiSummary = aiTasks ? summarizeTasks(aiTasks) : null
  const rows = tasks ?? NO_ROWS
  const editable = rows.length > 0 && onPatchTask != null
  const tableScore = useMemo(() => reviewTasksScore(rows, gradeScale ?? null), [rows, gradeScale])
  /**
   * §260. Баллы по критериям: своя таблица — с правками ±, слепок ИИ — как
   * есть. null — баллов нет (обычное ДЗ, проверка старее §260): вид прежний.
   */
  const criteria = useMemo(
    () => (rows.length > 0
      ? reviewCriteriaGrade(rows, job, gradeScale ?? null)
      : aiTasks ? reviewCriteriaGrade(aiTasks, job, gradeScale ?? null) : null),
    [aiTasks, gradeScale, job, rows],
  )
  /**
   * Сводка и балл считаются по ТОМУ, что блок показывает. Своя таблица —
   * пересчёт по той же формуле, что у ИИ (§180). Слепок ИИ — его собственный
   * балл и его же правило молчания (`shouldShowScore`).
   */
  // §214. У слепка модели пятого вердикта нет и быть не может, поэтому в
  // режиме «показываем ИИ» счётчик «не решено» стоит нулём — и кнопка с нулём
  // выключена ровно тем же правилом, что и остальные.
  const summary: ReviewTasksSummary | null = rows.length > 0
    ? summarizeReviewTasks(rows)
    : (aiSummary ? { ...aiSummary, unsolved: 0 } : null)
  const sectionScore = criteria
    ? criteria.score
    : rows.length > 0
      ? tableScore.score
      : (job && shouldShowScore(job) ? job.suggested_score : null)
  const partial = isPartialCheck(job)
  const partialReason = partial ? partialCheckReason(job?.summary) : null

  const done = job?.status === 'done'
  const failed = job?.status === 'failed'
  const shownError = error ?? (failed ? aiErrorMessage(job?.last_error) : null)
  const stale = aiCheckIsNewerThanTable(job, rows)

  /**
   * §209. Замечания одной строки: рамки, привязанные к её номеру, плюс старое
   * поле `note` — как замечание без места. Легаси не выбрасываем: у сотен
   * проверенных работ это единственный текст, который видел ученик.
   */
  const notesByTask = useCallback((row: ReviewTaskRow): ReviewNote[] => {
    const own = notesOfTask(notes, row.no)
    const legacy = String(row.note ?? '').trim()
    if (!legacy) return own
    return [
      ...own,
      { id: `legacy:${row.id}`, taskNo: row.no, text: legacy, page: null, type: null, categoryLabel: 'Заметка', legacy: true },
    ]
  }, [notes])

  /** §209. Предложения ИИ, ещё не принятые и не отклонённые. */
  const suggestions = useMemo(
    () => pendingFindings(findings, takenFindingIds, dismissedFindings),
    [dismissedFindings, findings, takenFindingIds],
  )

  const hints = useMemo(() => {
    const out = [...TABLE_HINTS]
    const dropped = job?.dropped_findings ?? 0
    // §180. Сколько находок код отбросил как самопротиворечивые. Это мера
    // качества модели — наше измерение, не рабочая информация преподавателя.
    if (dropped > 0) {
      out.push(
        `ИИ отбросил ${dropped} ${plural(dropped, 'находку', 'находки', 'находок')} как противоречивые.`,
      )
    }
    return out
  }, [job?.dropped_findings])

  async function removeDuplicates() {
    if (!onRemoveDuplicates) return
    setDeduping(true)
    setApplyError(null)
    try {
      await onRemoveDuplicates()
    } catch (e: any) {
      setApplyError(e?.message ?? 'Не удалось убрать повторы')
    } finally {
      setDeduping(false)
    }
  }

  return (
    <div
      // Имя проверки в тестах и сценах харнесса оставлено прежним намеренно:
      // сцены §186 и соседние карточки на него ссылаются.
      data-testid="ai-check-panel"
      // §226. Без фиолетовой рамки вокруг: это не отдельный объект, а сама
      // колонка проверки (принцип «карточка — только для отдельного объекта»).
      className="flex flex-col"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium uppercase tracking-[0.03em] text-graphite-500">
          Задания{rows.length > 0 ? ` · ${rows.length}` : aiTasks ? ` · ${aiTasks.length}` : ''}
          <HintNote label="Как читать эту таблицу" testId="ai-check-hint" lines={hints} />
        </span>
        <SaveMark state={saveState} />
      </div>

      {running && (
        <p className="mt-2 text-xs text-graphite-500">
          ИИ читает работу и решает задачу сам — это занимает до минуты.
        </p>
      )}

      {shownError && (
        <p data-testid="ai-check-error" className="mt-2 flex items-start gap-1.5 text-xs text-red-700">
          <AlertTriangle size={12} className="mt-0.5 shrink-0" />
          {shownError}
        </p>
      )}

      {/*
        §207. Таблица собрана из проверки, которая старее последней. Молчать
        нельзя — преподаватель сдаст работу по позапрошлому разбору; но и
        заменить сами мы не имеем права: в таблице его правки.
      */}
      {stale && onRefillFromAi && (
        <StaleTableNotice onRefill={onRefillFromAi} />
      )}

      {criteria && (rows.length > 0 || done) && (
        <div className="mt-2">
          <CriteriaPointsHeader grade={criteria} scale={gradeScale ?? null} mismatchReason={criteriaMismatchReason(job)} />
        </div>
      )}

      {(rows.length > 0 || done) && (
        <TaskSection
          rows={rows}
          aiTasks={aiTasks}
          editable={editable}
          summary={summary}
          score={sectionScore}
          notesOf={notesByTask}
          allNotes={notes}
          activeNoteId={activeNoteId}
          suggestions={suggestions}
          onAddTask={onAddTask}
          onSeedTasks={onSeedTasks}
          onPatchTask={onPatchTask}
          onRemoveTask={onRemoveTask}
          onStartNote={onStartNote}
          onFocusNote={onFocusNote}
          onDeleteNote={onDeleteNote}
          onEditNote={onEditNote}
          onTakeFinding={onTakeFinding}
          onSkipFinding={onSkipFinding}
          onBulkVerdict={onBulkVerdict}
          onShowReference={onShowReference}
          triage={triage}
        />
      )}

      {/*
        §226. Всё, что про саму ИИ-проверку, — одним тихим блоком под списком:
        «Проверить заново», предложенный балл, подстановка разбора, уборка
        повторов, предупреждения об эталоне. Главное на экране — задания и
        вердикты, ИИ им только помогает.
      */}
      <div
        data-testid="ai-check-block"
        className="mt-4 space-y-2 border-t border-graphite-200 pt-3"
      >
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1 font-medium text-graphite-500">
            <Sparkles size={12} />
            ИИ-проверка
          </span>
          <button
            type="button"
            data-testid="ai-check-run"
            onClick={onRun}
            disabled={running}
            className="inline-flex items-center gap-1.5 rounded-full border border-graphite-300 bg-white px-2.5 py-1 text-xs font-medium text-graphite-800 transition-colors hover:border-primary-400 hover:text-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {running ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
            {running
              ? 'Проверяю…'
              : criteriaRecheck && done && job && !job.grading
                ? 'Перепроверить по критериям'
                : done || failed ? 'Проверить заново' : 'Проверить с ИИ'}
          </button>
          {done && job && (
            shouldShowScore(job) ? (
              <span
                data-testid="ai-check-score"
                className="rounded-md bg-graphite-100 px-2 py-0.5 font-medium text-graphite-800"
              >
                Предлагает балл: {job.suggested_score}
                {/* §260. Откуда балл: сумма по критериям учителя. */}
                {job.grading && job.points_total != null && job.points_max != null
                  && ` · ${pointsText(job.points_total, job.points_max)} по критериям`}
              </span>
            ) : job.grading === 'criteria_mismatch' ? (
              // §260. Критерии не сошлись — подробности в шапке баллов.
              <span
                data-testid="ai-check-criteria-mismatch"
                className="rounded-md bg-verdict-part-tint px-2 py-0.5 font-medium text-verdict-part-ink"
              >
                Оценка не подставлена — критерии прочитаны не полностью
              </span>
            ) : partial ? (
              // §189. Вместо балла — причина его отсутствия.
              <span
                data-testid="ai-check-partial"
                className="rounded-md bg-verdict-part-tint px-2 py-0.5 font-medium text-verdict-part-ink"
              >
                Проверена не вся работа — балл не выводится
              </span>
            ) : (
              <span className="rounded-md bg-graphite-100 px-2 py-0.5 text-graphite-500">Балл не предлагается</span>
            )
          )}
          {/* §207. Разбор подставляется в комментарий сам при открытии
              работы; кнопка нужна ровно тогда, когда его стёрли. */}
          {done && job && onUseText && job.summary && (
            <button
              type="button"
              data-testid="ai-check-use-text"
              onClick={() => onUseText(job.summary ?? '')}
              title="Подставить разбор ИИ в поле комментария"
              className="rounded-md px-1.5 py-0.5 font-medium text-primary-700 transition-colors hover:bg-primary-50"
            >
              Вставить в комментарий
            </button>
          )}
        </div>

        {!running && !job && !shownError && rows.length === 0 && (
          <p className="text-xs text-graphite-500">
            ИИ прочитает работу, решит задачу сам и составит таблицу по заданиям — её вы
            дальше правите, и она станет результатом проверки. Решение остаётся за вами.
          </p>
        )}

        {done && job && (
          <>
            {job.integrity_assessment && <AiIntegrityNotice assessment={job.integrity_assessment} />}
            {job.readable === false && (
              <p className="rounded-lg bg-verdict-part-tint px-2.5 py-1.5 text-xs text-verdict-part-ink">
                ИИ не смог разобрать работу — балл не предлагается. Причина ниже.
              </p>
            )}

            {/* §135. Проверка без авторского эталона — другой уровень доверия. */}
            {referenceNotice(job) && (
              <p
                data-testid="ai-check-no-reference"
                className="rounded-lg bg-graphite-100 px-2.5 py-1.5 text-xs text-graphite-600"
              >
                {referenceNotice(job)}
              </p>
            )}

            {/* §149.1. То же для условия: без рабочего листа модель угадывала
                состав заданий по решению. */}
            {worksheetNotice(job) && (
              <p
                data-testid="ai-check-no-worksheet"
                className="rounded-lg bg-graphite-100 px-2.5 py-1.5 text-xs text-graphite-600"
              >
                {worksheetNotice(job)}
              </p>
            )}

            {partialReason && (
              <p
                data-testid="ai-check-partial-reason"
                className="whitespace-pre-wrap rounded-lg bg-verdict-part-tint px-2.5 py-1.5 text-xs leading-5 text-verdict-part-ink"
              >
                {partialReason}
              </p>
            )}

            {/*
              §207. Кнопку показываем только при точных совпадениях. Дубли,
              накопленные прежними переносами, пометки источника не имеют,
              отличить их от ручных нечем, а ручная рамка не восстанавливается.
              §209: сам перенос ушёл, но старые дубли в базе остались — пока
              есть что чистить, есть и кнопка.
            */}
            {duplicateFrames > 0 && onRemoveDuplicates && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="ai-check-dedupe-frames"
                  onClick={removeDuplicates}
                  disabled={deduping}
                  title="Убрать рамки-двойники: та же страница, тот же текст, то же место"
                  className="inline-flex items-center gap-1.5 rounded-full border border-graphite-300 bg-white px-2.5 py-1 text-xs font-medium text-graphite-700 transition-colors hover:border-red-300 hover:text-red-700 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {deduping ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
                  Убрать повторы ({duplicateFrames})
                </button>
              </div>
            )}

            {applyError && (
              <p className="text-xs text-red-700">{applyError}</p>
            )}
          </>
        )}
      </div>
    </div>
  )
}

const INTEGRITY_LEVEL_LABEL = {
  no_signals: 'Явных признаков списывания не найдено',
  review: 'Стоит сверить работу с заданием',
  visible_ai_signals: 'ИИ отметил возможные признаки списывания',
  insufficient: 'Недостаточно данных о самостоятельности',
} as const

const EVIDENCE_LABEL = {
  chat_interface: 'Интерфейс ИИ-чата',
  assistant_phrase: 'Реплика ИИ-ассистента',
  different_problem: 'Фрагмент решения другой задачи',
} as const

function AiIntegrityNotice({ assessment }: { assessment: NonNullable<AiJobRow['integrity_assessment']> }) {
  const label = INTEGRITY_LEVEL_LABEL[assessment.level]
  if (!label) return null
  return (
    <section data-testid="ai-integrity-assessment" aria-label="Самостоятельность работы"
      className={`rounded-lg px-2.5 py-2 text-xs ${assessment.evidence.length
        ? 'bg-verdict-part-tint text-verdict-part-ink' : 'bg-graphite-100 text-graphite-600'}`}>
      <p className="font-medium">{label}</p>
      {assessment.evidence.length > 0 && (
        <>
          <ul className="mt-1 list-disc space-y-1 pl-4">
            {assessment.evidence.map(item => (
              <li key={`${item.kind}:${item.fileName}:${item.page}:${item.quote}`} className="break-words">
                {EVIDENCE_LABEL[item.kind]} · {item.fileName} · стр. {item.page} · <q>{item.quote}</q>
              </li>
            ))}
          </ul>
          <p className="mt-1">Проверьте фрагмент вручную. Пометка не влияет на баллы.</p>
        </>
      )}
    </section>
  )
}

/**
 * §207. «Есть более свежая проверка ИИ» и замена таблицы.
 *
 * Подтверждение здесь не формальность: кнопка стирает правки преподавателя, а
 * их не восстановить.
 */
function StaleTableNotice({ onRefill }: { onRefill: () => Promise<boolean> | void }) {
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)

  return (
    <div
      data-testid="ai-check-stale"
      className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-graphite-50 px-2.5 py-1.5 text-xs text-graphite-700"
    >
      <span>Есть более свежая проверка ИИ</span>
      {asking ? (
        <>
          <span data-testid="ai-check-refill-warning" className="text-amber-800">
            Таблица будет заменена целиком, ваши правки пропадут.
          </span>
          <button
            type="button"
            data-testid="ai-check-refill-confirm"
            disabled={busy}
            onClick={async () => {
              setBusy(true)
              try { await onRefill() } finally { setBusy(false); setAsking(false) }
            }}
            className="rounded-md border border-amber-300 bg-amber-50 px-2 py-0.5 font-medium text-amber-900 disabled:opacity-60"
          >
            {busy ? 'Заполняю…' : 'Заменить'}
          </button>
          <button
            type="button"
            data-testid="ai-check-refill-cancel"
            onClick={() => setAsking(false)}
            className="rounded-md px-2 py-0.5 text-gray-500 hover:text-gray-800"
          >
            Отмена
          </button>
        </>
      ) : (
        <button
          type="button"
          data-testid="ai-check-refill"
          onClick={() => setAsking(true)}
          className="rounded-md border border-primary-200 bg-primary-50 px-2 py-0.5 font-medium text-primary-800 hover:border-primary-300"
        >
          Заполнить заново из неё
        </button>
      )}
    </div>
  )
}

/** «Сохранено» рядом с заголовком — по образцу `SubmissionReviewer`. */
function SaveMark({ state }: { state: ReviewTasksSaveState }) {
  if (state === 'idle') return null
  if (state === 'saving') {
    return (
      <span data-testid="review-tasks-save-state" className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-700">
        <Loader2 size={11} className="animate-spin" />
        Сохраняю
      </span>
    )
  }
  if (state === 'error') {
    return (
      <span data-testid="review-tasks-save-state" className="inline-flex items-center gap-1 text-[11px] font-medium text-red-700">
        <AlertTriangle size={11} />
        Не сохранено
      </span>
    )
  }
  return (
    <span data-testid="review-tasks-save-state" className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700">
      <Save size={11} />
      Сохранено
    </span>
  )
}
/** Подписи фильтров-счётчиков. Слово рядом с числом, как в макете. */
const FILTER_LABEL: Record<ReviewTaskFilter, string> = {
  ...REVIEW_TASK_VERDICT_LABEL,
  all: 'все',
}

/** Цвет числа в счётчике — тот же, что у значка вердикта в строке. */
const FILTER_TONE: Record<ReviewTaskVerdict, string> = {
  correct: 'text-verdict-ok-ink',
  wrong: 'text-verdict-bad-ink',
  partial: 'text-verdict-part-ink',
  unchecked: 'text-verdict-unk-ink',
  unsolved: 'text-verdict-none-ink',
}

/** §214. Пятый счётчик — в том же порядке, что клавиши и список вердиктов. */
const FILTER_KINDS: readonly ReviewTaskVerdict[] = REVIEW_TASK_VERDICTS

/**
 * §212. Счётчики стали фильтрами.
 *
 * До §212 та же строка была надписью — «верно 9 · неверно 3 · …», — и рядом с
 * ней жили две свёртки §207 (пачка верных, пачка одинаковых «не сверено»).
 * Двумя механиками решалась одна задача: убрать с глаз то, на что сейчас не
 * смотрят. Экран от этого читался как каша, а строка могла спрятаться прямо
 * под курсором — за это §207 и пришлось чинить отдельным «только что
 * тронутые остаются видны».
 *
 * Счётчик-кнопка делает ту же работу и вдобавок отвечает на прямой вопрос
 * «покажи только неверные», который свёртка задать не давала. Ноль —
 * выключено: кнопка, после которой список пуст, обманывает.
 */
function TaskFilters({
  summary,
  score,
  filter,
  onFilter,
}: {
  summary: ReviewTasksSummary
  score: number | null
  filter: ReviewTaskFilter
  onFilter: (next: ReviewTaskFilter) => void
}) {
  const chip = (kind: ReviewTaskFilter, count: number | null) => {
    const pressed = filter === kind
    return (
      <button
        key={kind}
        type="button"
        data-testid={`review-tasks-filter-${kind}`}
        data-kind={kind}
        aria-pressed={pressed}
        disabled={count === 0}
        onClick={() => onFilter(toggleReviewTaskFilter(filter, kind))}
        className={cn(
          'inline-flex items-baseline gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors',
          pressed
            ? 'border-primary-300 bg-primary-50 text-primary-800'
            : 'border-transparent bg-transparent text-graphite-500 hover:border-graphite-300',
          count === 0 && 'cursor-default opacity-40 hover:border-transparent',
        )}
      >
        {count != null && (
          <span className={cn('font-semibold tabular-nums', pressed ? 'text-primary-800' : FILTER_TONE[kind as ReviewTaskVerdict])}>
            {count}
          </span>
        )}
        {' '}
        {FILTER_LABEL[kind]}
      </button>
    )
  }

  return (
    <div
      data-testid="review-tasks-filters"
      className="-mx-1 mb-1 flex flex-wrap items-center gap-0.5"
    >
      {FILTER_KINDS.map(kind => chip(kind, summary[kind]))}
      {chip('all', null)}
      {score != null && (
        <span
          data-testid="ai-check-tasks-score"
          className="ml-auto inline-flex items-baseline gap-1 text-xs text-graphite-500"
        >
          → балл <b className="text-[13px] font-semibold tabular-nums text-graphite-900">{score}</b>
        </span>
      )}
    </div>
  )
}

/**
 * Блок «По заданиям» — единственный список экрана проверки (§209).
 *
 * Пока таблицы преподавателя нет, показывается слепок ИИ ТОЛЬКО для чтения:
 * править слепок нельзя (§180), а делать вид, что строк нет, — значит
 * заставить набирать их заново.
 */
function TaskSection({
  rows,
  aiTasks,
  editable,
  summary,
  score,
  notesOf,
  allNotes,
  activeNoteId,
  suggestions,
  onAddTask,
  onSeedTasks,
  onPatchTask,
  onRemoveTask,
  onStartNote,
  onFocusNote,
  onDeleteNote,
  onEditNote,
  onTakeFinding,
  onSkipFinding,
  onBulkVerdict,
  onShowReference,
  triage = false,
}: {
  rows: ReviewTaskRow[]
  aiTasks: AiTaskRow[] | null
  editable: boolean
  summary: ReviewTasksSummary | null
  score: number | null
  notesOf: (row: ReviewTaskRow) => ReviewNote[]
  allNotes: readonly ReviewNote[]
  activeNoteId: string | null
  suggestions: AiFindingRow[]
  onAddTask?: () => Promise<boolean> | void
  onSeedTasks?: () => Promise<boolean> | void
  onPatchTask?: (id: string, patch: ReviewTaskPatch) => Promise<boolean> | void
  onRemoveTask?: (id: string) => Promise<boolean> | void
  onStartNote?: (taskNo: string) => void
  onFocusNote?: (id: string) => void
  onDeleteNote?: (id: string) => Promise<boolean> | void
  onEditNote?: (id: string, text: string) => Promise<boolean> | void
  onTakeFinding?: (finding: AiFindingRow) => Promise<boolean> | void
  onSkipFinding?: (finding: AiFindingRow) => Promise<boolean> | void
  onBulkVerdict?: (ids: string[], verdict: ReviewTaskVerdict) => Promise<boolean> | void
  onShowReference?: () => void
  triage?: boolean
}) {
  const showAi = rows.length === 0 && aiTasks != null
  /** §212. Какое состояние сейчас показывает список. */
  const [filter, setFilter] = useState<ReviewTaskFilter>('all')
  /** §209. Строка под клавиатурой. -1 — курсора нет, экран ведут мышью. */
  const [cursor, setCursor] = useState(-1)
  /**
   * §226. Выбранное задание — то, под которым раскрыты эталон, замечания и
   * вердикт. Клавиатура его ведёт (курсор и выбор — одна строка), мышь
   * выбирает кликом. Пока не выбирали — первое видимое: с него же начинают и
   * цифры без курсора (§209), так что подсвеченное и то, куда встанет
   * вердикт, не расходятся.
   */
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  const noteMap = useMemo(() => {
    const map = new Map<string, ReviewNote[]>()
    for (const row of rows) map.set(row.id, notesOf(row))
    return map
  }, [notesOf, rows])

  const suggestionsByTask = useMemo(() => {
    const map = new Map<string, AiFindingRow[]>()
    for (const finding of suggestions) {
      const key = taskNoOfFinding(finding)
      if (!key) continue
      map.set(key, [...(map.get(key) ?? []), finding])
    }
    return map
  }, [suggestions])

  /**
   * §238. Светофор. Цвет строки считается по ВЕРДИКТУ ИИ, а не по таблице:
   * таблица после заполнения уже может говорить «верно» там, где ИИ сказала
   * «частично», — а смотреть нужно именно такие строки. Ответы — из таблицы:
   * преподаватель мог поправить прочитанный почерк. Состав групп от правок
   * вердикта не меняется: строка не уезжает из-под курсора (урок §207).
   */
  const triageOn = triage && editable && aiTasks != null && rows.length > 0
  const triageById = useMemo(() => {
    const map = new Map<string, { triage: RowTriage; aiNote: string; known: boolean }>()
    if (!triageOn || !aiTasks) return map
    const byNo = new Map<string, AiTaskRow>()
    for (const task of aiTasks) {
      const key = noteTaskKey(task.no)
      if (key && !byNo.has(key)) byNo.set(key, task)
    }
    for (const row of rows) {
      const ai = byNo.get(noteTaskKey(row.no))
      // Сомнение ИИ — только из слепка проверки: в таблице преподавателя его
      // нет (§238 — поле `note` видит ученик).
      const aiNote = ai ? ai.note : ''
      map.set(row.id, {
        triage: classifyRow({
          aiVerdict: ai?.verdict ?? null,
          studentAnswer: row.student_answer,
          expectedAnswer: row.expected_answer,
          note: aiNote,
        }),
        aiNote,
        known: ai != null,
      })
    }
    return map
  }, [aiTasks, rows, triageOn])
  const { yellowRows, greenRows } = useMemo(() => {
    const yellow: ReviewTaskRow[] = []
    const green: ReviewTaskRow[] = []
    for (const row of rows) {
      if (triageById.get(row.id)?.triage.light === 'green') green.push(row)
      else yellow.push(row)
    }
    // Стабильная сортировка: «частично при совпавшем ответе» — первыми,
    // остальные жёлтые в порядке таблицы.
    const rank = (row: ReviewTaskRow) => {
      const t = triageById.get(row.id)?.triage
      return t ? triageRank(t) : 1
    }
    yellow.sort((a, b) => rank(a) - rank(b))
    return { yellowRows: yellow, greenRows: green }
  }, [rows, triageById])
  const [greensOpen, setGreensOpen] = useState(() => readGreensPreference() === 'open')
  /** Светофор виден при фильтре «все»; фильтр по вердикту — прежний плоский список. */
  const grouped = triageOn && filter === 'all'

  /** Видимые строки — они же те, по которым ходят стрелки. */
  const navRows = useMemo(
    () => (grouped
      ? [...yellowRows, ...(greensOpen ? greenRows : [])]
      : filterReviewTasks(rows, filter)),
    [filter, greenRows, greensOpen, grouped, rows, yellowRows],
  )
  const visibleAi = useMemo(
    () => (aiTasks ? filterReviewTasks(aiTasks, filter) : []),
    [aiTasks, filter],
  )

  /**
   * §226. Рамку выделили кликом на фото — выбираем её задание: номер на рамке
   * и строка справа обязаны говорить об одном и том же.
   */
  // Только на СМЕНУ выделенной рамки: иначе каждая правка вердикта (новые
  // строки → новый список) возвращала бы выбор к рамке, и цифры с клавиатуры
  // перестали бы идти вниз. Подстройка состояния при рендере, а не эффект:
  // так выбор меняется в том же кадре, что и подсветка рамки.
  const [appliedNoteId, setAppliedNoteId] = useState<string | null>(null)
  if (activeNoteId && activeNoteId !== appliedNoteId) {
    const note = allNotes.find(item => item.id === activeNoteId)
    const key = note ? noteTaskKey(note.taskNo) : ''
    const target = key ? navRows.find(row => noteTaskKey(row.no) === key) : undefined
    // §238. Рамка у задания из свёрнутых зелёных — раскрываем их: номер на
    // рамке и строка справа обязаны находиться друг по другу.
    const hiddenGreen = !target && grouped && !greensOpen && key
      ? greenRows.find(row => noteTaskKey(row.no) === key)
      : undefined
    if (target) {
      setAppliedNoteId(activeNoteId)
      setSelectedId(target.id)
      setCursor(navRows.indexOf(target))
    } else if (hiddenGreen) {
      setAppliedNoteId(activeNoteId)
      setGreensOpen(true)
      setSelectedId(hiddenGreen.id)
      setCursor(yellowRows.length + greenRows.indexOf(hiddenGreen))
    }
  }

  if (rows.length === 0 && !showAi && !onAddTask) return null

  const selectedRow = navRows.find(row => row.id === selectedId)
    ?? (cursor >= 0 ? navRows[cursor] : undefined)
    ?? navRows[0]

  const patch = (id: string, value: ReviewTaskPatch) => onPatchTask?.(id, value)

  /** Курсор и выбор двигаются вместе: выбранное — это и есть «где я». */
  function moveCursor(index: number) {
    setCursor(index)
    const row = navRows[index]
    if (row) setSelectedId(row.id)
  }

  /**
   * §209. Клавиатура. Обработчик на блоке, а не на окне, и с остановкой
   * всплытия: аннотатор ловит стрелки на окне, чтобы двигать выделенную рамку,
   * — два хозяина у одной клавиши дали бы прыгающую рамку при ходьбе по
   * строкам.
   *
   * §212. Цифры работают и без открытого списка статусов — в этом весь смысл
   * клавиатуры: двадцать заданий это двадцать нажатий, а не сорок «открыть
   * список → выбрать». Список статусов свои клавиши глушит сам.
   */
  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!editable || navRows.length === 0) return
    const target = event.target as HTMLElement
    if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return
    // §238. Enter и пробел на плашке зелёных — это её нажатие, а не
    // «новое замечание» к строке под курсором.
    if ((event.key === 'Enter' || event.key === ' ') && target.closest?.('[data-testid="triage-green-fold"]')) return
    if (event.metaKey || event.ctrlKey || event.altKey) return

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      const step = event.key === 'ArrowDown' ? 1 : -1
      const next = cursor < 0 ? (step > 0 ? 0 : navRows.length - 1) : cursor + step
      moveCursor(Math.max(0, Math.min(navRows.length - 1, next)))
      return
    }
    const verdict = VERDICT_KEYS[event.key]
    // Цифра без курсора начинает с первой строки: заставлять нажать «вниз»
    // перед первым вердиктом — лишнее нажатие в самом начале работы.
    const index = cursor < 0 ? (verdict ? 0 : -1) : cursor
    if (index < 0) return
    const row = navRows[index]
    if (!row) return

    if (verdict) {
      event.preventDefault()
      event.stopPropagation()
      void patch(row.id, { verdict })
      // §209. Курсор сам уходит на следующую строку: двадцать заданий — это
      // двадцать нажатий, а не сорок. Ради этого клавиатура и заводилась.
      moveCursor(Math.min(navRows.length - 1, index + 1))
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      onStartNote?.(row.no)
      return
    }
    if (event.key === 'Escape') {
      event.stopPropagation()
      setCursor(-1)
      listRef.current?.blur()
    }
  }

  const line = (row: ReviewTaskRow, index: number) => (
    editable
      ? (
        <TaskLine
          key={row.id}
          row={row}
          current={navRows[cursor]?.id === row.id}
          selected={selectedRow?.id === row.id}
          onSelect={() => {
            setSelectedId(row.id)
            setCursor(index)
            // §226. Выбрали задание мышью — фото едет к его первой рамке: номер
            // в списке и номер на рамке обязаны находиться друг по другу.
            const first = (noteMap.get(row.id) ?? []).find(note => !note.legacy && note.page != null)
            if (first) onFocusNote?.(first.id)
          }}
          notes={noteMap.get(row.id) ?? []}
          activeNoteId={activeNoteId}
          suggestions={suggestionsByTask.get(noteTaskKey(row.no)) ?? []}
          onPatch={value => patch(row.id, value)}
          onRemove={() => onRemoveTask?.(row.id)}
          onStartNote={onStartNote}
          onFocusNote={onFocusNote}
          onDeleteNote={onDeleteNote}
          onEditNote={onEditNote}
          onDropLegacyNote={() => patch(row.id, { note: null })}
          onTakeFinding={onTakeFinding}
          onSkipFinding={onSkipFinding}
          onShowReference={onShowReference}
          triage={triageById.get(row.id)}
        />
      )
      : <ReadOnlyTaskLine key={row.id} task={asAiTask(row)} testId="review-task-row" />
  )

  const unchecked = uncheckedIds(rows)
  const orphans = orphanNotes(allNotes, rows)
  /**
   * §209. Находки, которые модель не привязала ни к какому заданию (и те, чей
   * номер в таблице не нашёлся). Их всё равно надо показать: иначе решение по
   * ним принять нечем, а выбрасывать находки нельзя.
   */
  const knownTasks = new Set(rows.map(row => noteTaskKey(row.no)).filter(Boolean))
  const orphanSuggestions = suggestions.filter(finding => {
    const key = taskNoOfFinding(finding)
    return !key || !knownTasks.has(key)
  })

  const shown = showAi ? visibleAi.length : grouped ? rows.length : navRows.length

  /** §238. Свернуть/раскрыть зелёные. Если выбранная строка уехала — выбор сбрасываем. */
  function toggleGreens(open: boolean) {
    setGreensOpen(open)
    if (!open) {
      const hidden = greenRows.some(row => row.id === selectedRow?.id)
      if (hidden) { setSelectedId(null); setCursor(-1) }
    }
  }

  return (
    <section
      data-testid="ai-check-tasks"
      className="mt-2"
    >
      {summary && (
        <TaskFilters summary={summary} score={score} filter={filter} onFilter={setFilter} />
      )}

      {triageOn && (
        <TriageStrip
          yellow={yellowRows.length}
          green={greenRows.length}
          preference={greensOpen ? 'open' : 'folded'}
          onPreference={value => {
            writeGreensPreference(value)
            toggleGreens(value === 'open')
          }}
        />
      )}

      <div
        ref={listRef}
        // §209. Блок ловит клавиши, значит он должен получать фокус — и мышью,
        // и с табуляции. Роль списка, чтобы читалка не называла его группой.
        tabIndex={editable ? 0 : -1}
        role={editable ? 'listbox' : undefined}
        aria-label={editable ? 'Задания работы' : undefined}
        data-testid="review-tasks-list"
        onKeyDown={onKeyDown}
        className="-mx-3 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary-300 sm:-mx-4"
      >
        {grouped ? (
          <>
            <div
              data-testid="triage-yellow-title"
              className="flex items-center justify-between gap-2 px-3 pb-1 pt-2 text-xs font-bold uppercase tracking-[0.05em] text-verdict-part-ink sm:px-4"
            >
              <span>Проверьте · {yellowRows.length}</span>
              {yellowRows.length > 0 && (
                <span className="rounded-md bg-verdict-part-tint px-1.5 py-0.5 text-[11px] font-bold normal-case tracking-normal">сначала эти</span>
              )}
            </div>
            {yellowRows.length === 0 ? (
              <p data-testid="triage-yellow-empty" className="px-3 pb-2 text-xs text-graphite-500 sm:px-4">
                Сомнительных заданий нет: везде ИИ сказал «верно», и ответ совпал с эталоном.
              </p>
            ) : (
              <ul data-testid="triage-yellow">
                {yellowRows.map((row, index) => line(row, index))}
              </ul>
            )}
            {greenRows.length > 0 && (
              <GreenFold
                count={greenRows.length}
                open={greensOpen}
                onToggle={() => toggleGreens(!greensOpen)}
              />
            )}
            {greensOpen && greenRows.length > 0 && (
              <ul data-testid="triage-green">
                {greenRows.map((row, index) => line(row, yellowRows.length + index))}
              </ul>
            )}
          </>
        ) : (
          <ul>
            {showAi
              ? visibleAi.map(task => <ReadOnlyTaskLine key={task.no} task={task} testId="ai-task-row" />)
              : navRows.map(line)}
          </ul>
        )}
      </div>

      {shown === 0 && (
        <p data-testid="review-tasks-empty" className="px-2.5 py-6 text-center text-xs text-graphite-400">
          Заданий с таким состоянием нет
        </p>
      )}

      {/*
        §209. Замечания, не попавшие ни в одно задание: рамки, нарисованные до
        §209, и те, что поставили без «+ Заметка». Прятать их нельзя — это
        работа преподавателя, и ученик их увидит.
      */}
      {(orphans.length > 0 || orphanSuggestions.length > 0) && (
        <div data-testid="review-tasks-orphan-notes" className="mt-2 border-t border-graphite-200 pt-2">
          <div className="text-xs font-medium text-graphite-500">Замечания без задания</div>
          <ul className="mt-1">
            {orphans.map(note => (
              <NoteLine
                key={note.id}
                note={note}
                active={note.id === activeNoteId}
                onFocus={onFocusNote}
                onDelete={onDeleteNote}
                onEdit={onEditNote}
              />
            ))}
          </ul>
          {orphanSuggestions.map(finding => (
            <FindingSuggestion
              key={finding.id}
              finding={finding}
              onTake={onTakeFinding}
              onSkip={onSkipFinding}
            />
          ))}
        </div>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-2">
        {showAi && onSeedTasks && (
          <button
            type="button"
            data-testid="review-tasks-seed"
            onClick={() => void onSeedTasks()}
            className="inline-flex items-center gap-1.5 rounded-full border border-graphite-300 bg-white px-2.5 py-1 text-xs font-medium text-graphite-800 transition-colors hover:border-primary-400 hover:text-primary-700"
          >
            <Sparkles size={12} />
            Взять таблицу ИИ
          </button>
        )}
        {onAddTask && !showAi && (
          <button
            type="button"
            data-testid="review-tasks-add"
            onClick={() => void onAddTask()}
            className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium text-graphite-500 transition-colors hover:bg-graphite-100 hover:text-graphite-900"
          >
            <Plus size={12} />
            Задание
          </button>
        )}
        {/*
          §209. Частый случай: ИИ не дочитала работу, и пять строк подряд
          отмечаются одинаково. Ради одной строки кнопка нажатий не экономит,
          поэтому порог — две.
        */}
        {!showAi && onBulkVerdict && unchecked.length > 1 && (
          <button
            type="button"
            data-testid="review-tasks-bulk-correct"
            onClick={() => { void onBulkVerdict(unchecked, 'correct') }}
            className="inline-flex items-center gap-1.5 rounded-full border border-graphite-300 bg-white px-2.5 py-1 text-xs font-medium text-verdict-ok-ink transition-colors hover:border-verdict-ok"
          >
            <CheckCircle2 size={12} />
            Все не сверенные — верные ({unchecked.length})
          </button>
        )}
      </div>
    </section>
  )
}

/**
 * Строка таблицы проверки в виде строки слепка — для чтения.
 *
 * §214. У слепка модели вердиктов четыре, и «не решено» среди них нет: для
 * чтения такая строка показывается как «не сверено». Значение при этом не
 * трогается — `asAiTask` только отдаёт вид, а не правит таблицу.
 */
function asAiTask(row: ReviewTaskRow): AiTaskRow {
  return {
    no: row.no,
    verdict: row.verdict === 'unsolved' ? 'unchecked' : row.verdict,
    student_answer: row.student_answer ?? '',
    expected_answer: row.expected_answer ?? '',
    note: row.note ?? '',
  }
}

/**
 * Ответы строки: «12 → 30», «−0,125», «—».
 *
 * §209. Ожидаемый печатается только когда он ДЕЙСТВИТЕЛЬНО отличается:
 * сравнение нормализует запятую и точку, пробелы и разные минусы, иначе
 * `3,5` и `3.5` показывались расхождением, и преподаватель разбирал глазами
 * различия, которых нет.
 *
 * §212. Моноширинный шрифт с `tabular-nums`: ответы — это числа, и в столбце
 * из двадцати строк они должны стоять колонкой, иначе расхождение приходится
 * искать чтением. Эталон при настоящем расхождении выделен красным — это
 * второе место (после полосы слева), где цвет несёт смысл.
 */
function Answers({ student, expected, className }: { student: string | null; expected: string | null; className?: string }) {
  const view = answerView(student, expected)
  const diverged = answersDiverge(student, expected)
  return (
    <span
      data-testid="review-task-answers"
      className={cn('min-w-0 break-words font-mono text-[11px] leading-5 tabular-nums text-gray-600', className)}
    >
      {view.student}
      {view.expected != null && (
        <>
          <span className="px-1 text-gray-300">→</span>
          <span className={cn(diverged ? 'font-semibold text-red-600' : 'text-gray-500')}>{view.expected}</span>
        </>
      )}
    </span>
  )
}

/** Строка только для чтения — слепок ИИ выглядит так же, только со словом. */
export function ReadOnlyTaskLine({ task, testId }: { task: AiTaskRow; testId: string }) {
  const style = VERDICT_STYLE[task.verdict]

  return (
    <li data-testid={testId} data-no={task.no} data-verdict={task.verdict}>
      <div className="flex items-start gap-2 px-3 py-1.5 sm:px-4">
        <span
          className={cn('mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium', style.className)}
        >
          <VerdictMark state={style.mark} size={11} label={null} />
          {REVIEW_TASK_VERDICT_LABEL[task.verdict]}
        </span>
        <span className="w-7 shrink-0 text-xs font-semibold tabular-nums text-gray-500">{task.no}</span>
        <Answers student={task.student_answer} expected={task.expected_answer} className="flex-1" />
        {task.max_points != null && (
          <span data-testid="ai-task-points" className="shrink-0 text-xs font-bold tabular-nums text-graphite-700">
            {pointsText(task.points, task.max_points)}
          </span>
        )}
      </div>
      {task.note && (
        <p className="px-3 pb-1.5 pl-12 text-[11px] leading-5 text-gray-500 sm:px-4 sm:pl-[52px]">{task.note}</p>
      )}
    </li>
  )
}

/**
 * §209. Вердикт — значок без слова, список из четырёх по клику.
 *
 * Слово ушло из закрытого состояния: в столбце из двадцати строк оно
 * повторяется двадцать раз и ничего не добавляет к цвету и форме значка. В
 * списке, где ВЫБИРАЮТ, слова остались — там они и нужны.
 *
 * §212. Список переехал в `body` и стоит на `position: fixed`.
 *
 * Причина не косметическая: с §210 таблица живёт в своей прокручиваемой
 * колонке, и список, нарисованный внутри строки, у нижних заданий обрезался
 * её краем — выбрать «не сверено» было нечем. Фиксированные координаты
 * считаются от кружка при открытии, а прокрутка колонки список закрывает:
 * висящее на прежнем месте меню хуже закрытого.
 *
 * Клавиши списка глушатся здесь же. React пропускает события портала по
 * дереву компонентов, а не по DOM, — без этого `1`–`4` внутри открытого
 * списка доехали бы до обработчика таблицы и поставили вердикт дважды.
 */
function VerdictPicker({
  verdict,
  no,
  onPick,
}: {
  verdict: ReviewTaskVerdict
  no: string
  onPick: (verdict: ReviewTaskVerdict) => void
}) {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLUListElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const style = VERDICT_STYLE[verdict]

  /**
   * Координаты списка. Считаются после отрисовки: до неё не известна его
   * высота, а от неё зависит, ляжет он под кружком или над ним.
   *
   * Прокрутка колонки список не закрывает, а переставляет за кружком — иначе
   * он закрывался бы от любого касания колеса, в том числе от прокрутки,
   * которую делает сам браузер, наводя фокус на выбранный вариант. Уехал
   * кружок за край окна — список закрываем: висеть в пустоте ему незачем.
   */
  const place = useCallback(() => {
    const anchor = buttonRef.current?.getBoundingClientRect()
    if (!anchor) return
    if (anchor.bottom < 0 || anchor.top > window.innerHeight) { setOpen(false); return }
    const height = menuRef.current?.offsetHeight ?? 0
    const below = anchor.bottom + 6
    const above = anchor.top - height - 6
    const fitsBelow = below + height <= window.innerHeight - 8
    setPos({
      left: Math.max(8, Math.min(anchor.left, window.innerWidth - 160)),
      top: fitsBelow || above < 8 ? below : above,
    })
  }, [])

  // Пересчёт до отрисовки: старые координаты в кадр не попадают — закрытый
  // список не рисуется вовсе, а открытый получает место здесь же.
  useLayoutEffect(() => {
    if (open) place()
  }, [open, place])

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (menuRef.current?.contains(target) || buttonRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false) }
    // Колонка таблицы прокручивается сама — ловим на фазе перехвата.
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [open, place])

  /** Стрелки внутри списка — иначе с клавиатуры до вариантов не дойти. */
  function onMenuKeyDown(event: React.KeyboardEvent<HTMLUListElement>) {
    event.stopPropagation()
    if (event.key === 'Escape') {
      event.preventDefault()
      setOpen(false)
      buttonRef.current?.focus()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const items = Array.from(menuRef.current?.querySelectorAll('button') ?? [])
    if (items.length === 0) return
    const at = items.indexOf(document.activeElement as HTMLButtonElement)
    const step = event.key === 'ArrowDown' ? 1 : -1
    const next = (at + step + items.length) % items.length
    items[next]?.focus()
  }

  const menu = (
    <ul
      ref={menuRef}
      role="listbox"
      data-testid="review-task-verdict-menu"
      aria-label={`Вердикт задания ${no}`}
      onKeyDown={onMenuKeyDown}
      style={{ position: 'fixed', left: pos?.left ?? -9999, top: pos?.top ?? -9999 }}
      // Выше оверлея работы (`z-[60]`): список лежит в `body`, а оверлей —
      // тоже. Без этого он честно рисуется, но под ним.
      className="z-[90] w-36 overflow-hidden rounded-lg border border-gray-200 bg-white py-0.5 shadow-lg"
    >
      {REVIEW_TASK_VERDICTS.map(value => {
        const option = VERDICT_STYLE[value]
        return (
          <li key={value}>
            <button
              type="button"
              role="option"
              aria-selected={value === verdict}
              data-testid={`review-task-verdict-option-${value}`}
              autoFocus={value === verdict}
              onClick={() => { setOpen(false); onPick(value); buttonRef.current?.focus() }}
              className={cn(
                'flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-[11px]',
                value === verdict ? 'font-semibold text-primary-800' : 'font-normal text-gray-700',
                'hover:bg-gray-50 focus:bg-gray-50 focus:outline-none',
              )}
            >
              <VerdictMark state={option.mark} size={12} label={null} />
              {REVIEW_TASK_VERDICT_LABEL[value]}
            </button>
          </li>
        )
      })}
    </ul>
  )

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-testid="review-task-verdict"
        data-value={verdict}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Вердикт задания ${no}: ${REVIEW_TASK_VERDICT_LABEL[verdict]}`}
        title={`${REVIEW_TASK_VERDICT_LABEL[verdict]} — нажмите, чтобы сменить`}
        onClick={() => setOpen(value => !value)}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full hover:bg-gray-100"
      >
        <VerdictMark state={style.mark} size={18} label={null} />
      </button>
      {open && createPortal(menu, document.body)}
    </>
  )
}

/**
 * §209. Строка задания.
 *
 * В покое — текст без рамок: до §209 у каждого поля был свой прямоугольник,
 * четыре в строке и тридцать два на восемь заданий, и рябь от них владелец
 * называл «перегружено». Номер, ответ и ожидаемый теперь справка, а не форма:
 * править их незачем — они пришли из слепка модели, а результат проверки
 * складывается из статуса и замечаний.
 *
 * §212. Три правила вида, и все три про одно — чтобы проблемное задание
 * цеплялось глазом:
 *
 * 1. Красится ВСЯ строка и полоса слева, а не один значок. Три спорных
 *    задания из двадцати иначе приходится искать чтением.
 * 2. Вторая строка появляется, только когда есть что сказать, — замечание,
 *    предложение ИИ или «нет на фото». У верного задания её нет вовсе, и
 *    двадцать пустых вторых строк больше не растягивают панель.
 * 3. Редкие действия («убрать задание», «+ Заметка», корзина у замечания)
 *    проявляются при наведении: висеть всегда им незачем. Ниже 768 px они
 *    видны постоянно — на телефоне наведения нет.
 */
function TaskLine({
  row,
  current,
  selected,
  onSelect,
  notes,
  activeNoteId,
  suggestions,
  onPatch,
  onRemove,
  onStartNote,
  onFocusNote,
  onDeleteNote,
  onEditNote,
  onDropLegacyNote,
  onTakeFinding,
  onSkipFinding,
  onShowReference,
  triage,
}: {
  row: ReviewTaskRow
  current: boolean
  /** §226. Строка выбрана — под ней раскрыто задание целиком. */
  selected: boolean
  onSelect: () => void
  notes: ReviewNote[]
  activeNoteId: string | null
  suggestions: AiFindingRow[]
  onPatch: (patch: ReviewTaskPatch) => Promise<boolean> | void
  onRemove: () => Promise<boolean> | void
  onStartNote?: (taskNo: string) => void
  onFocusNote?: (id: string) => void
  onDeleteNote?: (id: string) => Promise<boolean> | void
  onEditNote?: (id: string, text: string) => Promise<boolean> | void
  onDropLegacyNote: () => void
  onTakeFinding?: (finding: AiFindingRow) => Promise<boolean> | void
  onSkipFinding?: (finding: AiFindingRow) => Promise<boolean> | void
  onShowReference?: () => void
  /** §238. Светофор строки; нет — строка без светофора (как до §238). */
  triage?: { triage: RowTriage; aiNote: string; known: boolean }
}) {
  const conflict = verdictConflictsWithNotes(row.verdict, notes)
  const tone = reviewRowTone(row, notes)
  const highlighted = notes.some(note => note.id === activeNoteId)
  const hasUnder = conflict || notes.length > 0 || suggestions.length > 0
  const view = answerView(row.student_answer, row.expected_answer)

  return (
    <li
      data-testid="review-task-row"
      data-no={row.no}
      data-verdict={row.verdict}
      data-current={current ? 'true' : undefined}
      data-selected={selected ? 'true' : undefined}
      data-conflict={conflict ? 'true' : undefined}
      data-tone={tone}
      data-light={triage?.triage.light}
      className={cn(
        'border-l-[3px]',
        selected ? 'border-l-primary-800 bg-primary-50' : 'border-l-transparent',
        !selected && tone === 'mismatch' && 'bg-verdict-bad-tint/40',
        !selected && tone === 'conflict' && 'bg-verdict-part-tint/50',
        !selected && highlighted && 'bg-sky-50',
        // §238. Жёлтая строка светофора — лёгкая заливка слева, как в макете.
        !selected && !highlighted && tone === 'none' && triage?.triage.light === 'yellow'
          && 'bg-gradient-to-r from-verdict-part-tint to-transparent',
      )}
    >
      {/*
        §226. Строка — справка в одну линию: метка, номер, ответ, вклад в
        балл. Клик выбирает задание; метка слева по-прежнему открывает список
        вердиктов (§209) — быстрый путь для тех, кто не раскрывает задание.
      */}
      <div
        data-testid="review-task-pick"
        data-no={row.no}
        data-has-suggestion={suggestions.length > 0 ? 'true' : undefined}
        onClick={onSelect}
        className="grid cursor-pointer grid-cols-[24px_28px_minmax(0,1fr)_auto] items-center gap-x-2 px-3 py-1.5 sm:px-4"
      >
        <span onClick={event => event.stopPropagation()} className="flex">
          <VerdictPicker
            verdict={row.verdict}
            no={row.no}
            onPick={verdict => { void onPatch({ verdict }) }}
          />
        </span>
        <span className="text-sm font-semibold tabular-nums text-graphite-900">{row.no}</span>
        <span className="flex min-w-0 items-center gap-1.5">
          <Answers student={row.student_answer} expected={row.expected_answer} className="min-w-0 truncate" />
          {/* §226. Что есть под заданием — видно и без раскрытия. */}
          {!selected && notes.length > 0 && (
            <span data-testid="review-task-notes-count" title="Замечания к заданию" className="shrink-0 rounded bg-graphite-100 px-1 text-[11px] font-medium tabular-nums text-graphite-600">
              ▢ {notes.length}
            </span>
          )}
          {!selected && suggestions.length > 0 && (
            <span title="Предложение ИИ" className="shrink-0 rounded bg-gold-100 px-1 text-[11px] font-semibold text-gold-800">ИИ</span>
          )}
        </span>
        {/* §260. Баллы по критериям — «2 из 3» с ±; без критериев — вклад в долю, как было. */}
        {row.max_points != null ? (
          <PointsStepper no={row.no} points={row.points} max={row.max_points} onChange={points => { void onPatch({ points }) }} />
        ) : (
          <span data-testid="review-task-points" className="text-sm font-medium tabular-nums text-graphite-900">
            {taskPointsText(row.verdict)} / 1
          </span>
        )}
      </div>

      {triage && triage.triage.light === 'yellow' && (
        <TriageNote
          info={triage}
          verdict={row.verdict}
          full={selected}
          onSelect={onSelect}
          onAccept={suggested => { void onPatch(acceptSuggestionPatch(suggested, row.note, triage.aiNote)) }}
        />
      )}

      {selected && (
        <div
          data-testid="review-task-detail"
          className="space-y-3 px-3 pb-3 pt-1 sm:px-4"
        >
          <div className="flex items-start justify-between gap-2">
            <p className="text-[15px] font-semibold leading-snug text-graphite-900">
              Задание {row.no}
              {view.student && view.student !== '—' && (
                <span className="font-normal text-graphite-500"> · ответ {view.student}</span>
              )}
            </p>
            <span className="flex shrink-0 items-center">
              {onStartNote && (
                <button
                  type="button"
                  data-testid="review-task-add-note"
                  title="Обвести место на работе и написать замечание"
                  aria-label={`Замечание к заданию ${row.no}`}
                  onClick={() => onStartNote(row.no)}
                  className="inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-xs font-medium text-primary-700 hover:bg-white"
                >
                  <Plus size={12} />
                  Замечание
                </button>
              )}
              <RowMenu no={row.no} onRemove={onRemove} />
            </span>
          </div>

          <div>
            <span className="text-xs font-medium uppercase tracking-[0.03em] text-graphite-500">Эталон</span>
            <p data-testid="review-task-expected" className="text-sm leading-relaxed text-graphite-900">
              {row.expected_answer?.trim()
                ? <>Ответ: <span className="font-mono tabular-nums">{row.expected_answer}</span></>
                : <span className="text-graphite-500">Ответа по заданию в таблице нет</span>}
            </p>
            {onShowReference && (
              <button
                type="button"
                data-testid="review-task-show-reference"
                onClick={onShowReference}
                className="mt-0.5 text-xs font-medium text-primary-700 hover:underline"
              >
                Авторское решение целиком ↓
              </button>
            )}
          </div>

          {hasUnder && (
            <div data-testid="review-task-under" className="space-y-2">
              {conflict && (
                <p data-testid="review-task-conflict" className="text-xs font-medium text-verdict-part-ink">
                  {VERDICT_CONFLICT_LABEL}
                </p>
              )}

              {notes.length > 0 && (
                <div>
                  <span className="text-xs font-medium uppercase tracking-[0.03em] text-graphite-500">Замечания</span>
                  <ul>
                    {notes.map(note => (
                      <NoteLine
                        key={note.id}
                        note={note}
                        active={note.id === activeNoteId}
                        onFocus={onFocusNote}
                        onDelete={note.legacy ? undefined : onDeleteNote}
                        onEdit={note.legacy ? undefined : onEditNote}
                        onDropLegacy={note.legacy ? onDropLegacyNote : undefined}
                      />
                    ))}
                  </ul>
                </div>
              )}

              {suggestions.map(finding => (
                <FindingSuggestion
                  key={finding.id}
                  finding={finding}
                  onTake={onTakeFinding}
                  onSkip={onSkipFinding}
                />
              ))}
            </div>
          )}

          <VerdictSegment verdict={row.verdict} no={row.no} onPick={verdict => { void onPatch({ verdict }) }} />
        </div>
      )}
    </li>
  )
}

/**
 * §226. Вердикт выбранного задания — сегмент «Верно / Частично / Неверно»,
 * как в макете. Два редких значения (§214: «не сверено», «не решено») —
 * тихими кнопками под ним: их ставят реже, но убирать нельзя. Вердикт
 * ставит только человек — ИИ сюда ничего не пишет.
 */
function VerdictSegment({
  verdict,
  no,
  onPick,
}: {
  verdict: ReviewTaskVerdict
  no: string
  onPick: (verdict: ReviewTaskVerdict) => void
}) {
  const main: ReviewTaskVerdict[] = ['correct', 'partial', 'wrong']
  const rare: ReviewTaskVerdict[] = ['unchecked', 'unsolved']
  return (
    <div data-testid="review-task-segment" role="group" aria-label={`Вердикт задания ${no}`} className="space-y-1.5">
      <div className="grid grid-cols-3 overflow-hidden rounded-lg border-[1.5px] border-graphite-300 bg-white">
        {main.map((value, index) => {
          const on = verdict === value
          return (
            <button
              key={value}
              type="button"
              data-testid={`review-task-segment-${value}`}
              aria-pressed={on}
              onClick={() => onPick(value)}
              className={cn(
                'h-9 px-1 text-[13px] transition-colors',
                index > 0 && 'border-l-[1.5px] border-graphite-300',
                on ? 'bg-primary-600 font-semibold text-white' : 'font-medium text-graphite-900 hover:bg-graphite-50',
              )}
            >
              {REVIEW_TASK_VERDICT_LABEL[value].replace(/^./, c => c.toUpperCase())}
              {on && ` · ${taskPointsText(value)}`}
            </button>
          )
        })}
      </div>
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-graphite-500">
        {rare.map(value => {
          const on = verdict === value
          return (
            <button
              key={value}
              type="button"
              data-testid={`review-task-segment-${value}`}
              aria-pressed={on}
              onClick={() => onPick(value)}
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 transition-colors',
                on ? 'bg-primary-600 font-semibold text-white' : 'hover:bg-graphite-100 hover:text-graphite-900',
              )}
            >
              <VerdictMark state={VERDICT_STYLE[value].mark} size={12} label={null} className={on ? 'text-white' : undefined} />
              {REVIEW_TASK_VERDICT_LABEL[value]}
            </button>
          )
        })}
      </div>
    </div>
  )
}

/**
 * §209. Замечание под строкой задания: текст, страница, корзина.
 *
 * Корзина удаляет ЗАМЕЧАНИЕ, а не задание, — до §209 единственная корзина в
 * строке убирала строку целиком, и перепутать их было бы дорого. Кнопка
 * «убрать задание» уехала в неприметное меню строки.
 */
export function NoteLine({
  note,
  active,
  onFocus,
  onDelete,
  onEdit,
  onDropLegacy,
}: {
  note: ReviewNote
  active: boolean
  onFocus?: (id: string) => void
  onDelete?: (id: string) => Promise<boolean> | void
  onEdit?: (id: string, text: string) => Promise<boolean> | void
  /** Легаси-заметка: «удалить» — это очистить поле строки, а не убрать рамку. */
  onDropLegacy?: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(note.text)

  useEffect(() => { if (!editing) setDraft(note.text) }, [editing, note.text])

  const commit = () => {
    setEditing(false)
    const next = draft.trim()
    if (next && next !== note.text) void onEdit?.(note.id, next)
  }

  return (
    <li
      data-testid="review-task-note"
      data-note-id={note.id}
      data-legacy={note.legacy ? 'true' : undefined}
      className={cn('group/note flex items-start gap-1.5 rounded-md px-1 py-0.5', active && 'bg-sky-100')}
    >
      <span
        aria-hidden
        className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: note.type === 'good' ? '#16a34a' : note.type === 'inaccuracy' ? '#d97706' : note.type === 'error' ? '#dc2626' : '#94a3b8' }}
      />
      {editing ? (
        <textarea
          data-testid="review-task-note-input"
          aria-label="Текст замечания"
          autoFocus
          rows={2}
          value={draft}
          onChange={event => setDraft(event.target.value)}
          onBlur={commit}
          // §209. Esc выходит из правки, не потеряв набранное: текст остаётся
          // в поле, и вернуться в него — один клик.
          onKeyDown={event => {
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setEditing(false) }
            if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); commit() }
          }}
          className="min-w-0 flex-1 rounded-md border border-primary-200 px-1.5 py-1 text-sm leading-snug text-graphite-900 focus:border-primary-400 focus:outline-none"
        />
      ) : (
        /*
          §212. Правится то, что правится по смыслу, — и правка начинается
          там же, где стоит текст. До §212 клик по тексту вёл к рамке, а
          правка пряталась за двойным кликом и карандашом: два действия на
          одном слове, и оба угадываются. Теперь клик по тексту правит, а к
          рамке ведёт номер страницы — он и есть «место в работе».
        */
        <button
          type="button"
          data-testid="review-task-note-text"
          title={onEdit ? 'Нажмите, чтобы поправить' : 'Старая заметка — её можно только удалить'}
          onClick={() => { if (onEdit) setEditing(true) }}
          className={cn(
            'min-w-0 flex-1 break-words rounded px-0.5 text-left text-sm leading-snug text-graphite-900',
            onEdit ? 'hover:bg-gray-100 hover:text-gray-900' : 'cursor-default',
          )}
        >
          {note.text || note.categoryLabel}
        </button>
      )}
      {note.page != null && (
        <button
          type="button"
          data-testid="review-task-note-page"
          title="Показать место в работе"
          onClick={() => onFocus?.(note.id)}
          className="shrink-0 rounded px-0.5 pt-0.5 text-[11px] tabular-nums text-graphite-500 hover:bg-graphite-100 hover:text-graphite-900"
        >
          стр. {note.page}
        </button>
      )}
      {(onDelete || onDropLegacy) && (
        <button
          type="button"
          data-testid="review-task-note-remove"
          aria-label="Удалить замечание"
          title="Удалить замечание"
          onClick={() => { if (onDropLegacy) onDropLegacy(); else void onDelete?.(note.id) }}
          className="shrink-0 rounded p-0.5 text-gray-400 opacity-0 transition-opacity hover:bg-red-50 hover:text-red-600 focus-visible:opacity-100 group-hover/note:opacity-100 max-md:opacity-100"
        >
          <Trash2 size={11} />
        </button>
      )}
    </li>
  )
}

/**
 * §209. Находка ИИ — предложение, а не замечание.
 *
 * «Взять» делает её замечанием преподавателя вместе с рамкой, «мимо» убирает
 * предложение навсегда. Третьего состояния («лежит рамкой, но никто её не
 * принимал») больше нет: именно оно и порождало мусор, на который жаловался
 * владелец.
 */
export function FindingSuggestion({
  finding,
  onTake,
  onSkip,
}: {
  finding: AiFindingRow
  onTake?: (finding: AiFindingRow) => Promise<boolean> | void
  onSkip?: (finding: AiFindingRow) => Promise<boolean> | void
}) {
  const [busy, setBusy] = useState(false)
  if (!onTake && !onSkip) return null
  return (
    <div
      data-testid="ai-finding-suggestion"
      data-finding-id={finding.id}
      // §226. Жёлтая плашка макета: предложение ИИ, а не решение. Вердикт
      // от него не меняется — «взять» делает из него замечание-рамку, и всё.
      className="rounded-md bg-verdict-part-tint px-3 py-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <span className="text-xs font-medium uppercase tracking-[0.03em] text-graphite-600">
          Замечание ИИ{finding.page != null ? ` · стр. ${finding.page}` : ''}
        </span>
        <span className="flex shrink-0 items-center gap-1">
          {onTake && (
            <button
              type="button"
              data-testid="ai-finding-take"
              // §212. Честная подпись: границ задания модель не возвращает, и
              // обещать «обведём всю задачу» нельзя.
              title={`Рамкой встанет ${FINDING_UNION_LABEL}`}
              disabled={busy}
              onClick={async () => { setBusy(true); try { await onTake(finding) } finally { setBusy(false) } }}
              className="rounded-full bg-white px-2 py-0.5 text-xs font-semibold text-primary-700 shadow-sm hover:text-primary-800 disabled:opacity-60"
            >
              взять
            </button>
          )}
          {onSkip && (
            <button
              type="button"
              data-testid="ai-finding-skip"
              disabled={busy}
              onClick={async () => { setBusy(true); try { await onSkip(finding) } finally { setBusy(false) } }}
              className="rounded-full px-2 py-0.5 text-xs text-graphite-600 hover:bg-white/60 hover:text-graphite-900 disabled:opacity-60"
            >
              мимо
            </button>
          )}
        </span>
      </div>
      <p className="mt-0.5 break-words text-sm leading-snug text-graphite-900">{finding.text}</p>
    </div>
  )
}

/**
 * §209. Неприметное меню строки: «Убрать задание».
 *
 * Действие редкое, а место у него было такое же заметное, как у вердикта, —
 * и корзина строки стояла там же, где теперь корзина замечания. Разводим их
 * намеренно: цена путаницы несимметрична.
 */
function RowMenu({ no, onRemove }: { no: string; onRemove: () => Promise<boolean> | void }) {
  const [open, setOpen] = useState(false)
  const boxRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      if (!boxRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  return (
    <div ref={boxRef} className="relative shrink-0">
      <button
        type="button"
        data-testid="review-task-menu"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Действия с заданием ${no}`}
        onClick={() => setOpen(value => !value)}
        className="rounded p-0.5 text-gray-300 hover:bg-gray-100 hover:text-gray-600"
      >
        <MoreHorizontal size={14} />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full z-20 mt-1 w-40 overflow-hidden rounded-lg border border-gray-200 bg-white shadow-lg"
        >
          <button
            type="button"
            role="menuitem"
            data-testid="review-task-remove"
            onClick={() => { setOpen(false); void onRemove() }}
            className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-[11px] text-gray-700 hover:bg-red-50 hover:text-red-700"
          >
            <Trash2 size={11} />
            Убрать задание
          </button>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// §238. Светофор
// ---------------------------------------------------------------------------

/**
 * Зелёные по умолчанию свёрнуты, «раскрыты» — настройка проверяющего (для
 * второй части, где важен ход решения, а не ответ). Удобство, не данные:
 * живёт в браузере, хранилища нет — свёрнуты.
 */
export const GREENS_STORAGE_KEY = 'review:greens'
export type GreensPreference = 'open' | 'folded'

function readGreensPreference(): GreensPreference {
  try {
    return window.localStorage.getItem(GREENS_STORAGE_KEY) === 'open' ? 'open' : 'folded'
  } catch {
    return 'folded'
  }
}

function writeGreensPreference(value: GreensPreference) {
  try {
    window.localStorage.setItem(GREENS_STORAGE_KEY, value)
  } catch {
    // Хранилища нет — выбор действует до закрытия экрана.
  }
}

/** Короткая метка причины — слева в строке пояснения. */
const REASON_TAG: Record<TriageReason, { label: string; className: string }> = {
  partial_equal: { label: 'ответ совпал', className: 'bg-verdict-part-tint text-verdict-part-ink' },
  answer_differs: { label: 'ответ другой', className: 'bg-verdict-bad-tint text-verdict-bad-ink' },
  wrong: { label: 'неверно', className: 'bg-verdict-bad-tint text-verdict-bad-ink' },
  unchecked: { label: 'не сверено', className: 'bg-verdict-unk-tint text-verdict-unk-ink' },
  correct_other_form: { label: 'записан иначе', className: 'bg-verdict-part-tint text-verdict-part-ink' },
}

/** Причина жёлтой строки словами — одна строка, как в макете. */
export function triageReasonText(info: { triage: RowTriage; aiNote: string; known: boolean }): string {
  const { triage, known } = info
  const note = info.aiNote.trim()
  const quoted = note ? ` «${note}»` : ''
  switch (triage.reason) {
    case 'partial_equal':
      return `ИИ: «частично», но ответ совпал с эталоном.${note ? ` ИИ сомневается:${quoted}` : ''}`
    case 'answer_differs':
      return `ИИ: «частично»${triage.match === 'different' ? ', ответ другой.' : ', ответ код сверить не смог.'}${quoted}`
    case 'wrong':
      return `ИИ: «неверно»${triage.match === 'different' ? ' — ответ не совпал.' : triage.match === 'equal' ? ', хотя ответ совпал с эталоном.' : '.'}${quoted}`
    case 'correct_other_form':
      return triage.match === 'different'
        ? 'ИИ: «верно», но ответ ученика не совпал с эталоном.'
        : 'ИИ: «верно», но ответ записан иначе — код не смог сверить его с эталоном.'
    case 'unchecked':
    default:
      if (!known) return 'Этого задания нет в таблице ИИ — проверьте сами.'
      return `ИИ: «не сверено»${note ? ` — ${note}` : '.'}`
  }
}

/**
 * Пояснение под жёлтой строкой: почему её надо посмотреть, что посчитал код
 * про отбор корней и — если предложение ИИ расходится с таблицей — кнопка
 * «Поставить …». Сама она ничего не ставит: вердикт — дело человека.
 */
function TriageNote({
  info,
  verdict,
  full,
  onSelect,
  onAccept,
}: {
  info: { triage: RowTriage; aiNote: string; known: boolean }
  verdict: ReviewTaskVerdict
  /** Строка выбрана — пояснение целиком, а не одной строкой. */
  full: boolean
  onSelect: () => void
  /** Нажали «Поставить …»: что записать, решает `acceptSuggestionPatch`. */
  onAccept: (suggested: TriageSuggestion) => void
}) {
  const { triage } = info
  if (!triage.reason) return null
  const tag = REASON_TAG[triage.reason]
  const text = triageReasonText(info)
  const check = triage.rootCheck
  const suggested = triage.suggested
  return (
    <div
      data-testid="review-task-triage"
      data-reason={triage.reason}
      onClick={onSelect}
      className="-mt-1 cursor-pointer space-y-1 pb-2 pl-[80px] pr-3 sm:pl-[84px] sm:pr-4"
    >
      <p className="flex min-w-0 items-baseline gap-1.5 text-xs leading-5 text-graphite-600">
        <span className={cn('shrink-0 rounded px-1.5 text-[11px] font-bold', tag.className)}>{tag.label}</span>
        <span
          data-testid="review-task-triage-text"
          title={full ? undefined : text}
          className={cn('min-w-0 flex-1', full ? 'break-words' : 'truncate')}
        >
          {text}
        </span>
      </p>
      {check && (
        <p
          data-testid="review-task-rootcheck"
          data-verdict={check.verdict}
          className={cn(
            'break-words text-xs leading-5',
            check.verdict === 'false_claim' ? 'text-verdict-part-ink' : 'text-graphite-600',
          )}
        >
          <b className="font-semibold">
            Система проверила: {check.value} {check.actual ? 'входит' : 'не входит'} в {check.interval}
          </b>
          {check.verdict === 'false_claim'
            ? ' — претензия, скорее всего, ложная.'
            : ' — здесь ИИ права по факту.'}
        </p>
      )}
      {suggested && suggested !== verdict && (
        <button
          type="button"
          data-testid="review-task-accept-suggested"
          data-verdict={suggested}
          onClick={event => { event.stopPropagation(); onAccept(suggested) }}
          className="rounded-md border border-graphite-300 bg-white px-2 py-0.5 text-xs font-semibold text-graphite-800 hover:border-primary-400 hover:text-primary-700"
        >
          Поставить «{REVIEW_TASK_VERDICT_LABEL[suggested]}»
        </button>
      )}
    </div>
  )
}

/** Полоска-сводка светофора и настройка «Зелёные: свёрнуты / раскрыты». */
function TriageStrip({
  yellow,
  green,
  preference,
  onPreference,
}: {
  yellow: number
  green: number
  preference: GreensPreference
  onPreference: (value: GreensPreference) => void
}) {
  const total = yellow + green
  const option = (value: GreensPreference, label: string) => (
    <button
      type="button"
      data-testid={`triage-pref-${value}`}
      aria-pressed={preference === value}
      onClick={() => onPreference(value)}
      className={cn(
        'rounded-full px-2 py-0.5 transition-colors',
        preference === value ? 'bg-primary-50 font-semibold text-primary-800' : 'text-graphite-500 hover:bg-graphite-100',
      )}
    >
      {label}
    </button>
  )
  return (
    <div data-testid="triage-strip" className="mb-1 space-y-1.5">
      <div aria-hidden className="flex h-2 overflow-hidden rounded-full bg-graphite-100">
        {total > 0 && (
          <>
            <i className="block bg-verdict-part" style={{ width: `${(yellow / total) * 100}%` }} />
            <i className="block bg-verdict-ok" style={{ width: `${(green / total) * 100}%` }} />
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-graphite-600">
        <span data-testid="triage-summary" className="inline-flex flex-wrap items-center gap-x-3">
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="h-2.5 w-2.5 rounded-[3px] bg-verdict-part" />
            <b className="tabular-nums text-graphite-900">{yellow}</b> проверить
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="h-2.5 w-2.5 rounded-[3px] bg-verdict-ok" />
            <b className="tabular-nums text-graphite-900">{green}</b> ИИ: верно
          </span>
        </span>
        <span role="group" aria-label="Зелёные задания" className="inline-flex items-center gap-0.5">
          <span className="mr-0.5">Зелёные:</span>
          {option('folded', 'свёрнуты')}
          {option('open', 'раскрыты')}
        </span>
      </div>
    </div>
  )
}

/** Одна плашка вместо зелёных строк: «✓ N заданий — ИИ: верно, ответ совпал». */
function GreenFold({ count, open, onToggle }: { count: number; open: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      data-testid="triage-green-fold"
      aria-expanded={open}
      onClick={onToggle}
      className="flex w-full items-center justify-between gap-3 border-t border-graphite-200 bg-verdict-ok-tint px-3 py-2.5 text-left text-[13px] font-semibold text-verdict-ok-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary-600 sm:px-4"
    >
      <span className="min-w-0">
        <span className="block">
          ✓ {count} {plural(count, 'задание', 'задания', 'заданий')} — ИИ: верно, ответ совпал с эталоном
        </span>
        <small className="block text-xs font-medium opacity-85">
          Можно не смотреть. В ваших проверках ИИ здесь ошибся в 5 случаях из 100.
        </small>
      </span>
      <span className="shrink-0">{open ? 'Свернуть ↑' : 'Показать ↓'}</span>
    </button>
  )
}
