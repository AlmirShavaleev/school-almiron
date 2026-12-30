import { useCoursePreview } from '@/lib/coursePreview'
import { useEffect, useState, useCallback } from 'react'
import { supabase } from '@/lib/supabase'
import { countTopics, type CourseCounters } from '@/lib/studentCourseCounters'
import { fetchCourseTopicLocks, progressNote, type CourseTopicLocks } from '@/lib/progressUnlock'
import { isSelfMarkable, topicGroups, type TopicGroupKey } from '@/lib/topicProgress'
import { useAuthStore } from '@/store/authStore'
import { usePreviewMode } from '@/store/staffModeStore'
import type {
  TopicHomeworkAttemptRow, TopicHomeworkReviewRow, GradeScale,
} from '@/lib/topicHomework'
import {
  sectionsFromMaterials, homeworkStatus, statusAttempt, reviewOfAttempt,
  homeworkMax, testStatus, topicProgress,
  type TopicSection, type TopicHwStatus, type TopicTestStatus,
} from '@/lib/studentProgram'
import type { MockLessonListRow } from '@/lib/mockExamLesson'
import { loadMyMockExams, loadPreviewMockExams } from '@/lib/myMockExams'
import { onlyEgeTrack } from '@/lib/training'
import { firstVideoGuidByTopic, firstVideoThumbByTopic } from '@/lib/lessonCard'
import { ownStudentRow } from '@/lib/ownStudent'
import { getCachedStudentCourseGroup } from '@/lib/studentGroupMemberships'

/**
 * Программа курса глазами ученика.
 *
 * Читает ТОЛЬКО новый контур (§10 PROJECT_STATE): topic_material_items.section,
 * topic_homework + попытки/вердикты, topic_test_assignments + попытки.
 * Легаси (topic_materials, homeworks/homework_submissions, assigned_collections)
 * убрано целиком — оно пусто и показывало ученику ложную картину.
 *
 * Клиент не дублирует RLS: неопубликованное ДЗ и закрытую тему база просто
 * не отдаст. Здесь только сборка того, что видно.
 *
 * Предпросмотр глазами ученика (§178): группу берём по id из `groups` (RLS
 * персонала), а не из зачислений; модули, темы, рубрики, ДЗ и тесты — те же
 * запросы, что у ученика (персоналу RLS их отдаёт). Попытки ДЗ и тестов НЕ
 * читаем вовсе: под RLS персонала пришли бы работы всех учеников курса, и
 * страница показала бы чужое как «моё». Прогресс поэтому честно пустой —
 * «0 из N», без придуманных отметок. По той же причине не зовём и
 * `course_topic_tasks_progress_for_student` (§182): персоналу она вернёт ноль
 * строк, и в предпросмотре будет «Задачи: 7» без выдуманного «N из».
 */

const SELECT_PAGE_SIZE = 1000

// Типы базы не перегенерированы после PENDING_182 — RPC зовётся через `any`,
// результат типизируется локально.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = supabase as any

/** Строка `course_topic_tasks_progress_for_student` (§182). */
interface TopicTasksProgressRow {
  topic_id:    string
  tasks_total: number
  closed:      number
}

/**
 * Задачи к уроку по всему курсу: одна RPC на курс, а не запрос на тему (тем
 * бывает 170).
 *
 * Ошибку глотаем намеренно: между слиянием ветки и применением миграции RPC на
 * проде ещё нет, и падение здесь уронило бы весь список курса. Без неё экран
 * рисуется как раньше — просто без «N из M».
 */
async function loadTaskProgress(courseId: string): Promise<Map<string, { total: number; closed: number }>> {
  const map = new Map<string, { total: number; closed: number }>()
  try {
    const { data, error } = await db.rpc('course_topic_tasks_progress_for_student', { p_course_id: courseId })
    if (error) throw new Error(error.message ?? 'Не удалось загрузить прогресс по задачам')
    for (const row of (data ?? []) as TopicTasksProgressRow[]) {
      map.set(row.topic_id, { total: row.tasks_total ?? 0, closed: row.closed ?? 0 })
    }
  } catch (e) {
    console.warn('Не удалось загрузить прогресс по задачам к уроку', e)
  }
  return map
}

/**
 * §221/§224: пробники группы — отдельным разделом «Пробники», в счётчики тем
 * не входят. §224.2: загрузка вынесена в `lib/myMockExams.ts` — тот же
 * список нужен странице темы, «Мои курсы» и кабинету; в предпросмотре
 * персонала — расписание из `mock_exams` (раньше в предпросмотре пробников не
 * было вовсе, и владелец в режиме «Ученик» их не видел).
 */
function loadMockExams(groupId: string, preview: boolean): Promise<MockLessonListRow[]> {
  return preview
    ? loadPreviewMockExams([groupId]).then(r => r[groupId] ?? [])
    : loadMyMockExams(groupId)
}

export interface TopicProgress {
  id:             string
  title:          string
  order_index:    number
  max_score:      number
  available_from: string | null
  /** Тумблер открытости: null — решает дата. См. src/lib/topicAvailability.ts */
  is_open:        boolean | null
  /** §288. Курс «по прохождению»: открытость и подпись — из базы (src/lib/progressUnlock.ts). */
  progress?:      { open: boolean; note: string | null } | null
  /** §240. Урок / проверочная / контрольная — метка в программе. */
  kind?:          string | null
  /** §266. Пометка урока: training | ege | null (до PENDING_266 — undefined). */
  lesson_format?: string | null
  /** §274. guid первого видео Bunny темы — превью на карточке урока; null — видео нет или не Bunny. */
  video_guid?:    string | null
  /** §283. Имя своей обложки ролика в Bunny (`thumbnail_xxxx.jpg`), если ставили кадр заставки. */
  video_thumb?:   string | null
  /** Заполненные рубрики темы — те же плитки, что у преподавателя. */
  sections:       Set<TopicSection>
  // ── ДЗ темы (topic_homework) ──
  hw_id:           string | null
  hw_autocheck?:   boolean
  hw_title:        string | null
  hw_instructions: string | null
  hw_due_at:       string | null
  hw_grade_scale:  GradeScale | null
  hw_status:       TopicHwStatus | null
  hw_score:        number | null
  hw_max:          number | null
  hw_comment:      string | null
  // ── Тест темы (привязка из банка) ──
  test_assignment_id: string | null
  test_title:         string | null
  test_status:        TopicTestStatus | null
  test_points:        number | null
  test_max_points:    number | null
  // ── Задачи к уроку (§162/§164): «N закрыто из M», §182 ──
  tasks_total:  number
  tasks_closed: number
  // ── Прогресс ──
  completed_count:  number
  assignment_count: number
}

export interface ModuleProgress {
  id:          string
  title:       string
  order_index: number
  topics:      TopicProgress[]
  done:        number   // выполненные задания (принятое ДЗ + завершённый тест)
  total:       number   // все задания тем модуля
  /**
   * Счётчики §141: открытые темы и сданные ДЗ. `done`/`total` оставлены —
   * на них живут списки заданий внутри раздела, — но главный счётчик и кольцо
   * считают уже темы: заданий на проде почти нет, и ученик видел «0 из 0» при
   * двух десятках открытых тем.
   */
  counters:    CourseCounters
}

export interface StaffInfo {
  id:         string
  full_name:  string
  email:      string
  phone:      string | null
  avatar_url: string | null
}

export interface CourseInfo {
  id:          string
  title:       string
  subject:     string
  exam_type:   string
  group_name:  string
  teacher:     StaffInfo | null
  curator:     StaffInfo | null
}

type CourseMaterial = {
  topic_id: string; kind: string; section: string | null
  url?: string | null; position?: number | null; file_name?: string | null
}

async function loadCourseMaterials(ids: string[]): Promise<CourseMaterial[]> {
  const rows: CourseMaterial[] = []
  // Stable chunks give the same cache key even if embedded topics change order.
  const sorted = [...new Set(ids)].sort()
  for (let i = 0; i < sorted.length; i += 300) {
    const topicIds = sorted.slice(i, i + 300)
    for (let from = 0; ; from += SELECT_PAGE_SIZE) {
      const page = await onlyEgeTrack(supabase.from('topic_material_items')
        .select('topic_id, kind, section, url, position, file_name')
        .eq('is_visible', true)
        .in('topic_id', topicIds))
        .order('id')
        .range(from, from + SELECT_PAGE_SIZE - 1)
      if (page.error) throw new Error(page.error.message)
      rows.push(...(page.data ?? []))
      if (!page.data || page.data.length < SELECT_PAGE_SIZE) break
    }
  }
  return rows
}

const GROUP_WITH_COURSE_SELECT = `
  id, name, course_id,
  courses(id, title, subject, exam_type, is_template),
  teachers(id, profiles(id, full_name, email, phone, avatar_url)),
  curators(id, profiles(id, full_name, email, phone, avatar_url))
`

// The lesson notification only consumes the opening rules and homework state.
// Keep it on the same membership, deadline and status path as the course page.
export function useStudentCourseProgram(targetGroupId?: string | null, mode: 'full' | 'events' = 'full') {
  const eventsOnly = mode === 'events'
  // Depend only on access identity: profile object updates must not reload the whole course.
  const profileId = useAuthStore(s => s.profile?.id ?? null)
  const profileRole = useAuthStore(s => s.profile?.role ?? null)
  const preview = usePreviewMode()
  const previewId = useCoursePreview()?.courseId
  const [course,   setCourse]   = useState<CourseInfo | null>(null)
  const [modules,  setModules]  = useState<ModuleProgress[]>([])
  const [mockExams, setMockExams] = useState<MockLessonListRow[]>([])
  const [courseLocks, setCourseLocks] = useState<CourseTopicLocks | null>(null)
  const [loading,  setLoading]  = useState(true)
  const [error,    setError]    = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick(t => t + 1), [])

  useEffect(() => {
    if (!profileId) return
    if (profileRole !== 'student' && !preview) return
    load()
  }, [profileId, profileRole, tick, targetGroupId, preview, mode, previewId])

  async function load() {
    setLoading(true)
    setError(null)
    setMockExams([])
    setCourseLocks(null)
    try {
      // Форма группы одна на обе ветки — вложенный курс и персонал; типы
      // PostgREST для embed здесь, как и раньше, не выводятся.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let group: any = null
      let studentId: string | null = null

      if (preview && previewId) {
        // Same program projection without querying a class, roster or attempts.
        const { data, error } = await supabase.from('courses')
          .select('id, title, subject, exam_type').eq('id', previewId).maybeSingle()
        if (error || !data) throw new Error('Нет доступа к курсу')
        group = { courses: data, name: '' }
      } else if (preview) {
        // Предпросмотр: группа по id под RLS персонала. Без id показывать
        // нечего — у персонала нет «своей» группы; каркас ученику не виден.
        if (!targetGroupId) { setLoading(false); return }
        const { data } = await supabase
          .from('groups').select(GROUP_WITH_COURSE_SELECT).eq('id', targetGroupId).maybeSingle()
        const row = data as unknown as { course_id: string | null; courses: { is_template?: boolean } | null } | null
        if (!row?.course_id || !row.courses || row.courses.is_template) { setLoading(false); return }
        group = row
      } else {
        // 1. Get student id
        const { data: student } = await ownStudentRow(profileId!)
        if (!student) return
        studentId = student.id

        // 2. Reuse the fresh membership just loaded by "My courses".
        // On a direct URL, expired cache, or manual reload, use the original
        // RLS-scoped database query (never allow cached membership to grant access).
        const cachedGroup = targetGroupId && tick === 0
          ? getCachedStudentCourseGroup(profileId!, student.id, targetGroupId)
          : null
        if (cachedGroup) {
          group = cachedGroup
        } else {
          const gsQuery = supabase
            .from('group_students')
            .select(eventsOnly
              ? 'group_id, groups(id, course_id, courses(id))'
              : `group_id, groups(${GROUP_WITH_COURSE_SELECT})`)
            .eq('student_id', student.id)

          const { data: gs } = targetGroupId
            ? await gsQuery.eq('group_id', targetGroupId).maybeSingle().then(r => ({ data: r.data ? [r.data] : [] }))
            : await gsQuery.limit(20)

          const groupWithCourse = (gs || []).find((g: any) => g.groups?.course_id)
          if (!groupWithCourse) { setLoading(false); return }
          group = (groupWithCourse as any).groups
        }
      }

      const course  = group.courses

      // PostgREST может вернуть объект или массив в зависимости от схемы FK
      function extractStaff(raw: any): StaffInfo | null {
        const obj = Array.isArray(raw) ? raw[0] : raw
        const p   = Array.isArray(obj?.profiles) ? obj?.profiles[0] : obj?.profiles
        if (!p?.full_name) return null
        return { id: p.id, full_name: p.full_name, email: p.email ?? '', phone: p.phone ?? null, avatar_url: p.avatar_url ?? null }
      }

      if (eventsOnly && !course) return
      setCourse({
        id: course.id, title: course.title, subject: course.subject, exam_type: course.exam_type,
        group_name: group.name,
        teacher: extractStaff(group.teachers),
        curator: extractStaff(group.curators),
      })

      // 3. Modules + topics
      const moduleQuery = supabase
        .from('modules')
        // topics(*): §240 добавил `kind`; явный столбец уронил бы программу,
        // пока миграция не применена.
        .select(eventsOnly
          ? 'id, title, order_index, topics(id, title, order_index, kind, is_open, available_from)'
          : 'id, title, order_index, topics(*)')
        .eq('course_id', course.id)
      // Same projection as LessonNavigation, so both reads share a request.
      const { data: mods } = await (eventsOnly ? moduleQuery : moduleQuery.order('order_index'))
      if (eventsOnly) mods?.sort((a, b) => a.order_index - b.order_index)

      const topicIds = (mods || []).flatMap((m: any) => m.topics.map((t: any) => t.id))
      if (topicIds.length === 0) {
        const onlyMocks = eventsOnly || previewId ? [] : await loadMockExams(group.id, preview)
        setMockExams(onlyMocks)
        setModules((mods || []).map((m: any) => ({
          id: m.id, title: m.title, order_index: m.order_index, topics: [], done: 0, total: 0,
          counters: countTopics([]),
        })))
        return
      }

      // 4. Рубрики материалов + ДЗ темы + привязанные тесты + задачи к уроку
      // Keep the left embed: an unattempted assignment must remain visible.
      const embedAttempts = eventsOnly && studentId !== null
      const [materialRows, homeworkRows, assignmentRows, taskProgress, mockExams, topicLocks] = await Promise.all([
        eventsOnly ? [] : loadCourseMaterials(topicIds),
        (async () => {
          // §250. В предпросмотре — только опубликованные: ученику черновик
          // ДЗ не виден (RLS), а персоналу отдаётся. У ученика фильтр ничего
          // не меняет — неопубликованное к нему и так не приходит.
          const base = supabase
            .from('topic_homework')
            .select(embedAttempts
              ? 'id, topic_id, due_at, topic_homework_attempts(id, homework_id, attempt_number, status)'
              : 'id, topic_id, title, instructions, due_at, grade_scale, autocheck')
            .in('topic_id', topicIds)
          if (embedAttempts) base.eq('topic_homework_attempts.student_id', studentId!)
          const { data, error } = await (preview && !previewId ? base.eq('is_published', true) : base)
          if (error) throw new Error(error.message ?? 'Не удалось загрузить домашние задания')
          return (data || []) as unknown as {
            topic_homework_attempts?: CourseAttempt[]
            id: string; topic_id: string; title: string; instructions: string | null
            due_at: string | null; grade_scale: GradeScale | null; autocheck: boolean
          }[]
        })(),
        (async () => {
          if (eventsOnly) return []
          const { data, error } = await supabase
            .from('topic_test_assignments')
            .select('id, topic_id, test_id, topic_tests(title)')
            .in('topic_id', topicIds)
          if (error) throw new Error(error.message ?? 'Не удалось загрузить тесты')
          return (data || []) as any[]
        })(),
        // В предпросмотре RPC не зовём вовсе (§178): персоналу она вернёт ноль
        // строк, и «Задачи: 7» без прогресса — честнее, чем «0 из 7».
        preview || eventsOnly
          ? Promise.resolve(new Map<string, { total: number; closed: number }>())
          : loadTaskProgress(course.id),
        // Пробник у ученика свой (бланк, сдача, результат); в предпросмотре —
        // только расписание, без чужих бланков (§178, §224.2).
        eventsOnly || previewId ? [] : loadMockExams(group.id, preview),
        // §288. Курс «по прохождению»: открытость уроков решает база (персоналу —
        // расчёт «ученик без прогресса» для превью). Курс по датам — 'schedule'.
        previewId ? null : fetchCourseTopicLocks(course.id),
      ])
      const lockById = topicLocks?.mode === 'progress'
        ? new Map(topicLocks.topics.map(l => [l.topic_id, l]))
        : null

      // 5. Попытки ученика: ДЗ и тесты. В предпросмотре — не читаем: у
      // персонала своих попыток нет, а под его RLS пришли бы чужие.
      const homeworkIds   = homeworkRows.map(h => h.id)
      const assignmentIds = assignmentRows.map(a => a.id)
      type CourseAttempt = TopicHomeworkAttemptRow & { topic_homework_reviews: TopicHomeworkReviewRow[] | null }
      type TestAttemptRow = { assignment_id: string; status: string; total_points: number | null; max_points: number | null }

      const [attempts, testAttempts, markRows] = studentId === null
        ? [[] as CourseAttempt[], [] as TestAttemptRow[], [] as { topic_id: string; group_key: string }[]]
        : await Promise.all([
          (async () => {
            if (embedAttempts) return homeworkRows.flatMap(hw => hw.topic_homework_attempts ?? [])
            if (!homeworkIds.length) return [] as CourseAttempt[]
            const { data, error } = await supabase
              .from('topic_homework_attempts')
              .select('id, homework_id, student_id, attempt_number, status, submitted_at, created_at, updated_at, topic_homework_reviews(id, attempt_id, reviewer_id, decision, comment, score, created_at)')
              .eq('student_id', studentId)
              .in('homework_id', homeworkIds)
            if (error) throw new Error(error.message ?? 'Не удалось загрузить попытки')
            return (data || []) as unknown as CourseAttempt[]
          })(),
          (async () => {
            if (!assignmentIds.length) return [] as TestAttemptRow[]
            const { data, error } = await supabase
              .from('topic_test_attempts')
              .select('assignment_id, status, total_points, max_points')
              .eq('student_id', studentId)
              .in('assignment_id', assignmentIds)
            if (error) throw new Error(error.message ?? 'Не удалось загрузить результаты тестов')
            return (data || []) as unknown as TestAttemptRow[]
          })(),
          // §280: самоотметки «Отметить как сделанное» — для «пройдено» у тем без работы.
          // Ошибку глотаем: без отметок экран рисуется, просто такие темы не пройдены.
          (async () => {
            if (eventsOnly || !topicIds.length) return [] as { topic_id: string; group_key: string }[]
            const { data, error } = await supabase
              .from('topic_section_marks')
              .select('topic_id, group_key')
              .eq('student_id', studentId)
              .in('topic_id', topicIds)
            if (error) { console.warn('Не удалось загрузить отметки тем', error); return [] }
            return (data || []) as { topic_id: string; group_key: string }[]
          })(),
        ])

      // 6. Проверки пришли вместе с попытками. Вложенное чтение не отбрасывает попытки без проверки.
      const reviewsByAttempt = new Map(attempts.map(a => [a.id, a.topic_homework_reviews]))

      // 7. Индексы
      const marksByTopic = new Map<string, Set<TopicGroupKey>>()
      for (const r of markRows) {
        const set = marksByTopic.get(r.topic_id) ?? new Set<TopicGroupKey>()
        set.add(r.group_key as TopicGroupKey)
        marksByTopic.set(r.topic_id, set)
      }
      const sectionMap = sectionsFromMaterials(materialRows)
      const videoGuids = firstVideoGuidByTopic(materialRows)
      const videoThumbs = firstVideoThumbByTopic(materialRows)

      const hwByTopic = new Map<string, (typeof homeworkRows)[number]>()
      for (const hw of homeworkRows) if (!hwByTopic.has(hw.topic_id)) hwByTopic.set(hw.topic_id, hw)

      const attemptsByHw = new Map<string, TopicHomeworkAttemptRow[]>()
      for (const a of attempts) {
        const list = attemptsByHw.get(a.homework_id) ?? []
        list.push(a)
        attemptsByHw.set(a.homework_id, list)
      }

      const assignmentByTopic = new Map<string, any>()
      for (const a of assignmentRows) if (!assignmentByTopic.has(a.topic_id)) assignmentByTopic.set(a.topic_id, a)

      const testAttemptByAssignment = new Map<string, { status: string; total_points: number | null; max_points: number | null }>()
      for (const ta of testAttempts) testAttemptByAssignment.set(ta.assignment_id, ta)

      // 8. Сборка
      const result: ModuleProgress[] = (mods || []).map((m: any) => {
        const topics: TopicProgress[] = (m.topics || [])
          .sort((a: any, b: any) => a.order_index - b.order_index)
          .map((t: any) => {
            const sections = new Set<TopicSection>(sectionMap[t.id] ?? [])

            const hw = hwByTopic.get(t.id) ?? null
            const hwAttempts = hw ? attemptsByHw.get(hw.id) ?? [] : []
            const hwStatus = hw ? homeworkStatus(hwAttempts) : null
            const shown = statusAttempt(hwAttempts)
            const review = shown ? reviewOfAttempt(reviewsByAttempt.get(shown.id) ?? [], shown.id) : null
            if (hw) sections.add('homework')

            const assignment = assignmentByTopic.get(t.id) ?? null
            const testAttempt = assignment ? testAttemptByAssignment.get(assignment.id) ?? null : null
            const tStatus = assignment ? testStatus(testAttempt) : null
            if (assignment) sections.add('test')

            const testRel = assignment?.topic_tests
            const testTitle = Array.isArray(testRel) ? testRel[0]?.title ?? null : testRel?.title ?? null

            const progress = topicProgress({
              hasHomework: !!hw, hwStatus, hasTest: !!assignment, testStatus: tStatus,
            })

            return {
              id:             t.id,
              title:          t.title,
              order_index:    t.order_index,
              max_score:      t.max_score,
              available_from: previewId ? null : t.available_from,
              is_open:        previewId ? true : t.is_open ?? null,
              progress:       lockById?.has(t.id)
                ? {
                    open: lockById.get(t.id)!.open, note: progressNote(lockById.get(t.id)!),
                    afterTopicId: lockById.get(t.id)!.after_topic_id, afterTitle: lockById.get(t.id)!.after_title,
                    opensOn: lockById.get(t.id)!.opens_on,
                  }
                : null,
              kind:           t.kind ?? null,
              lesson_format:  t.lesson_format ?? null,
              video_guid:     videoGuids.get(t.id) ?? null,
              video_thumb:    videoThumbs.get(t.id) ?? null,
              sections,
              hw_id:           hw?.id ?? null,
              hw_autocheck:    hw?.autocheck === true,
              hw_title:        hw?.title ?? null,
              hw_instructions: hw?.instructions ?? null,
              hw_due_at:       hw?.due_at ?? null,
              hw_grade_scale:  hw?.grade_scale ?? null,
              hw_status:       hwStatus,
              hw_score:        review?.score ?? null,
              hw_max:          homeworkMax(hw?.grade_scale ?? null),
              hw_comment:      review?.comment ?? null,
              test_assignment_id: assignment?.id ?? null,
              test_title:         testTitle,
              test_status:        tStatus,
              test_points:        testAttempt?.total_points ?? null,
              test_max_points:    testAttempt?.max_points ?? null,
              tasks_total:      taskProgress.get(t.id)?.total ?? 0,
              tasks_closed:     taskProgress.get(t.id)?.closed ?? 0,
              completed_count:  progress.completed,
              assignment_count: progress.assigned,
            }
          })

        const done  = topics.reduce((sum, topic) => sum + topic.completed_count, 0)
        const total = topics.reduce((sum, topic) => sum + topic.assignment_count, 0)

        // Счёт тем идёт по тому же правилу, что и открытость темы на её
        // странице (§59): `isTopicOpen` внутри `countTopics`, своей копии нет.
        const counters = countTopics(topics.map(topic => ({
          is_open: topic.is_open,
          available_from: topic.available_from,
          progress: topic.progress,
          hasHomework: !!topic.hw_id,
          hwStatus: topic.hw_status,
          tasksTotal: topic.tasks_total,
          tasksClosed: topic.tasks_closed,
          markableGroups: topicGroups([...topic.sections] as TopicSection[]).filter(isSelfMarkable),
          marks: marksByTopic.get(topic.id),
        })))

        return {
          id: m.id, title: m.title, order_index: m.order_index, topics, done, total, counters,
        }
      })

      setCourseLocks(topicLocks)
      setModules(result)
      setMockExams(mockExams)
    } catch (e) {
      console.error('Failed to load student course program', e)
      setError(e instanceof Error ? e.message : 'Не удалось загрузить программу курса')
    } finally {
      setLoading(false)
    }
  }

  return { course, modules, mockExams, courseLocks, loading, error, reload }
}
