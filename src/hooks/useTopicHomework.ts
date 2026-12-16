import { record } from '@/lib/perf/rum'
import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { safeRpc } from '@/lib/safeRpc'
import { removeIfOrphan } from '@/lib/storageRefs'
import { uploadToStorage } from '@/lib/storageUpload'
import { useAuthStore } from '@/store/authStore'
import { PREVIEW_NOOP_MESSAGE } from '@/store/staffModeStore'
import { toast } from '@/store/toastStore'
import { READ_ONLY_MODE, READ_ONLY_MESSAGE } from '@/lib/readOnlyMode'
import { HOMEWORK_PHOTO_PRESET, MATERIAL_IMAGE_PRESET, compressImageFile } from '@/lib/imageCompression'
import {
  TOPIC_HOMEWORK_ATTEMPTS_BUCKET,
  TOPIC_HOMEWORK_BUCKET,
  buildAttemptFilePath,
  buildHomeworkFilePath,
  homeworkFileProblem,
  homeworkFileMime,
  type TopicHomeworkAttemptFileRow,
  type TopicHomeworkAttemptRow,
  type TopicHomeworkFileRow,
  type TopicHomeworkReviewRow,
  type TopicHomeworkRow,
} from '@/lib/topicHomework'

/**
 * PDF-ДЗ темы: одно на тему.
 *
 * Что видно и что можно менять, определяют RLS и триггеры на стороне БД.
 * Хук их не дублирует: ученику черновик ДЗ просто не приходит, чужие попытки
 * не приходят, а запреты вроде пересдачи принятой работы возвращаются
 * ошибкой из базы — её и показываем.
 *
 * `preview` (§178, предпросмотр глазами ученика) — ветка для ученического
 * блока: читаем только само ДЗ и его файлы (персоналу RLS их отдаёт), попытки
 * и вердикты не читаем вовсе (под RLS персонала пришли бы работы всех
 * учеников курса и показались бы как «моя»), а все ученические мутации —
 * noop с тостом. Опция, а не общий `usePreviewMode()` внутри: этим же хуком
 * живёт редактор ДЗ преподавателя, и ему в предпросмотре по прямой ссылке
 * терять попытки нельзя.
 */
export function useTopicHomework(topicId: string | null, options: {
  preview?: boolean; timedStudent?: boolean; workPlanRepeatItemId?: string | null
} = {}) {
  const preview = !!options.preview
  const profile = useAuthStore(s => s.profile)
  const timedStudent = !!options.timedStudent && !preview && profile?.role === 'student'
  const repeatItemId = !preview && profile?.role === 'student' ? options.workPlanRepeatItemId : null

  const [homework, setHomework] = useState<TopicHomeworkRow | null>(null)
  const [files, setFiles] = useState<TopicHomeworkFileRow[]>([])
  const [attempts, setAttempts] = useState<TopicHomeworkAttemptRow[]>([])
  const [attemptFiles, setAttemptFiles] = useState<TopicHomeworkAttemptFileRow[]>([])
  const [reviews, setReviews] = useState<TopicHomeworkReviewRow[]>([])
  const [studentNames, setStudentNames] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Персональное ограничение онлайн-сдачи ЦДЗ. Ошибка чтения закрывает сдачу по умолчанию.
  const [submissionRestriction, setSubmissionRestriction] = useState<{
    profileId: string | null
    loading: boolean
    message: string | null
    error: boolean
  }>(() => ({
    profileId: profile?.role === 'student' ? profile.id : null,
    loading: profile?.role === 'student',
    message: null,
    error: false,
  }))
  const [tick, setTick] = useState(0)
  const readVersion = useRef(0)
  const reload = useCallback(() => {
    readVersion.current += 1
    setTick(t => t + 1)
  }, [])

  // Ограничение хранится отдельно от профиля: ученик не может снять его,
  // изменив собственные данные. Читаем только свою строку под RLS.
  useEffect(() => {
    if (profile?.role !== 'student' || !profile.id) {
      setSubmissionRestriction({ profileId: null, loading: false, message: null, error: false })
      return
    }

    let cancelled = false
    setSubmissionRestriction({ profileId: profile.id, loading: true, message: null, error: false })

    void Promise.resolve(
      (supabase as any)
        .from('student_homework_submission_restrictions')
        .select('message')
        .eq('profile_id', profile.id)
        .maybeSingle(),
    ).then(({ data, error: restrictionError }: any) => {
      if (cancelled) return
      setSubmissionRestriction({
        profileId: profile.id,
        loading: false,
        message: restrictionError ? null : (typeof data?.message === 'string' ? data.message : null),
        error: !!restrictionError,
      })
    }, () => {
      if (cancelled) return
      setSubmissionRestriction({ profileId: profile.id, loading: false, message: null, error: true })
    })

    return () => { cancelled = true }
  }, [profile?.id, profile?.role])

  // ДЗ и его файлы дублируются в ref-ах: обработчик может создать ДЗ и тут же
  // грузить в него файлы, не дожидаясь ре-рендера (иначе гонка со state).
  const homeworkRef = useRef<TopicHomeworkRow | null>(null)
  const filesRef = useRef<TopicHomeworkFileRow[]>([])

  const applyHomework = useCallback((row: TopicHomeworkRow | null) => {
    homeworkRef.current = row
    setHomework(row)
  }, [])

  const applyFiles = useCallback((rows: TopicHomeworkFileRow[]) => {
    filesRef.current = rows
    setFiles(rows)
  }, [])

  // Файлы попыток нужны обработчику загрузки только для одного: продолжить
  // нумерацию страниц, а не начать её заново. Держим в ref, чтобы не
  // пересоздавать колбэк на каждую пришедшую строку.
  const attemptFilesRef = useRef<TopicHomeworkAttemptFileRow[]>([])
  const attemptFilesVersion = useRef(0)
  useEffect(() => { attemptFilesRef.current = attemptFiles }, [attemptFiles])

  useEffect(() => {
    if (!topicId) {
      applyHomework(null); applyFiles([]); setAttempts([]); setAttemptFiles([]); setReviews([]); setStudentNames({})
      return
    }
    let cancelled = false
    const refreshingTimedWork = timedStudent && homeworkRef.current?.topic_id === topicId
    setLoading(!refreshingTimedWork)
    setError(null)

    async function loadTimedStudent() {
      const version = readVersion.current
      const filesVersion = attemptFilesVersion.current
      const { data, error: readError } = await supabase
        .from('topic_homework')
        .select('*, topic_homework_files(*), topic_homework_attempts(*, topic_homework_attempt_files(*), topic_homework_reviews(*))')
        .eq('topic_id', topicId!)
        .maybeSingle()

      if (cancelled || version !== readVersion.current) return
      setLoading(false)
      if (readError) { setError(readError.message); return }

      const { topic_homework_files: taskFiles, topic_homework_attempts: dataAttempts, ...hw } = data ?? {
        topic_homework_files: [],
        topic_homework_attempts: [],
      }
      const rows = dataAttempts.map(({ topic_homework_attempt_files, topic_homework_reviews, ...attempt }) => ({
        attempt,
        files: topic_homework_attempt_files,
        reviews: topic_homework_reviews,
      }))
      applyHomework(data ? hw as TopicHomeworkRow : null)
      applyFiles(taskFiles.sort((a, b) => a.position - b.position) as TopicHomeworkFileRow[])
      setAttempts(rows.map(row => row.attempt).sort((a, b) => a.attempt_number - b.attempt_number) as TopicHomeworkAttemptRow[])
      setReviews(rows.flatMap(row => row.reviews).sort((a, b) => a.created_at.localeCompare(b.created_at)) as TopicHomeworkReviewRow[])
      setStudentNames({})
      // Первое фото может сохраниться уже после запуска запроса за черновиком.
      if (!data || !refreshingTimedWork || filesVersion === attemptFilesVersion.current) {
        setAttemptFiles(rows.flatMap(row => row.files).sort((a, b) => a.position - b.position) as TopicHomeworkAttemptFileRow[])
      }
    }

    async function load() {
      const { data: hwRow, error: hwErr } = await supabase
        .from('topic_homework')
        .select('*')
        .eq('topic_id', topicId!)
        .maybeSingle()

      if (cancelled) return
      if (hwErr) { setError(hwErr.message); setLoading(false); return }
      // §250. Предпросмотр «как ученик»: черновик ДЗ ученику не виден (его
      // прячет RLS ученика), а персоналу RLS его отдаёт — без этой строки
      // учитель видел бы задание, которого у учеников нет. У ученика ничего не
      // меняется: неопубликованное к нему и так не приходит.
      const hw = preview && (hwRow as { is_published?: boolean } | null)?.is_published === false ? null : hwRow

      applyHomework((hw as TopicHomeworkRow) ?? null)
      if (!hw) {
        applyFiles([]); setAttempts([]); setAttemptFiles([]); setReviews([]); setStudentNames({})
        setLoading(false)
        return
      }

      let repeatAttemptIds: string[] | null = null
      if (repeatItemId) {
        const scope = await safeRpc('student_work_plan_repeat_homework_ids', {
          p_item_id: repeatItemId, p_homework_id: hw.id,
        })
        if (cancelled) return
        if (scope.error || !Array.isArray(scope.data)) {
          setError(scope.error?.message ?? 'Повторение недоступно')
          setAttempts([])
          setAttemptFiles([])
          setReviews([])
          setLoading(false)
          return
        }
        repeatAttemptIds = scope.data as string[]
      }
      const [filesRes, attemptsRes] = await Promise.all([
        supabase.from('topic_homework_files').select('*').eq('homework_id', hw.id).order('position'),
        preview || repeatAttemptIds?.length === 0
          ? Promise.resolve({ data: [] as TopicHomeworkAttemptRow[] })
          : repeatAttemptIds
            ? supabase.from('topic_homework_attempts').select('*').eq('homework_id', hw.id).in('id', repeatAttemptIds).order('attempt_number')
            : supabase.from('topic_homework_attempts').select('*').eq('homework_id', hw.id).order('attempt_number'),
      ])
      if (cancelled) return

      applyFiles((filesRes.data ?? []) as TopicHomeworkFileRow[])
      const rows = (attemptsRes.data ?? []) as TopicHomeworkAttemptRow[]
      setAttempts(rows)

      if (rows.length === 0) {
        setAttemptFiles([]); setReviews([]); setStudentNames({}); setLoading(false)
        return
      }

      const ids = rows.map(a => a.id)
      const [afRes, revRes] = await Promise.all([
        supabase.from('topic_homework_attempt_files').select('*').in('attempt_id', ids).order('position'),
        supabase.from('topic_homework_reviews').select('*').in('attempt_id', ids).order('created_at'),
      ])
      if (cancelled) return

      setAttemptFiles((afRes.data ?? []) as TopicHomeworkAttemptFileRow[])
      setReviews((revRes.data ?? []) as TopicHomeworkReviewRow[])

      // Имена нужны только преподавателю: ученик видит в выдаче лишь себя.
      // Отдельным запросом, потому что RLS students/profiles живёт своими
      // правилами и join через PostgREST здесь только мешает.
      const studentIds = Array.from(new Set(rows.map(a => a.student_id)))
      if (!repeatItemId && studentIds.length > 0) {
        const { data: studentRows } = await supabase
          .from('students')
          .select('id, profile_id, profiles!inner(full_name)')
          .in('id', studentIds)
        if (!cancelled) {
          const map: Record<string, string> = {}
          for (const s of (studentRows ?? []) as any[]) {
            map[s.id] = s.profiles?.full_name ?? 'Ученик'
          }
          setStudentNames(map)
        }
      } else {
        setStudentNames({})
      }

      setLoading(false)
    }

    if (timedStudent) void loadTimedStudent()
    else void load()
    return () => { cancelled = true }
  }, [topicId, tick, preview, timedStudent, repeatItemId, applyHomework, applyFiles])

  // ── преподаватель ──────────────────────────────────────────

  const createHomework = useCallback(
    async (
      title: string,
      instructions: string,
      extra?: { due_at?: string | null; grade_scale?: 'five' | 'hundred' | null },
    ) => {
      if (!topicId) throw new Error('Тема не выбрана')
      if (!profile) throw new Error('Нет активного профиля')
      // Пустое название не блокирует создание — подставляем дефолт
      const clean = title.trim() || 'Домашнее задание'

      const { data, error: err } = await supabase
        .from('topic_homework')
        .insert({
          topic_id: topicId,
          title: clean,
          instructions: instructions.trim() || null,
          // is_published не шлём (§243): выдачу ставит сервер — ДЗ в открытой
          // теме выдаётся, как только у него появится файл.
          created_by: profile.id,
          due_at: extra?.due_at || null,
          grade_scale: extra?.grade_scale ?? null,
        })
        .select('*')
        .single()

      if (err) throw err
      // Пишем и в ref: следующий шаг того же обработчика (загрузка файла,
      // сохранение дедлайна) не должен ждать ре-рендера.
      applyHomework(data as TopicHomeworkRow)
      applyFiles([])
      return data.id as string
    },
    [topicId, profile, applyHomework, applyFiles],
  )

  const updateHomework = useCallback(
    // §243: is_published в правке нет — флаг выдачи пишет только сервер
    // (сторож topic_homework_publish_guard), клиенту его не менять.
    async (patch: Partial<Pick<TopicHomeworkRow, 'title' | 'instructions' | 'due_at' | 'grade_scale' | 'opens_at' | 'closes_at' | 'photo_task_numbers'>>) => {
      const current = homeworkRef.current
      if (!current) throw new Error('ДЗ ещё не создано')
      // `as never`: окна §240 нет в сгенерированных типах (они отстают от
      // схемы, перегенерирует оркестратор) — как `saveTopic` в useCourseProgram.
      const { error: err } = await supabase.from('topic_homework').update(patch as never).eq('id', current.id)
      if (err) throw err
      applyHomework({ ...current, ...patch })
    },
    [applyHomework],
  )

  /**
   * Добавляет файл задания: PDF или картинку. Файлы не заменяют друг друга —
   * их может быть сколько угодно, порядок задаёт `position`.
   *
   * Грузим через signed URL и XHR: только так можно показать прогресс.
   * Если подписать URL не удалось — обычная загрузка, но уже без процентов.
   */
  const uploadHomeworkFile = useCallback(
    async (file: File, onProgress?: (percent: number) => void) => {
      if (!topicId) throw new Error('Тема не выбрана')
      const current = homeworkRef.current
      if (!current) throw new Error('Сначала создайте ДЗ')

      // Пережимаем ДО построения пути: имя и расширение должны описывать то,
      // что реально ляжет в Storage. PDF проходит насквозь нетронутым.
      const upload = await compressImageFile(file, MATERIAL_IMAGE_PRESET)
      const path = buildHomeworkFilePath(topicId, upload.name)

      await uploadToStorage(TOPIC_HOMEWORK_BUCKET, path, upload, onProgress)
      onProgress?.(100)

      const { data, error: err } = await supabase
        .from('topic_homework_files')
        .insert({
          homework_id: current.id,
          storage_path: path,
          original_filename: upload.name,
          mime_type: upload.type,
          size_bytes: upload.size,
          position: filesRef.current.length,
        })
        .select('*')
        .single()

      if (err) throw err
      applyFiles(prevAppend(filesRef.current, data as TopicHomeworkFileRow))
    },
    [topicId, applyFiles],
  )

  /**
   * Убирает файл задания: сначала СТРОКУ, потом объект — и только если на него
   * больше никто не ссылается.
   *
   * Порядок перевёрнут в §101. Раньше объект удалялся первым, и с общими
   * файлами копий это выбивало бы файл у шаблона и у всех остальных копий:
   * один путь теперь живёт в нескольких строках и в двух таблицах.
   */
  const deleteHomeworkFile = useCallback(
    async (fileId: string) => {
      const target = filesRef.current.find(f => f.id === fileId)
      if (!target) return

      const { error: err } = await supabase.from('topic_homework_files').delete().eq('id', fileId)
      if (err) throw err

      applyFiles(filesRef.current.filter(f => f.id !== fileId))

      // Наверх не бросаем: строки уже нет, повтор ничего не исправит.
      await removeIfOrphan(TOPIC_HOMEWORK_BUCKET, target.storage_path)
    },
    [applyFiles],
  )

  // ── ученик ─────────────────────────────────────────────────

  /** Создаёт попытку или возвращает уже открытую: RPC идемпотентна. */
  const startAttempt = useCallback(async (refresh = true): Promise<string> => {
    if (!homework) throw new Error('ДЗ не найдено')
    if (repeatItemId) {
      const result = await safeRpc('student_work_plan_repeat_homework_start', {
        p_item_id: repeatItemId, p_homework_id: homework.id,
      })
      if (result.error || typeof result.data !== 'string') throw new Error(result.error?.message ?? 'Повторение недоступно')
      if (refresh) reload()
      return result.data
    }
    const { data, error: err } = await supabase.rpc('topic_homework_start_attempt', {
      p_homework_id: homework.id,
    })
    if (err) throw err
    if (refresh) reload()
    return data as string
  }, [homework, reload, repeatItemId])

  /**
   * Сдача работы: несколько файлов за раз, с процентами по каждому.
   *
   * Файлы идут по очереди, а не параллельно. Ученик обычно сдаёт с телефона,
   * и пять одновременных отправок на слабом канале мешают друг другу и врут
   * в прогрессе; последовательная очередь честнее и предсказуемее.
   *
   * `onProgress(index, percent)` — индекс в переданном массиве, чтобы
   * интерфейс мог показать имя файла рядом с его процентом.
   */
  const uploadAttemptFiles = useCallback(
    async (
      attemptId: string,
      incoming: File[],
      onProgress?: (index: number, percent: number) => void,
      photoTaskNumber?: string,
    ): Promise<TopicHomeworkAttemptFileRow[]> => {
      if (incoming.length === 0) return []

      // Формат проверяем ДО сжатия и до Storage — и по всей пачке сразу, до
      // первой отправки: сжатие по своему правилу «не ломать загрузку»
      // вернёт DNG как есть, а Storage примет что угодно — и у преподавателя
      // будет пустая работа (§173). Экран отсеивает такие файлы раньше и
      // показывает причину рядом с кнопкой съёмки; здесь — последний рубеж
      // для любого вызова в обход экрана.
      for (const file of incoming) {
        const problem = homeworkFileProblem(file)
        if (problem) throw new Error(problem)
      }

      // Позиции продолжают уже приложенные страницы этой попытки. Раньше
      // здесь стоял жёсткий 0: при доклад­ывании файлов порядок в проверке
      // разъезжался, и рамки ИИ ложились не на ту страницу.
      const basePosition = attemptFilesRef.current.reduce((next, file) => (
        file.attempt_id === attemptId ? Math.max(next, file.position + 1) : next
      ), 0)
      const inserted: TopicHomeworkAttemptFileRow[] = []

      for (let i = 0; i < incoming.length; i++) {
        onProgress?.(i, 0)

        // Пережимаем ДО построения пути: имя и расширение должны описывать
        // то, что реально ляжет в Storage.
        const original = incoming[i]
        const type = photoTaskNumber ? homeworkFileMime(original) : undefined
        const source = type && type !== original.type
          ? new File([original], original.name, { type, lastModified: original.lastModified })
          : original
        const upload = await compressImageFile(source, HOMEWORK_PHOTO_PRESET)
        const path = buildAttemptFilePath(attemptId, upload.name)

        await uploadToStorage(TOPIC_HOMEWORK_ATTEMPTS_BUCKET, path, upload, onProgress ? p => onProgress(i, Math.min(p, 99)) : undefined)

        const { data, error: err } = await supabase
          .from('topic_homework_attempt_files')
          .insert({
            attempt_id: attemptId,
            storage_path: path,
            file_name: upload.name,
            ...(photoTaskNumber ? { photo_task_number: photoTaskNumber } : {}),
            mime_type: upload.type,
            size_bytes: upload.size,
            position: basePosition + i,
          })
          .select('*')
          .single()

        if (err) {
          await supabase.storage.from(TOPIC_HOMEWORK_ATTEMPTS_BUCKET).remove([path])
          throw err
        }
        const row = data as TopicHomeworkAttemptFileRow
        inserted.push(row)
        attemptFilesVersion.current += 1
        setAttemptFiles(prev => prev.some(file => file.id === row.id) ? prev : [...prev, row])
        onProgress?.(i, 100)
      }

      return inserted
    },
    [],
  )

  /** Один файл — тот же путь, что и у нескольких. Оставлен для старых вызовов. */
  const uploadAttemptFile = useCallback(
    async (attemptId: string, file: File) => { await uploadAttemptFiles(attemptId, [file]) },
    [uploadAttemptFiles],
  )

  /**
   * Новый порядок страниц работы.
   *
   * Порядок держит `position`, и он уезжает преподавателю: после отправки
   * работа читается сверху вниз именно так. Поэтому пишем в базу СРАЗУ, а не
   * копим в состоянии до отправки.
   *
   * Показываем новый порядок оптимистично — ждать сеть на каждом нажатии
   * стрелки было бы мучением. Но при ошибке записи возвращаем прежний порядок
   * и отдаём причину наверх: экран, показывающий состояние, которого нет в
   * базе, — это ровно урок §94. Молчаливый откат тоже не годится, он читается
   * как «глюк».
   *
   * Уникального ограничения на (attempt_id, position) в базе нет, поэтому
   * промежуточные значения не нужны — переписываем позиции одним заходом.
   */
  const reorderAttemptFiles = useCallback(async (attemptId: string, orderedIds: string[]) => {
    const snapshot = attemptFilesRef.current

    const mine = snapshot.filter(f => f.attempt_id === attemptId)
    const byId = new Map(mine.map(f => [f.id, f]))
    const reordered = orderedIds
      .map(id => byId.get(id))
      .filter((f): f is TopicHomeworkAttemptFileRow => !!f)
    // Порядок обязан описывать РОВНО те же файлы: иначе строка потерялась бы
    // из списка молча.
    if (reordered.length !== mine.length) throw new Error('Порядок страниц устарел — обновите страницу')

    const withPositions = reordered.map((f, i) => ({ ...f, position: i }))
    attemptFilesVersion.current += 1
    setAttemptFiles(prev => [
      ...prev.filter(f => f.attempt_id !== attemptId),
      ...withPositions,
    ])

    try {
      for (const file of withPositions) {
        const { error: err } = await supabase
          .from('topic_homework_attempt_files')
          .update({ position: file.position })
          .eq('id', file.id)
        if (err) throw err
      }
    } catch (e) {
      attemptFilesVersion.current += 1
      setAttemptFiles(snapshot)
      throw e instanceof Error ? e : new Error('Не удалось сохранить порядок страниц')
    }
  }, [])

  const removeAttemptFile = useCallback(async (fileId: string, storagePath: string) => {
    const { error: err } = await supabase.from('topic_homework_attempt_files').delete().eq('id', fileId)
    if (err) throw err
    await supabase.storage.from(TOPIC_HOMEWORK_ATTEMPTS_BUCKET).remove([storagePath])
    attemptFilesVersion.current += 1
    setAttemptFiles(prev => prev.filter(f => f.id !== fileId))
  }, [])

  // ── преподаватель: проверка ─────────────────────────────────

  /**
   * Вердикт по сданной попытке. Комментарий обязателен только при возврате —
   * это же условие держит CHECK `topic_homework_reviews_comment_chk` в БД.
   * Балл обязателен только при принятии, если задана шкала баллов.
   * Данные перечитываются здесь же, без перезагрузки страницы.
   */
  const reviewAttempt = useCallback(
    async (attemptId: string, decision: 'accepted' | 'returned_for_revision', comment?: string, score?: number | null) => {
      const { error: err } = await supabase.rpc('topic_homework_review_attempt', {
        p_attempt_id: attemptId,
        p_decision: decision,
        // не null: в сгенерированных типах параметр опционален, а в БД
        // у него DEFAULT null — семантика та же
        p_comment: comment?.trim() || undefined,
        p_score: score ?? undefined,
      })
      if (err) throw err
      reload()
    },
    [reload],
  )

  const submitAttempt = useCallback(async (attemptId: string, allowMissingPhotos = false) => {
    const args = { p_attempt_id: attemptId }
    const startedAt = performance.now()
    let submitted = false
    try {
      const { error: err } = allowMissingPhotos
        ? await supabase.rpc('topic_homework_submit_incomplete_photos', args)
        : await supabase.rpc('topic_homework_submit_attempt', args)
      if (err) throw err
      submitted = true
    } finally {
      record('nav', submitted ? 'submit homework ok' : 'submit homework failed', performance.now() - startedAt)
    }
    if (timedStudent) {
      setAttempts(rows => rows.map(row => (
        row.id === attemptId && row.status === 'draft' ? { ...row, status: 'submitted' } : row
      )))
    }
    reload()
  }, [reload, timedStudent])

  /**
   * Оповещение в Telegram. Без аргумента — всем привязанным, как раньше;
   * со списком — точечно. Возвращает, сколько строк реально встало в очередь:
   * ученик без привязки и ученик с ещё не ушедшим оповещением не считаются.
   */
  const notifyStudents = useCallback(async (profileIds?: string[]): Promise<number> => {
    const current = homeworkRef.current
    if (!current) throw new Error('ДЗ не найдено')
    const { data, error: err } = await supabase.rpc('topic_homework_notify_students', {
      p_homework_id: current.id,
      // не null: в сгенерированных типах параметр опционален, а в БД
      // у него DEFAULT null — семантика та же (см. reviewAttempt выше)
      p_profile_ids: profileIds ?? undefined,
    })
    if (err) throw new Error(err.message)
    return data as number
  }, [])

  /**
   * Ученики курса с отметкой о привязке Telegram. Через definer-RPC: политики
   * telegram_connections пускают преподавателя только к своей строке, и функция
   * отдаёт ровно boolean, без chat_id.
   */
  const loadNotifyTargets = useCallback(async (): Promise<NotifyTarget[]> => {
    const current = homeworkRef.current
    if (!current) return []
    const { data, error: err } = await supabase.rpc('topic_homework_notify_targets', {
      p_homework_id: current.id,
    })
    if (err) throw new Error(err.message)
    return (data ?? []) as NotifyTarget[]
  }, [])

  const currentSubmissionRestriction = profile?.role === 'student'
    && submissionRestriction.profileId === profile.id
    ? submissionRestriction
    : { profileId: profile?.role === 'student' ? profile.id : null, loading: profile?.role === 'student', message: null, error: false }

  return {
    homework, files, attempts, attemptFiles, reviews, studentNames,
    loading: loading || currentSubmissionRestriction.loading,
    submissionRestriction: {
      loading: currentSubmissionRestriction.loading,
      message: currentSubmissionRestriction.message,
      error: currentSubmissionRestriction.error,
    },
    error, reload,
    createHomework, updateHomework, uploadHomeworkFile, deleteHomeworkFile,
    ...(preview
      ? PREVIEW_STUDENT_ACTIONS
      : READ_ONLY_MODE && profile?.role === 'student'
        ? READ_ONLY_STUDENT_ACTIONS
        : { startAttempt, uploadAttemptFiles, uploadAttemptFile, removeAttemptFile, reorderAttemptFiles, submitAttempt }),
    reviewAttempt, notifyStudents, loadNotifyTargets,
  }
}

/**
 * Ученические мутации в предпросмотре (§178): ни `topic_homework_start_attempt`,
 * ни `topic_homework_submit_attempt`, ни Storage — только тост. Константы, а
 * не замыкания на каждый рендер: компонент держит их в зависимостях эффектов.
 */
interface PreviewStudentActions {
  startAttempt: (refresh?: boolean) => Promise<string>
  uploadAttemptFiles: (
    attemptId: string, incoming: File[], onProgress?: (index: number, percent: number) => void, photoTaskNumber?: string,
  ) => Promise<TopicHomeworkAttemptFileRow[]>
  uploadAttemptFile: (attemptId: string, file: File) => Promise<void>
  removeAttemptFile: (fileId: string, storagePath: string) => Promise<void>
  reorderAttemptFiles: (attemptId: string, orderedIds: string[]) => Promise<void>
  submitAttempt: (attemptId: string, allowMissingPhotos?: boolean) => Promise<void>
}
const PREVIEW_STUDENT_ACTIONS: PreviewStudentActions = {
  startAttempt: async () => { toast.info(PREVIEW_NOOP_MESSAGE); return '' },
  uploadAttemptFiles: async () => { toast.info(PREVIEW_NOOP_MESSAGE); return [] },
  uploadAttemptFile: async () => { toast.info(PREVIEW_NOOP_MESSAGE) },
  removeAttemptFile: async () => { toast.info(PREVIEW_NOOP_MESSAGE) },
  reorderAttemptFiles: async () => { toast.info(PREVIEW_NOOP_MESSAGE) },
  submitAttempt: async () => { toast.info(PREVIEW_NOOP_MESSAGE) },
}

/** Режим только просмотра (src/lib/readOnlyMode.ts): сдача ДЗ закрыта, только тост. */
const READ_ONLY_STUDENT_ACTIONS: PreviewStudentActions = {
  startAttempt: async () => { toast.info(READ_ONLY_MESSAGE); return '' },
  uploadAttemptFiles: async () => { toast.info(READ_ONLY_MESSAGE); return [] },
  uploadAttemptFile: async () => { toast.info(READ_ONLY_MESSAGE) },
  removeAttemptFile: async () => { toast.info(READ_ONLY_MESSAGE) },
  reorderAttemptFiles: async () => { toast.info(READ_ONLY_MESSAGE) },
  submitAttempt: async () => { toast.info(READ_ONLY_MESSAGE) },
}

/** Строка списка получателей оповещения. Никаких данных самой связки с ТГ. */
export interface NotifyTarget {
  profile_id: string
  full_name: string
  telegram_linked: boolean
  /** Оповещение уже в очереди и ещё не ушло. */
  pending: boolean
}

function prevAppend<T>(list: T[], item: T): T[] {
  return [...list, item]
}
