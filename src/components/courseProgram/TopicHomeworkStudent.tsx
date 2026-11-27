import './homeworkMotion.css'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Check, Camera, ChevronDown, ChevronLeft, ChevronRight, FileText, Images, Loader2, Upload,
} from 'lucide-react'
import { useTopicHomework } from '@/hooks/useTopicHomework'
import { useCoarsePointer } from '@/hooks/useCoarsePointer'
import { PREVIEW_NOOP_MESSAGE, usePreviewMode } from '@/store/staffModeStore'
import { supabase } from '@/lib/supabase'
import { Button } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { SignedFileLink } from '@/components/ui/SignedFileLink'
import { AttemptAnnotationOverlay } from './AttemptAnnotationOverlay'
import { AttemptFeedback, type OpenPageTarget } from './AttemptFeedback'
import { HomeworkTaskPhotos } from './HomeworkTaskPhotos'
import { ReviewTaskList } from './ReviewTaskList'
import { TopicMaterialContent, WorksheetMaterialCard } from './TopicMaterialItems'
import type { TopicMaterial } from '@/lib/topicMaterialItems'
import { useReviewTasksOfAttempts } from '@/hooks/useHomeworkReviewTasks'
import { useAttemptNotes } from '@/hooks/useAttemptNotes'
import { plural } from '@/lib/plural'
import { attemptPdfReportFrom } from '@/lib/attemptPdfReport'
import { useAuthStore } from '@/store/authStore'
import { captureAuthOperation, useConfirmedStudentId } from '@/lib/draftIdentity'
import { clearStudentDraft, holdDraftReload, readStudentDraft, saveStudentDraft, studentDraftKey, useDraftFiles } from '@/lib/studentDrafts'
import { DraftFilesStatus } from '@/components/student/DraftFilesStatus'
import {
  ATTEMPT_STATUS_LABEL,
  ATTEMPT_STATUS_TONE,
  HOMEWORK_FILE_ACCEPT,
  TOPIC_HOMEWORK_ATTEMPTS_BUCKET,
  TOPIC_HOMEWORK_BUCKET,
  acceptedAttempt,
  activeAttempt,
  attemptsNewestFirst,
  canStartNewAttempt,
  dueUrgency,
  formatBytes,
  formatDue,
  gradeScaleMax,
  missingHomeworkPhotoNumbers,
  isOverdue,
  latestReview,
  moveItem,
  namePastedFile,
  splitHomeworkFiles,
} from '@/lib/topicHomework'
import { cn } from '@/utils/cn'
import { FileChip } from '@/components/shared/FileChip'
import { extractStoragePath, getSignedFileUrl } from '@/lib/storage'
import type { RejectedHomeworkFile, TopicHomeworkAttemptFileRow } from '@/lib/topicHomework'

/**
 * Вход в камеру устройства — один и тот же для кнопки «Снять фото» (§159) и
 * для «Сфотографировать» в сообщении об отклонённом файле (§173). Здесь
 * намеренно `image/*`, а не точный `HOMEWORK_FILE_ACCEPT`: камера из
 * браузера RAW не снимает, а точный список ей только мешает. Снимок всё
 * равно проходит через `uploadPicked` и тот же гейт по формату.
 */
export function CameraInput({
  testId, ariaLabel, disabled, onPick,
}: {
  testId: string
  ariaLabel: string
  disabled: boolean
  onPick: (files: File[]) => Promise<void>
}) {
  return (
    <input
      data-testid={testId}
      type="file"
      accept="image/*"
      capture="environment"
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={async e => {
        const picked = Array.from(e.target.files ?? [])
        e.target.value = ''
        await onPick(picked)
      }}
      className="hidden"
    />
  )
}


function worksheetNumber(title: string | null): string | undefined {
  return title?.trim().match(/^(?:(?:задание|задача)\s+)?(?:№\s*)?(\d+(?:\.\d+)?)(?=$|\s|[):—–-]|\.(?!\d))/i)?.[1]
}

/**
 * Ученический блок ДЗ темы.
 *
 * Черновик ДЗ и чужие попытки сюда не приходят — их отсекает RLS вместе
 * с `topics.available_from`. Клиент ничего не перепроверяет: скрытие кнопки
 * «Сдать заново» после принятия — это UX, а запрет держит триггер в БД.
 */
export function TopicHomeworkStudent({
  topicId, courseId, className, solution, onOpenSolution, onSubmitted, worksheetMaterials = [], workPlanRepeatItemId, allowSubmission = true,
}: {
  topicId: string
  courseId?: string | null
  className?: string
  allowSubmission?: boolean
  workPlanRepeatItemId?: string | null
  worksheetMaterials?: readonly TopicMaterial[]
  /**
   * §239. Состояние «Решения ДЗ» темы (`useTopicSolutionState` страницы темы):
   * после «Принято» разбор ведёт к авторскому решению. Нет — строки нет.
   */
  solution?: { unlocked: boolean; hasSolution: boolean } | null
  /** §239. Переключить страницу темы на раздел «Решение ДЗ». */
  onOpenSolution?: () => void
  onSubmitted?: () => void
}) {
  // Предпросмотр глазами ученика (§178): блок в состоянии «не сдано», кнопка
  // сдачи видна, но выключена; хук в этой ветке попыток не читает и не пишет.
  const preview = usePreviewMode()
  const {
    homework, files, attempts, attemptFiles, reviews, loading, error,
    startAttempt, uploadAttemptFiles, removeAttemptFile, reorderAttemptFiles, submitAttempt, reload,
  } = useTopicHomework(topicId, { preview, ...(workPlanRepeatItemId ? { workPlanRepeatItemId } : {}) })

  const coarse = useCoarsePointer()
  const [busy, setBusy] = useState(false)
  const [confirmPartial, setConfirmPartial] = useState(false)
  const [activePhotoNumber, setActivePhotoNumber] = useState<string | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const [uploads, setUploads] = useState<{ name: string; percent: number }[]>([])
  const uploadingFiles = uploads.length > 0
  const photosUploading = useRef(false)
  /**
   * Файлы, которые платформа не покажет преподавателю (DNG и прочее, §173).
   * Отдельно от `localError`: это не сбой, а объяснение с действием —
   * рядом с текстом стоит «Сфотографировать». Остальная пачка грузится.
   */
  const [rejected, setRejected] = useState<RejectedHomeworkFile[]>([])

  const [annotatedAttempts, setAnnotatedAttempts] = useState<Set<string>>(new Set())
  /**
   * Просмотр страницы с пометками. §239: открывается сразу на нужной странице
   * (и рамке) — с вырезки под заданием, миниатюры или «Вся страница →».
   */
  const [viewingMarks, setViewingMarks] = useState<({ attemptId: string } & Partial<OpenPageTarget>) | null>(null)
  /** §239. Раскрытые строки «Прошлых попыток». */
  const [openHistory, setOpenHistory] = useState<Set<string>>(new Set())
  const [dragOver, setDragOver] = useState(false)
  const attemptIdsKey = attempts.map(a => a.id).sort().join(',')
  /**
   * §199. Таблица проверки по заданиям. Гейт «только после вердикта» держит
   * политика: до вердикта база не отдаёт ни строки, и блока нет сам собой.
   */
  const reviewTaskIds = useMemo(() => (attemptIdsKey ? attemptIdsKey.split(',') : []), [attemptIdsKey])
  const reviewTasks = useReviewTasksOfAttempts(reviewTaskIds)
  /**
   * §209. Замечания преподавателя — это рамки на работе, привязанные к
   * заданиям. Без них блок «По заданиям» показывал бы ученику только старое
   * поле `note`, то есть всё написанное после §209 пропало бы у него с
   * экрана. Только опубликованные: черновик проверки ученику не показывают
   * нигде, и здесь то же правило, что в аннотаторе.
   */
  const notesOfAttempt = useAttemptNotes(
    reviewTaskIds,
    useCallback(
      (id: string) => attemptFiles
        .filter(f => f.attempt_id === id)
        .map(f => extractStoragePath(f.storage_path, TOPIC_HOMEWORK_ATTEMPTS_BUCKET) ?? f.storage_path),
      [attemptFiles],
    ),
  )
  /** §206. Своё имя — для шапки скачиваемого PDF и для имени файла. */
  const myName = useAuthStore(s => s.profile?.full_name) || 'Ученик'
  const userId = useConfirmedStudentId()
  const scope = [preview ? null : userId, courseId, topicId, homework?.id, workPlanRepeatItemId ?? 'standard'] as const
  const uploadTaskKey = studentDraftKey('topic-homework-task', ...scope)
  const [pendingUpload, keepUpload, restoration] = useDraftFiles(studentDraftKey('topic-homework-files', ...scope))
  const filesReady = restoration.phase === 'ready'

  useEffect(() => {
    const ids = attemptIdsKey ? attemptIdsKey.split(',') : []
    if (ids.length === 0) {
      setAnnotatedAttempts(new Set())
      return
    }
    let cancelled = false
    ;(async () => {
      const { data } = await (supabase as any)
        .from('annotation_sets')
        .select('attempt_id')
        .in('attempt_id', ids)
        .eq('status', 'published')
      if (cancelled) return
      setAnnotatedAttempts(new Set((data ?? []).map((r: { attempt_id: string }) => r.attempt_id)))
    })()
    return () => { cancelled = true }
  }, [attemptIdsKey])

  async function run(fn: () => Promise<unknown>) {
    const releaseReload = holdDraftReload()
    setBusy(true)
    setLocalError(null)
    try {
      await fn()
    } catch (e: any) {
      setLocalError(e?.message ?? 'Не удалось выполнить действие')
    } finally {
      releaseReload()
      setBusy(false)
    }
  }

  const uploadPicked = useCallback(
    async (attemptId: string | null, incoming: File[], { fromPaste = false, photoTaskNumber, retry = false }: {
      fromPaste?: boolean; photoTaskNumber?: string; retry?: boolean
    } = {}) => {
      if (!allowSubmission || !filesReady || incoming.length === 0 || photosUploading.current) return
      if (pendingUpload.length && !retry) {
        setLocalError('Сначала повторите загрузку сохранённых файлов или уберите их.')
        return
      }
      // Гейт по формату — ДО сжатия и до Storage. Отклонённый файл не
      // «выбран»: он не попадает ни в прогресс, ни в uploadAttemptFiles;
      // остальные из той же пачки идут как обычно.
      const { accepted, rejected: bad } = splitHomeworkFiles(incoming)
      const picked = fromPaste ? accepted.map(namePastedFile) : accepted

      setRejected(bad)
      setLocalError(null)
      if (picked.length === 0) return

      const releaseReload = holdDraftReload()
      const assertAccount = captureAuthOperation()
      saveStudentDraft(uploadTaskKey, photoTaskNumber ?? '')
      keepUpload(picked)
      photosUploading.current = true
      setUploads(picked.map(f => ({ name: f.name, percent: 0 })))
      try {
        const id = attemptId ?? await startAttempt(false)
        assertAccount()
        if (!id) return
        const onProgress = (index: number, percent: number) => {
          setUploads(prev => prev.map((u, i) => (i === index ? { ...u, percent } : u)))
          if (percent === 100) keepUpload(picked.slice(index + 1))
        }
        if (photoTaskNumber) await uploadAttemptFiles(id, picked, onProgress, photoTaskNumber)
        else await uploadAttemptFiles(id, picked, onProgress)
        assertAccount()
        keepUpload([])
        clearStudentDraft(uploadTaskKey)
      } catch (err: any) {
        setLocalError(err?.message ?? 'Не удалось загрузить файлы')
      } finally {
        releaseReload()
        photosUploading.current = false
        setUploads([])
        if (!attemptId) reload()
      }
    },
    [allowSubmission, filesReady, reload, startAttempt, uploadAttemptFiles, keepUpload, pendingUpload.length, uploadTaskKey],
  )

  const draftAttempt = attempts.find(a => a.status === 'draft') ?? null
  const draftAttemptId = draftAttempt?.id ?? null
  const draftHasPhotoTasks = !!draftAttempt?.photo_task_numbers?.length

  useEffect(() => {
    if (!allowSubmission || !draftAttemptId || uploadingFiles || draftHasPhotoTasks) return
    function onPaste(e: ClipboardEvent) {
      const target = e.target as HTMLElement | null
      if (target && /^(INPUT|TEXTAREA)$/.test(target.tagName)) return
      const files = Array.from(e.clipboardData?.files ?? [])
      if (files.length === 0) return
      e.preventDefault()
      void uploadPicked(draftAttemptId!, files, { fromPaste: true })
    }
    document.addEventListener('paste', onPaste)
    return () => document.removeEventListener('paste', onPaste)
  }, [allowSubmission, draftAttemptId, draftHasPhotoTasks, uploadingFiles, uploadPicked])

  if (loading && (!activePhotoNumber || !homework)) {
    return (
      <div className={cn('flex items-center gap-2 py-6 text-sm text-gray-400', className)}>
        <Loader2 size={16} className="animate-spin" />
        Загрузка задания…
      </div>
    )
  }

  if (!homework) return null

  const active = activeAttempt(attempts)
  const accepted = acceptedAttempt(attempts)
  const taskFile = files[0] ?? null
  const draftFiles = active ? attemptFiles.filter(f => f.attempt_id === active.id) : []
  const existingAttempt = active ?? accepted
  const photoNumbers = (existingAttempt ? existingAttempt.photo_task_numbers : homework.photo_task_numbers) ?? []
  const photoMode = allowSubmission && photoNumbers.length > 0
  const photoFiles = active ? draftFiles : accepted ? attemptFiles.filter(file => file.attempt_id === accepted.id) : []
  const missingPhotoNumbers = missingHomeworkPhotoNumbers(photoNumbers, photoFiles)
  const missingPhotoCount = missingPhotoNumbers.length
  const selectedNumber = activePhotoNumber && photoNumbers.includes(activePhotoNumber)
    ? activePhotoNumber
    : (missingPhotoNumbers[0] ?? photoNumbers[0])
  const remainingWorksheet = worksheetMaterials.filter(material => !photoNumbers.includes(worksheetNumber(material.title) ?? ''))
  const selectedMaterials = selectedNumber ? worksheetMaterials.filter(material => worksheetNumber(material.title) === selectedNumber) : []
  const selectedWorksheet = selectedMaterials.length > 0 ? selectedMaterials : remainingWorksheet.filter(material => {
    const number = worksheetNumber(material.title)
    return !number || (material.kind === 'file' && selectedNumber?.startsWith(number + '.'))
  })
  const pendingFilesFeedback = !preview && !uploadingFiles && pendingUpload.length > 0 && (
    <div className="my-2 flex flex-wrap items-center gap-2 text-sm">
      <span>Файлов в черновике: {pendingUpload.length}</span>
      <button type="button" className="underline" onClick={() => void uploadPicked(draftAttemptId, pendingUpload, {
        retry: true, photoTaskNumber: readStudentDraft(uploadTaskKey, '') || undefined,
      })}>Повторить загрузку</button>
      <button type="button" className="underline" onClick={() => {
        keepUpload([])
        clearStudentDraft(uploadTaskKey)
      }}>Убрать файлы из черновика</button>
    </div>
  )
  const photoFeedback = (
    <>
      {uploadingFiles && (
        <p className="text-sm tabular-nums text-gray-600" role="status">
          Загрузка файлов… {Math.round(uploads.reduce((total, file) => total + file.percent, 0) / uploads.length)}%
        </p>
      )}
      {photoMode && (localError || error) && (
        <p className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">{localError || error}</p>
      )}
      {pendingFilesFeedback}
      {rejected.length > 0 && (
        <p className="text-sm text-amber-800" role="alert">
          {Array.from(new Set(rejected.map(file => file.problem))).join(' ')}
        </p>
      )}
    </>
  )

  function submitPhotos(allowMissing: boolean) {
    setConfirmPartial(false)
    if (!filesReady || photosUploading.current) return
    if (pendingUpload.length) {
      setLocalError('Сначала завершите загрузку файлов из черновика.')
      return
    }
    void run(async () => {
      const id = draftAttemptId ?? await startAttempt(false)
      if (!id) return
      try {
        await submitAttempt(id, allowMissing)
      } catch (error) {
        if (!draftAttemptId) reload()
        throw error
      }
      onSubmitted?.()
    })
  }

  const gradeMax = gradeScaleMax(homework.grade_scale)

  /**
   * §239. Попытка, у которой показывается «Разбор»: последняя проверенная.
   * Если после неё уже отправлена новая — разбирать нечего, ждём проверки, и
   * проверенная уходит в «Прошлые попытки». Начатый черновик разбор не
   * прячет: по нему и исправляют.
   */
  const newestFirst = attemptsNewestFirst(attempts)
  const latestReviewed = newestFirst.find(a => a.status === 'accepted' || a.status === 'returned_for_revision') ?? null
  const featured = latestReviewed && !newestFirst.some(a => a.attempt_number > latestReviewed.attempt_number && a.status === 'submitted')
    ? latestReviewed
    : null
  const pastAttempts = newestFirst.filter(a => a.id !== featured?.id && a.status !== 'draft')
  const canResubmit = allowSubmission && canStartNewAttempt(attempts) && attempts.length > 0

  // Определяем состояние шагов
  const submittedOrBetter = attempts.some(a => ['submitted', 'accepted', 'returned_for_revision'].includes(a.status))
  const stepSubmitted = submittedOrBetter ? 'done' : (active ? 'current' : 'future')

  const acceptedOrReturned = attempts.some(a => ['accepted', 'returned_for_revision'].includes(a.status))
  const stepReviewed = acceptedOrReturned ? 'done' : (active?.status === 'submitted' ? 'current' : 'future')

  // Срок
  const urgency = dueUrgency(homework.due_at)
  // §239. У проверенной работы срок живёт в итоге разбора («Пересдать до …»)
  // — второй баннер про тот же срок над ним был бы повтором.
  const showDeadlineBanner = allowSubmission && urgency.level !== 'none' && (active ? active.status === 'draft' : !featured)

  function pluralizeDays(n: number): string {
    if (n % 10 === 1 && n % 100 !== 11) return 'день'
    if (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20)) return 'дня'
    return 'дней'
  }

  function getDeadlineText(): string {
    switch (urgency.level) {
      case 'calm':
        return `осталось ${urgency.days} ${pluralizeDays(urgency.days)}`
      case 'soon':
        if (urgency.days === 0) return 'сдать сегодня'
        return `осталось ${urgency.days} ${pluralizeDays(urgency.days)}`
      case 'overdue':
        if (urgency.days === 0) return 'срок истёк сегодня'
        return `просрочено на ${urgency.days} ${pluralizeDays(urgency.days)}`
      default:
        return ''
    }
  }

  function getDeadlineTone(): { bg: string; text: string; sub: string } {
    switch (urgency.level) {
      case 'calm':
        return { bg: 'bg-gray-50', text: 'text-gray-900', sub: 'text-gray-500' }
      case 'soon':
        return { bg: 'bg-amber-50', text: 'text-amber-900', sub: 'text-amber-700' }
      case 'overdue':
        return { bg: 'bg-red-50', text: 'text-red-900', sub: 'text-red-700' }
      default:
        return { bg: '', text: '', sub: '' }
    }
  }

  const tone = getDeadlineTone()

  /**
   * §239. «Прошлые попытки» — по строке на попытку (номер, статус, дата);
   * раскрытие показывает то же, что показывала лента до §239: файлы,
   * комментарий, таблицу, «Пометки учителя». Верный ответ в таблице —
   * только у принятой попытки: до принятия его не видно и в разборе.
   */
  function renderHistory(title: string) {
    return (
      <div data-testid="hw-history" className="flex flex-col gap-2">
        <h3 className="px-0.5 pt-1 text-[11px] font-extrabold uppercase tracking-[0.08em] text-graphite-500">{title}</h3>
        <ul className="overflow-hidden rounded-2xl bg-white ring-1 ring-graphite-200">
          {pastAttempts.map(a => {
            const open = openHistory.has(a.id)
            const date = a.submitted_at
              ? new Date(a.submitted_at).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })
              : null
            return (
              <li key={a.id} data-testid="hw-history-row" className="border-t border-graphite-100 first:border-t-0">
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => setOpenHistory(prev => {
                    const next = new Set(prev)
                    if (next.has(a.id)) next.delete(a.id)
                    else next.add(a.id)
                    return next
                  })}
                  className="flex w-full items-center gap-2.5 px-3.5 py-3 text-left text-[13px]"
                >
                  <b className="font-bold text-graphite-900">Попытка №{a.attempt_number}</b>
                  <span className={cn('rounded-full px-2 py-0.5 text-xs font-semibold', ATTEMPT_STATUS_TONE[a.status])}>
                    {ATTEMPT_STATUS_LABEL[a.status]}
                  </span>
                  {date && <span className="ml-auto text-xs text-graphite-500">{date}</span>}
                  <ChevronDown
                    size={15}
                    className={cn('shrink-0 text-graphite-400 transition-transform', !date && 'ml-auto', open && 'rotate-180')}
                  />
                </button>
                {open && <div className="px-3.5 pb-3.5">{renderAttemptDetails(a)}</div>}
              </li>
            )
          })}
        </ul>
      </div>
    )
  }

  function renderAttemptDetails(a: (typeof attempts)[number]) {
    const review = latestReview(reviews, a.id)
    const attFiles = attemptFiles.filter(f => f.attempt_id === a.id)
    return (
      <div>
        {a.submitted_at && (
          <div className="text-xs text-gray-400">
            {new Date(a.submitted_at).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })}, {new Date(a.submitted_at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}
          </div>
        )}
        {attFiles.length > 0 && (
          <div className="flex flex-wrap gap-2 mt-2">
            {attFiles.map(f => (
              <SignedFileLink
                key={f.id}
                bucket={TOPIC_HOMEWORK_ATTEMPTS_BUCKET}
                url={f.storage_path}
                className="inline-flex max-w-full min-w-0 items-center gap-2 border border-gray-200 bg-white rounded-2xl px-2.5 py-1.5 text-xs hover:border-primary-300"
              >
                <FileChip
                  name={f.file_name}
                  className="gap-2 text-gray-700"
                  leading={(
                    <span className={cn(
                      'flex-none w-5 h-5 rounded-md flex items-center justify-center text-xs font-bold text-white',
                      f.mime_type?.startsWith('image/') ? 'bg-blue-500' : 'bg-red-500'
                    )}>
                      {f.mime_type?.startsWith('image/') ? 'IMG' : 'PDF'}
                    </span>
                  )}
                />
              </SignedFileLink>
            ))}
          </div>
        )}
        {review?.comment && (
          <div className="mt-2.5 rounded-2xl bg-graphite-50 px-3 py-2 text-xs text-graphite-700">
            <div className="font-bold">Комментарий учителя:</div>
            <div className="whitespace-pre-wrap break-words">{review.comment}</div>
          </div>
        )}
        <ReviewTaskList
          rows={reviewTasks.filter(t => t.attempt_id === a.id)}
          notes={notesOfAttempt(a.id)}
          hideExpected={a.status !== 'accepted'}
          className="mt-2.5"
        />
        {annotatedAttempts.has(a.id) && (
          <button
            type="button"
            data-testid="hw-view-marks-button"
            onClick={() => setViewingMarks({ attemptId: a.id })}
            className="mt-2 inline-flex items-center gap-1.5 rounded-2xl border border-primary-100 bg-primary-50 px-3 py-2 text-xs font-semibold text-primary-700 hover:border-primary-200"
          >
            ✏ Пометки учителя
          </button>
        )}
      </div>
    )
  }

  return (
    <div className={cn('rounded-2xl border border-gray-200 bg-white p-5', className)}>
      {/* ── Шапка ── */}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="text-base font-semibold text-gray-900">{homework.title}</h2>
        {accepted && (
          <span className={cn('rounded-md px-2 py-0.5 text-xs font-medium', ATTEMPT_STATUS_TONE.accepted)}>
            {ATTEMPT_STATUS_LABEL.accepted}
          </span>
        )}
        {allowSubmission && formatDue(homework.due_at) && (
          <span className="ml-auto text-xs text-gray-500">{formatDue(homework.due_at)}</span>
        )}
      </div>

      {/* ── Инструкция ── */}
      {homework.instructions && (
        <p className="mb-3 whitespace-pre-wrap break-words text-sm leading-relaxed text-gray-700">{homework.instructions}</p>
      )}

      {/* ── Полоса шагов ── */}
      <div hidden={!allowSubmission && !submittedOrBetter} data-testid="hw-steps" className={cn('mb-4 items-center gap-0', (allowSubmission || submittedOrBetter) && 'flex')}>
        {/* Шаг 1: Выдано */}
        <div className="flex items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center rounded-full bg-emerald-600 text-sm font-semibold text-white border-2 border-emerald-600">✓</div>
          <span className="text-xs font-semibold text-emerald-700">Выдано</span>
        </div>

        {/* Полоса 1 */}
        <div className="flex-1 mx-2 h-0.5 bg-emerald-600"></div>

        {/* Шаг 2: Сдано */}
        <div className="flex items-center gap-2">
          <div className={cn(
            'flex h-6 w-6 items-center justify-center rounded-full text-sm font-semibold border-2',
            stepSubmitted === 'done'
              ? 'bg-emerald-600 border-emerald-600 text-white'
              : stepSubmitted === 'current'
                ? 'border-primary-500 text-primary-600 bg-white'
                : 'border-gray-200 text-gray-400 bg-white'
          )}>
            {stepSubmitted === 'done' ? '✓' : '2'}
          </div>
          <span className={cn(
            'text-xs font-semibold',
            stepSubmitted === 'done'
              ? 'text-emerald-700'
              : stepSubmitted === 'current'
                ? 'text-primary-700'
                : 'text-gray-400'
          )}>
            Сдано
          </span>
        </div>

        {/* Полоса 2 */}
        <div className={cn(
          'flex-1 mx-2 h-0.5',
          stepReviewed === 'done' ? 'bg-emerald-600' : 'bg-gray-200'
        )}></div>

        {/* Шаг 3: Проверено */}
        <div className="flex items-center gap-2">
          <div className={cn(
            'flex h-6 w-6 items-center justify-center rounded-full text-sm font-semibold border-2',
            stepReviewed === 'done'
              ? 'bg-emerald-600 border-emerald-600 text-white'
              : stepReviewed === 'current'
                ? 'border-primary-500 text-primary-600 bg-white'
                : 'border-gray-200 text-gray-400 bg-white'
          )}>
            {stepReviewed === 'done' ? '✓' : '3'}
          </div>
          <span className={cn(
            'text-xs font-semibold',
            stepReviewed === 'done'
              ? 'text-emerald-700'
              : stepReviewed === 'current'
                ? 'text-primary-700'
                : 'text-gray-400'
          )}>
            Проверено
          </span>
        </div>
      </div>

      {/* ── Баннер срока ── */}
      {showDeadlineBanner && (
        <div data-testid="hw-deadline-banner" className={cn('mt-4 flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-xl px-4 py-3', tone.bg)}>
          <span className={cn('text-base font-bold', tone.text)}>
            {/* +T00:00:00 — иначе голая дата парсится как полночь UTC и в
                отрицательных поясах уезжает на день назад */}
            Срок: {homework.due_at ? new Date(homework.due_at.slice(0, 10) + 'T00:00:00').toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' }) : ''}
          </span>
          <span className={cn('text-sm font-medium', tone.sub)}>
            {getDeadlineText()}
          </span>
        </div>
      )}

      {!photoMode && (error || localError) && (
        <div className="mt-3 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-700">{localError || error}</div>
      )}
      <DraftFilesStatus {...restoration} />
      {!photoMode && pendingFilesFeedback}

      {remainingWorksheet.length > 0 && (
        <div className="mt-4 space-y-3">
          {remainingWorksheet.map(material => (
            <WorksheetMaterialCard key={material.id} material={material} topicId={topicId} countView={!preview} />
          ))}
        </div>
      )}

      {/* ── Условие ── */}
      {taskFile && (
        <div className="mt-4">
          <div className="text-xs font-semibold uppercase tracking-widest text-gray-400 mb-3">Условие</div>
          <SignedFileLink
            bucket={TOPIC_HOMEWORK_BUCKET}
            url={taskFile.storage_path}
            className="flex items-center gap-3 border border-gray-200 bg-gray-50 rounded-2xl p-3 text-decoration-none hover:border-primary-500"
          >
            <div className="flex-none w-11 h-11 rounded-2xl bg-red-500 flex items-center justify-center text-xs font-extrabold text-white">PDF</div>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold text-gray-900 truncate">{taskFile.original_filename}</div>
              <div className="text-xs text-gray-400 mt-0.5">
                PDF · {formatBytes(taskFile.size_bytes) && <span>({formatBytes(taskFile.size_bytes)})</span>}
              </div>
            </div>
          </SignedFileLink>
        </div>
      )}

      {photoMode && (
        <div className="mt-4 space-y-3">
          <ConfirmDialog
            open={confirmPartial && filesReady}
            title="Отправить работу на проверку?"
            text={`Без решения: ${missingPhotoCount} ${plural(missingPhotoCount, 'задание', 'задания', 'заданий')} из ${photoNumbers.length}.`}
            cancelLabel="Продолжить решать"
            confirmLabel="Всё равно сдать"
            onCancel={() => setConfirmPartial(false)}
            onConfirm={() => submitPhotos(true)}
          />
          <HomeworkTaskPhotos
            numbers={photoNumbers}
            files={photoFiles}
            selected={selectedNumber}
            condition={selectedWorksheet.length > 0 ? selectedWorksheet.map(material => (
              <TopicMaterialContent key={material.id} material={material} topicId={topicId} countView={!preview} homeworkCondition />
            )) : taskFile ? (
              <SignedFileLink bucket={TOPIC_HOMEWORK_BUCKET} url={taskFile.storage_path} className="inline-flex min-h-11 items-center gap-2 text-sm font-medium text-primary-700">
                <FileText size={17} aria-hidden /> Открыть рабочий лист
              </SignedFileLink>
            ) : null}
            feedback={photoFeedback}
            readOnly={!!accepted || (!!active && active.status !== 'draft')}
            disabled={busy || loading || uploadingFiles || preview || !filesReady}
            onSelect={number => {
              setActivePhotoNumber(number)
              if (!uploadingFiles) {
                setRejected([])
                setLocalError(null)
              }
            }}
            onPick={(number, picked) => {
              setActivePhotoNumber(number)
              return uploadPicked(draftAttemptId, picked, { photoTaskNumber: number })
            }}
            onDelete={file => run(() => removeAttemptFile(file.id, file.storage_path))}
          />
          {!accepted && (!active || active.status === 'draft') && (
            <Button
              data-testid="hw-submit-attempt"
              className="w-full"
              onClick={() => {
                if (missingPhotoCount) setConfirmPartial(true)
                else submitPhotos(false)
              }}
              loading={busy}
              disabled={loading || uploadingFiles || preview || !filesReady}
            >
              Сдать работу
            </Button>
          )}
        </div>
      )}

      {/* ── Сборка сдачи (только если есть черновик) ── */}
      {allowSubmission && !photoMode && active && active.status === 'draft' && (
        <div className="mt-4">
          {/* Заголовок с числом страниц */}
          <div className="text-xs font-semibold uppercase tracking-widest text-gray-400 mb-3">
            Моя работа{draftFiles.length > 0 ? ` · ${plural(draftFiles.length, 'страница', 'страницы', 'страниц')}` : ''}
          </div>

          {/*
            Файл не того формата (§173). Не красная «ошибка», а объяснение с
            выходом: текст без технических слов и тут же «Сфотографировать» —
            тот же вход в камеру, что и у кнопки «Снять фото». Стоит НАД
            кнопками выбора: ученик видит причину раньше, чем попробует ещё раз.
            Одинаковые причины схлопнуты: восемь DNG — одно объяснение, а не
            восемь.
          */}
          {rejected.length > 0 && (
            <div
              data-testid="hw-rejected-files"
              role="alert"
              className="mb-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-900"
            >
              {Array.from(new Set(rejected.map(r => r.problem))).map(problem => (
                <p key={problem}>{problem}</p>
              ))}
              <p className="mt-1 text-xs text-amber-700 break-words">
                Не приложено: {rejected.map(r => r.file.name).join(', ')}
              </p>
              <label
                data-testid="hw-retake-button"
                className={cn(
                  'mt-2 inline-flex min-h-11 items-center gap-1.5 rounded-xl border px-3 py-2 text-sm font-semibold',
                  uploadingFiles
                    ? 'cursor-not-allowed border-amber-200 bg-amber-50 text-amber-700 opacity-60'
                    : 'cursor-pointer border-amber-300 bg-white text-amber-900 hover:border-amber-400',
                )}
              >
                <Camera size={16} />
                Сфотографировать
                <CameraInput
                  testId="hw-retake-input"
                  ariaLabel="Сфотографировать заново"
                  disabled={uploadingFiles || !filesReady}
                  onPick={picked => uploadPicked(active.id, picked)}
                />
              </label>
            </div>
          )}

          {coarse ? (
            <>
              {/*
                На телефоне кнопки съёмки стоят ПЕРВЫМИ, а сетка страниц растёт
                под ними, а не над. Ученик снимает тетрадь постранично: нажал —
                снял — нажал ещё раз; если кнопка съезжает вниз с каждой новой
                миниатюрой, к третьей странице до неё надо прокручивать. Кнопка
                — не зона перетаскивания: html5 drag-and-drop и Ctrl+V на
                телефоне не работают вовсе, обещать их нечего.
              */}
              <div className="grid grid-cols-2 gap-3">
                <label
                  data-testid="hw-camera-button"
                  className={cn(
                    'flex min-h-11 flex-col items-center justify-center gap-1 rounded-2xl border-2 px-3 py-4 text-center transition-colors',
                    uploadingFiles
                      ? 'cursor-not-allowed border-gray-200 bg-gray-50 opacity-60'
                      : 'cursor-pointer border-primary-200 bg-primary-50 hover:border-primary-300',
                  )}
                >
                  <Camera size={22} className="text-primary-600" />
                  <span className="text-sm font-semibold text-primary-700">Снять фото</span>
                  {/*
                    Append, never replace: второй кадр дописывается в конец
                    существующих страниц — тем же uploadPicked, который и
                    добавляет файлы к попытке, а не пересоздаёт список.
                  */}
                  <CameraInput
                    testId="hw-camera-input"
                    ariaLabel="Снять фото страницы"
                    disabled={uploadingFiles || !filesReady}
                    onPick={picked => uploadPicked(active.id, picked)}
                  />
                </label>
                <label
                  data-testid="hw-gallery-button"
                  className={cn(
                    'flex min-h-11 flex-col items-center justify-center gap-1 rounded-2xl border-2 px-3 py-4 text-center transition-colors',
                    uploadingFiles
                      ? 'cursor-not-allowed border-gray-200 bg-gray-50 opacity-60'
                      : 'cursor-pointer border-gray-300 bg-white hover:border-primary-300 hover:bg-primary-50/30',
                  )}
                >
                  <Images size={22} className="text-gray-500" />
                  <span className="text-sm font-semibold text-gray-700">Выбрать из галереи</span>
                  <input
                    data-testid="hw-gallery-input"
                    type="file"
                    accept={HOMEWORK_FILE_ACCEPT}
                    multiple
                    disabled={uploadingFiles || !filesReady}
                    aria-label="Выбрать файлы работы"
                    onChange={async e => {
                      const picked = Array.from(e.target.files ?? [])
                      e.target.value = ''
                      await uploadPicked(active.id, picked)
                    }}
                    className="hidden"
                  />
                </label>
              </div>

              {/* Прогресс загрузки */}
              {uploadingFiles && (
                <ul className="mt-3 space-y-1.5">
                  {uploads.map((u, i) => (
                    <li key={`${u.name}-${i}`}>
                      <div className="flex items-center justify-between gap-2 text-xs text-gray-500">
                        <span className="truncate">{u.name}</span>
                        <span className="shrink-0 tabular-nums">{u.percent}%</span>
                      </div>
                      <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-gray-200">
                        <div
                          className="h-full rounded-full bg-primary-500 transition-all"
                          style={{ width: `${u.percent}%` }}
                        />
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              {/* Сетка миниатюр с перестановкой — растёт ниже кнопок */}
              {draftFiles.length > 0 && (
                <PageGrid
                  files={draftFiles}
                  disabled={busy || uploadingFiles}
                  coarse
                  onReorder={ids => run(() => reorderAttemptFiles(active.id, ids))}
                  onDelete={f => run(() => removeAttemptFile(f.id, f.storage_path))}
                />
              )}
            </>
          ) : (
            <>
              {/* Сетка миниатюр с перестановкой */}
              {draftFiles.length > 0 && (
                <PageGrid
                  files={draftFiles}
                  disabled={busy || uploadingFiles}
                  coarse={false}
                  onReorder={ids => run(() => reorderAttemptFiles(active.id, ids))}
                  onDelete={f => run(() => removeAttemptFile(f.id, f.storage_path))}
                />
              )}

              {/* Прогресс загрузки */}
              {uploadingFiles && (
                <ul className="mb-4 space-y-1.5">
                  {uploads.map((u, i) => (
                    <li key={`${u.name}-${i}`}>
                      <div className="flex items-center justify-between gap-2 text-xs text-gray-500">
                        <span className="truncate">{u.name}</span>
                        <span className="shrink-0 tabular-nums">{u.percent}%</span>
                      </div>
                      <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-gray-200">
                        <div
                          className="h-full rounded-full bg-primary-500 transition-all"
                          style={{ width: `${u.percent}%` }}
                        />
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              {/* Дропзона — перетаскивание и Ctrl+V нужны только там, где есть мышь/трекпад */}
              <label
                data-testid="hw-dropzone"
                data-dragging={dragOver}
                role="button"
                tabIndex={uploadingFiles || busy || !filesReady ? -1 : 0}
                aria-label="Прикрепить фото или PDF работы"
                aria-disabled={uploadingFiles || busy || !filesReady}
                aria-busy={uploadingFiles}
                onKeyDown={e => { if ((e.key === 'Enter' || e.key === ' ') && filesReady && !uploadingFiles && !busy) { e.preventDefault(); e.currentTarget.querySelector('input')?.click() } }}
                onDragOver={e => { e.preventDefault(); if (filesReady && !uploadingFiles && !busy) setDragOver(true) }}
                onDragLeave={() => setDragOver(false)}
                onDrop={async e => {
                  e.preventDefault()
                  setDragOver(false)
                  if (uploadingFiles || busy) return
                  await uploadPicked(active.id, Array.from(e.dataTransfer.files ?? []))
                }}
                className={cn(
                  'hw-file-drop flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed px-4 py-8 text-center transition-colors mt-4',
                  uploadingFiles
                    ? 'cursor-not-allowed border-gray-200 bg-gray-50 opacity-60'
                    : dragOver
                      ? 'cursor-copy border-primary-400 bg-primary-50'
                      : 'cursor-pointer border-gray-300 bg-white hover:border-primary-300 hover:bg-primary-50/30',
                )}
              >
                {uploadingFiles ? (
                  <>
                    <span className="hw-upload-mark" data-busy="true"><Loader2 size={26} className="animate-spin" /></span>
                    <span className="text-sm text-gray-500">Загрузка…</span>
                  </>
                ) : (
                  <>
                    <span className="hw-upload-mark" data-ready={draftFiles.length > 0}>{draftFiles.length > 0 ? <FileText /> : <Upload />}</span>
                    <div className="text-sm font-semibold text-gray-700">Перетащите фото или PDF — или нажмите, чтобы выбрать</div>
                    <div className="text-xs text-gray-400">Скриншот можно просто вставить: Ctrl+V</div>
                  </>
                )}
                <input
                  data-testid="hw-attempt-file-input"
                  type="file"
                  accept={HOMEWORK_FILE_ACCEPT}
                  multiple
                  disabled={uploadingFiles || busy || !filesReady}
                  aria-label="Файлы работы"
                  onChange={async e => {
                    const picked = Array.from(e.target.files ?? [])
                    e.target.value = ''
                    await uploadPicked(active.id, picked)
                  }}
                  className="hidden"
                />
              </label>
            </>
          )}

          {/* Кнопка отправления */}
          <div className="mt-4">
            <Button
              data-testid="hw-submit-attempt"
              className="w-full"
              onClick={() => {
                if (filesReady && !pendingUpload.length && !photosUploading.current) void run(() => submitAttempt(active.id))
              }}
              loading={busy}
              disabled={!filesReady || draftFiles.length === 0 || uploadingFiles || pendingUpload.length > 0}
              title={draftFiles.length === 0 ? 'Сначала прикрепите работу' : undefined}
            >
              Отправить на проверку
            </Button>
            {/*
              Подпись описывает ровно то, что умеет экран. До §113 здесь было
              обещание перетаскивания, которого не существовало ни в одном
              обработчике: стрелки называем первыми — они и есть основной способ.
              На телефоне перетаскивания нет вовсе (§159) — не упоминаем его.
            */}
            <small className="mt-2 block text-center text-gray-400">
              {plural(draftFiles.length, 'страница', 'страницы', 'страниц')}
              {draftFiles.length > 1 && (coarse ? ' · порядок меняется стрелками ← →' : ' · порядок меняется стрелками ← → или перетаскиванием')}
            </small>
          </div>

          <div className="text-xs text-gray-500 mt-2.5">
            После отправки страницы изменить нельзя — учитель получит их в этом порядке.
          </div>
        </div>
      )}

      {/* ── Сообщение "ждёт проверки" ── */}
      {active && active.status === 'submitted' && (
        <div className="hw-submitted mt-4" role="status">
          <span className="hw-upload-mark" aria-hidden="true"><Check /></span>
          <div><b className="block text-sm">Работа сдана</b><span className="text-sm text-gray-500">Работа отправлена, ждёт проверки преподавателя.</span></div>
        </div>
      )}

      {/*
        §239. Разбор последней проверенной попытки: итог, слово учителя,
        задания с кусками своей страницы, страницы с рамками. Кнопка пересдачи
        живёт в его итоге — вторая «Сдать заново» ниже была бы второй главной
        кнопкой на экране.
      */}
      {featured && (
        <AttemptFeedback
          homework={allowSubmission ? homework : { ...homework, due_at: null }}
          attempt={featured}
          review={latestReview(reviews, featured.id)}
          files={attemptFiles.filter(f => f.attempt_id === featured.id)}
          rows={reviewTasks.filter(t => t.attempt_id === featured.id)}
          resubmit={featured.status === 'returned_for_revision' && canResubmit && !photoMode ? {
            onClick: () => { void run(() => startAttempt()) },
            busy,
            disabled: preview,
            title: preview ? PREVIEW_NOOP_MESSAGE : undefined,
          } : null}
          resubmitNote={allowSubmission && featured.status === 'returned_for_revision' && active?.status === 'draft'
            ? 'Новая попытка уже начата — загрузи исправленные страницы выше и отправь.'
            : null}
          solution={solution?.unlocked && solution.hasSolution && onOpenSolution ? { onOpen: onOpenSolution } : null}
          onOpenPage={target => setViewingMarks({ attemptId: featured.id, ...target })}
          footer={pastAttempts.length > 0 ? renderHistory('Прошлые попытки') : null}
        />
      )}

      {/* ── Начать сдачу ── */}
      {allowSubmission && !photoMode && !active && !accepted && !(featured && canResubmit) && (
        <div className="mt-4">
          <Button
            data-testid="hw-start-attempt"
            onClick={() => run(() => startAttempt())}
            loading={busy}
            disabled={preview}
            title={preview ? PREVIEW_NOOP_MESSAGE : undefined}
          >
            <Upload size={15} />
            {attempts.length === 0 ? 'Загрузить работу' : 'Сдать заново'}
          </Button>
          {preview && (
            <p className="mt-2 text-xs text-amber-800">{PREVIEW_NOOP_MESSAGE}: ученик здесь загружает фото или PDF работы.</p>
          )}
        </div>
      )}

      {/* ── История попыток: без разбора — здесь, с разбором — в его конце ── */}
      {!featured && pastAttempts.length > 0 && (
        <div className="mt-4">{renderHistory('История попыток')}</div>
      )}

      {viewingMarks && (
        <AttemptAnnotationOverlay
          attemptId={viewingMarks.attemptId}
          files={attemptFiles.filter(f => f.attempt_id === viewingMarks.attemptId)}
          title={homework.title}
          subtitle="Пометки учителя — нажмите на рамку, чтобы прочитать замечание"
          readOnly
          initialPage={viewingMarks.page ?? null}
          initialRegionId={viewingMarks.regionId ?? null}
          // §206. Ученику кнопка «Скачать PDF» доступна только после вердикта:
          // решает `canDownloadAttemptPdf` по самому разбору, а не этот экран.
          pdfAudience="student"
          pdfReport={attemptPdfReportFrom({
            studentName: myName,
            homeworkTitle: homework.title,
            submittedAt: attempts.find(a => a.id === viewingMarks.attemptId)?.submitted_at ?? null,
            review: latestReview(reviews, viewingMarks.attemptId) ?? null,
            scoreMax: gradeMax,
            tasks: reviewTasks.filter(t => t.attempt_id === viewingMarks.attemptId),
            // §209. Свой ответ ученику не печатается — ни на экране, ни в
            // файле: ИИ читает почерк с ошибками, и «твой ответ: 0,375», когда
            // он написал другое, — спор на ровном месте.
            audience: 'student',
          })}
          onClose={() => setViewingMarks(null)}
        />
      )}
    </div>
  )
}

/**
 * Сетка страниц работы с перестановкой ДВУМЯ способами.
 *
 * Стрелки — основной: они работают с клавиатуры, на любом экране и не зависят
 * от точности жеста. Перетаскивание — второй, для тех, кому так быстрее.
 *
 * Перетаскивание сделано на Pointer Events, а не на HTML5 drag-and-drop:
 * html5-перетаскивание на тач-экране не работает вовсе, а подпись под кнопкой
 * обещает его всем. Один обработчик закрывает и мышь, и палец.
 *
 * Мышью можно тащить всю миниатюру, пальцем — только за ручку с номером
 * страницы: `touch-action: none` на всей плитке отняло бы у пальца прокрутку
 * страницы, а плитки маленькие и попасть мимо легко.
 */
export function PageGrid({
  files, disabled, deferPreviews = false, coarse, onReorder, onDelete,
}: {
  files: TopicHomeworkAttemptFileRow[]
  disabled: boolean
  deferPreviews?: boolean
  /** Указатель неточный (палец) — ручка перетаскивания скрыта, порядок только стрелками. */
  coarse: boolean
  onReorder: (orderedIds: string[]) => void
  onDelete: (file: TopicHomeworkAttemptFileRow) => void
}) {
  const gridRef = useRef<HTMLDivElement>(null)
  /** Идёт перетаскивание: откуда взяли и над какой позицией сейчас. */
  const [drag, setDrag] = useState<{ pointerId: number; from: number; over: number } | null>(null)

  // Пока тащим — показываем БУДУЩИЙ порядок, иначе непонятно, куда упадёт.
  // Номера страниц пересчитываются здесь же: они и есть подтверждение.
  const shown = drag ? moveItem(files, drag.from, drag.over) : files

  function indexAtPoint(x: number, y: number): number | null {
    const grid = gridRef.current
    if (!grid) return null
    const thumbs = Array.from(grid.querySelectorAll<HTMLElement>('[data-page-index]'))
    let nearest: { index: number; distance: number } | null = null

    for (const el of thumbs) {
      const index = Number(el.dataset.pageIndex)
      const rect = el.getBoundingClientRect()
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return index
      // Точное попадание — не всегда: между плитками есть зазоры, а палец
      // дрожит. Поэтому запасной вариант — ближайшая по центру.
      const dx = x - (rect.left + rect.width / 2)
      const dy = y - (rect.top + rect.height / 2)
      const distance = Math.hypot(dx, dy)
      if (!nearest || distance < nearest.distance) nearest = { index, distance }
    }
    return nearest?.index ?? null
  }

  function startDrag(e: React.PointerEvent, index: number) {
    if (disabled || files.length < 2) return
    const el = e.currentTarget as HTMLElement
    // Захват указателя — не везде: в jsdom его нет вовсе, а в старых браузерах
    // он необязателен. Без него перетаскивание просто менее цепкое, ронять
    // из-за этого весь обработчик нельзя.
    el.setPointerCapture?.(e.pointerId)
    setDrag({ pointerId: e.pointerId, from: index, over: index })
  }

  function moveDrag(e: React.PointerEvent) {
    if (!drag || e.pointerId !== drag.pointerId) return
    const over = indexAtPoint(e.clientX, e.clientY)
    if (over == null || over === drag.over) return
    setDrag({ ...drag, over })
  }

  function endDrag(e: React.PointerEvent) {
    if (!drag || e.pointerId !== drag.pointerId) return
    const { from, over } = drag
    setDrag(null)
    if (from !== over) onReorder(moveItem(files, from, over).map(f => f.id))
  }

  function move(index: number, delta: number) {
    const to = index + delta
    if (to < 0 || to >= files.length) return
    onReorder(moveItem(files, index, to).map(f => f.id))
  }

  return (
    <div ref={gridRef} data-testid="hw-page-grid" className="flex gap-2.5 flex-wrap mb-4">
      {shown.map((f, idx) => (
        <PageThumb
          key={f.id}
          file={f}
          index={idx}
          pageNumber={idx + 1}
          total={shown.length}
          dragging={!!drag && shown[drag.over]?.id === f.id}
          disabled={disabled}
          deferPreview={deferPreviews}
          coarse={coarse}
          onDelete={() => onDelete(f)}
          onMove={delta => move(idx, delta)}
          onPointerDownThumb={e => { if (e.pointerType === 'mouse') startDrag(e, idx) }}
          onPointerDownHandle={coarse ? undefined : e => startDrag(e, idx)}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
        />
      ))}
    </div>
  )
}

/**
 * Миниатюра страницы в сетке сборки.
 *
 * Картинка подписывается один раз при монтировании: бакет приватный, прямых
 * ссылок у него нет — тот же приём, что в HomeworkAttemptDetailModal. Пока
 * ссылка не пришла или файл не картинка — серый квадрат с иконкой.
 */
function PageThumb({
  file,
  index,
  pageNumber,
  total,
  dragging,
  onDelete,
  onMove,
  onPointerDownThumb,
  onPointerDownHandle,
  onPointerMove,
  onPointerUp,
  disabled,
  deferPreview,
  coarse,
}: {
  file: TopicHomeworkAttemptFileRow
  index: number
  pageNumber: number
  total: number
  dragging: boolean
  onDelete: () => void
  onMove: (delta: -1 | 1) => void
  onPointerDownThumb: (e: React.PointerEvent) => void
  onPointerDownHandle?: (e: React.PointerEvent) => void
  onPointerMove: (e: React.PointerEvent) => void
  onPointerUp: (e: React.PointerEvent) => void
  disabled: boolean
  deferPreview: boolean
  coarse: boolean
}) {
  const isImage = !!file.mime_type?.startsWith('image/')
  const [signedUrl, setSignedUrl] = useState<string | null>(null)

  useEffect(() => {
    if (!isImage || deferPreview) return
    let cancelled = false
    getSignedFileUrl(TOPIC_HOMEWORK_ATTEMPTS_BUCKET, file.storage_path)
      .then(url => { if (!cancelled) setSignedUrl(url) })
      .catch(() => { /* останется иконка — миниатюра не стоит ошибки */ })
    return () => { cancelled = true }
  }, [isImage, deferPreview, file.storage_path])

  return (
    <div
      data-testid="hw-page-thumb"
      data-page-index={index}
      data-page-number={pageNumber}
      data-file-id={file.id}
      className="relative"
      onPointerDown={onPointerDownThumb}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      <div
        className={cn(
          'rounded-2xl border bg-gradient-to-b from-white to-slate-100 flex items-center justify-center relative shadow-sm overflow-hidden',
          coarse ? 'w-28 h-40' : 'w-20 h-28',
          dragging ? 'border-primary-400 ring-2 ring-primary-200' : 'border-gray-200',
        )}
      >
        {isImage && signedUrl ? (
          <img
            src={signedUrl}
            alt={`Страница ${pageNumber}`}
            loading="lazy"
            // Иначе браузер запускает СВОЁ перетаскивание картинки и наш
            // указатель теряется на первом же движении.
            draggable={false}
            className="w-full h-full object-cover select-none"
          />
        ) : (
          <FileText size={coarse ? 40 : 32} className="text-gray-400" />
        )}
        <button
          type="button"
          onClick={onDelete}
          onPointerDown={e => e.stopPropagation()}
          disabled={disabled}
          className={cn(
            'absolute flex items-center justify-center rounded-full bg-white border border-gray-200 text-gray-500 hover:text-red-600 font-bold disabled:opacity-40',
            coarse ? '-top-2 -right-2 h-11 w-11 text-lg' : '-top-1 -right-1 h-5 w-5 text-sm',
          )}
          aria-label={`Убрать страницу ${pageNumber}`}
        >
          ×
        </button>
      </div>

      {/*
        Ряд управления порядком. Кнопки настоящие: их видит скринридер, до них
        доходит Tab, и подпись говорит, что именно случится. На точном
        указателе средняя ячейка — ещё и ручка перетаскивания для пальца; на
        неточном (coarse) ручку не подключаем вовсе — только стрелки, палец
        промахивается мимо узкой полоски чаще, чем попадает.
      */}
      <div className={cn('mt-1 flex items-center justify-between', coarse ? 'gap-1' : 'gap-0.5')}>
        <button
          type="button"
          data-testid="hw-page-move-left"
          onClick={() => onMove(-1)}
          onPointerDown={e => e.stopPropagation()}
          disabled={disabled || pageNumber === 1}
          aria-label={`Сдвинуть страницу ${pageNumber} влево`}
          title="Сдвинуть влево"
          className={cn(
            'flex items-center justify-center rounded text-gray-400 hover:bg-gray-100 hover:text-gray-700 disabled:opacity-30 disabled:hover:bg-transparent',
            coarse ? 'h-11 w-11' : 'h-5 w-5',
          )}
        >
          <ChevronLeft size={coarse ? 20 : 14} />
        </button>

        <span
          data-testid="hw-page-handle"
          onPointerDown={onPointerDownHandle}
          role="presentation"
          title={coarse ? undefined : 'Потяните, чтобы переставить'}
          // touch-action только здесь: если запретить прокрутку на всей
          // плитке, палец не сможет пролистнуть страницу с этого места.
          // На coarse ручка не интерактивна (onPointerDownHandle не пришёл) —
          // это просто подпись номера страницы, cursor-grab тут ни к чему.
          className={cn(
            'flex-1 select-none text-center tabular-nums text-gray-400',
            coarse ? 'text-sm' : 'cursor-grab touch-none text-xs active:cursor-grabbing',
          )}
        >
          стр. {pageNumber}
        </span>

        <button
          type="button"
          data-testid="hw-page-move-right"
          onClick={() => onMove(1)}
          onPointerDown={e => e.stopPropagation()}
          disabled={disabled || pageNumber === total}
          aria-label={`Сдвинуть страницу ${pageNumber} вправо`}
          title="Сдвинуть вправо"
          className={cn(
            'flex items-center justify-center rounded text-gray-400 hover:bg-gray-100 hover:text-gray-700 disabled:opacity-30 disabled:hover:bg-transparent',
            coarse ? 'h-11 w-11' : 'h-5 w-5',
          )}
        >
          <ChevronRight size={coarse ? 20 : 14} />
        </button>
      </div>
    </div>
  )
}
