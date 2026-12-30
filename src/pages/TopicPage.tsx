import { useCoursePreview } from '@/lib/coursePreview'
import { Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { useParams, useNavigate, useSearchParams } from 'react-router-dom'
import {
  ArrowLeft, Clock, ExternalLink,
  Loader2, Lock, Play, AlertCircle,
} from 'lucide-react'
import { supabase } from '@/lib/supabase'
import { useAuthStore } from '@/store/authStore'
import { usePreviewMode } from '@/store/staffModeStore'
import { isTopicOpen, willOpenByDate } from '@/lib/topicAvailability'
import { useTopicMaterialItems } from '@/hooks/useTopicMaterialItems'
import { useTopicSolutionState } from '@/hooks/useTopicSolutionState'
import { TopicMaterialItems } from '@/components/courseProgram/TopicMaterialItems'
import { WatchedVideo } from '@/components/courseProgram/WatchedVideo'
import { useVideoWatchMarks } from '@/hooks/useVideoWatchMarks'
import { lazyPage } from '@/lib/lazyPage'
import {
  TOPIC_KIND_LABEL, formatMoscowDay, formatMoscowShort, formatMoscowTime, isTimedKind, normalizeTopicKind, type TopicKind,
} from '@/lib/timedWork'
import { useTopicTimedWindow } from '@/hooks/useTimedWork'
import { useAwayTracker, useWorkOpenMark } from '@/hooks/useWorkActivity'
import { useWorkModeStore } from '@/store/workModeStore'
import { TopicTestStudent } from '@/components/courseProgram/TopicTestStudent'
import { TopicTasksStudent } from '@/components/courseProgram/TopicTasksStudent'
import { useTopicTasks } from '@/hooks/useTopicTasks'
import { useTopicTraining } from '@/hooks/useTopicTraining'
import { TopicTrainingStudent } from '@/components/courseProgram/TopicTrainingStudent'
import { subtopicsForStudent } from '@/lib/training'
import {
  STUDENT_SECTION_ORDER, getVideoEmbedUrl, groupTopicSections, isMaterialSection,
  visibleMaterialsForStudent,
  isTopicSectionVisible,
  type TopicMaterialSection, type TopicSection,
} from '@/lib/topicMaterialItems'
import { useMyTopicHomeworkState, TOPIC_HOMEWORK_STATE_LABEL } from '@/hooks/useMyTopicHomeworkState'
import { type TopicGroupKey } from '@/lib/topicProgress'
import { useMyMockExams } from '@/hooks/useMyMockExams'
import { MockExamAlert } from '@/components/student/MockExamAlert'
import { TopicAutocheckStudent } from '@/components/courseProgram/TopicAutocheckStudent'
import { useTopicAutocheck } from '@/hooks/useTopicAutocheck'
import { isWorkPlanItemId } from '@/lib/studentWorkPlan'
import { hasAutocheckHomework, normalizeLessonFormat, type LessonFormat } from '@/lib/autocheck'
import type { TopicHomeworkRow } from '@/lib/topicHomework'
import { TopicRatingBlock } from '@/components/courseProgram/TopicRatingBlock'
import { TopicFeedbackCard } from '@/components/courseProgram/TopicFeedbackCard'
import { topicFeedbackEnabled } from '@/lib/topicFeedback'
import { TopicLessonEvents } from '@/components/student/course/LessonEvents'
import { cn } from '@/utils/cn'
import { SubscriptionLockBanner } from '@/components/subscription/SubscriptionLockBanner'
import { useCourseTopicLocks } from '@/hooks/useCourseTopicLocks'
import { progressNote } from '@/lib/progressUnlock'
import { readPagePosition, savePagePosition, takeScrollPosition } from '@/lib/pagePosition'
import { noteNav } from '@/lib/perf/rum'
import { useScreenReadyTiming } from '@/hooks/useScreenReadyTiming'
import { ownStudentRow } from '@/lib/ownStudent'
import { LessonNavigation } from '@/components/student/course/LessonNavigation'
import { usesLessonTasksOnlyHomework, usesOnlineHomework } from '@/lib/onlineHomeworkTopics'

const TopicHomeworkStudent = lazyPage('TopicHomeworkStudent', async () => ({
  default: (await import('@/components/courseProgram/TopicHomeworkStudent')).TopicHomeworkStudent,
}))
const TopicTimedWorkStudent = lazyPage('TopicTimedWorkStudent', async () => ({
  default: (await import('@/components/courseProgram/TopicTimedWorkStudent')).TopicTimedWorkStudent,
}))

// ─── Types ────────────────────────────────────────────────────────────────────

interface TopicInfo {
  id:             string
  title:          string
  order_index:    number
  available_from: string | null
  is_open:        boolean | null
  module_id:      string | null
  module_title:   string
  course_title:   string
  /** §282: для плашки «курс закрыт подпиской». */
  course_id:      string | null
  group_id:       string | null
  group_name:     string
  /** §240. Урок / проверочная / контрольная. */
  kind:           TopicKind
  /** §266. Пометка урока: «Тренировочный» / «Формат ЕГЭ» / нет. */
  lesson_format:  LessonFormat | null
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getYouTubeEmbed(url: string): string | null {
  if (!url) return null
  try {
    const u = new URL(url)
    if (u.hostname === 'youtu.be') return `https://www.youtube.com/embed${u.pathname}`
    const v = u.searchParams.get('v')
    if (v) return `https://www.youtube.com/embed/${v}`
    if (u.pathname.startsWith('/embed/')) return url
  } catch { return null }
  return null
}

function isVimeo(url: string) {
  try { return new URL(url).hostname.includes('vimeo') } catch { return false }
}

function getVimeoEmbed(url: string): string | null {
  try {
    const id = url.match(/vimeo\.com\/(\d+)/)?.[1]
    return id ? `https://player.vimeo.com/video/${id}` : null
  } catch { return null }
}

// ─── Page ─────────────────────────────────────────────────────────────────────

/**
 * §250. Встраивание в страницу персонала (вкладка курса «Курс»): группа и тема
 * приходят пропсами, а не из адреса; своя шапка ученика («Назад», «Мои курсы ›
 * курс › раздел») не рисуется — хлебные крошки у вкладки свои, — а под
 * названием темы встаёт полоса учителя `staffBar`. Режим «как ученик» задаёт
 * `<StudentViewScope>` снаружи (`usePreviewMode()` = true), второй ветки здесь
 * нет. На маршруте ученика пропсов нет — страница та же, что была.
 */
export interface TopicPageProps {
  groupId?: string
  topicId?: string
  staffBar?: ReactNode
}

export function TopicPage(props: TopicPageProps = {}) {
  const params = useParams<{ groupId: string; topicId: string }>()
  const profileId = useAuthStore(s => s.profile?.id)
  return <TopicPageContent key={`${profileId}:${props.groupId ?? params.groupId}:${props.topicId ?? params.topicId}`} {...props} />
}

function TopicPageContent({ groupId: groupIdProp, topicId: topicIdProp, staffBar }: TopicPageProps) {
  const params = useParams<{ groupId: string; topicId: string }>()
  const groupId = groupIdProp ?? params.groupId
  const topicId = topicIdProp ?? params.topicId
  const lessonTasksOnly = !!topicId && usesLessonTasksOnlyHomework(topicId)
  const embedded = staffBar !== undefined
  const profile  = useAuthStore(s => s.profile)
  const profileId = profile?.id
  const navigate = useNavigate()
  // Предпросмотр глазами ученика (§178): строки `students` у владельца нет,
  // тему берём под RLS персонала; личные хуки ниже в этом режиме отдают
  // пустое состояние и ничего не пишут.
  const preview  = usePreviewMode()
  const session = useCoursePreview()
  const previewId = session?.courseId
  // В предпросмотре обход закрытой темы не действует: ученик закрытую тему
  // не видит — и владелец в его роли не должен.
  const canBypassAvailability = !preview && !!profile?.role && ['teacher', 'curator', 'admin', 'owner'].includes(profile.role)

  const [topic,   setTopic]   = useState<TopicInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [homework, setHomework] = useState<Pick<TopicHomeworkRow, 'id' | 'autocheck' | 'photo_task_numbers'> | null | undefined>()
  const [hasHomework, setHasHomework] = useState(false)
  const [hasTest, setHasTest] = useState(false)
  // `?tab=homework` — «Перейти к ДЗ» из раздела «Домашние задания» (ЛК, 15.10):
  // открыть урок сразу на вкладке. Нет такой вкладки — как без параметра.
  const [searchParams] = useSearchParams()
  // Раздел — из адреса, иначе тот, что был открыт до ухода на страницу видео
  // (письмо 27.10, iPhone: «назад» возвращает в урок на то же место).
  const [chosen, setChosen] = useState<string | null>(() =>
    session ? null : searchParams.get('tab') ?? readPagePosition(window.location.pathname)?.tab ?? null)
  useEffect(() => { if (!previewId) savePagePosition(window.location.pathname, { tab: chosen }) }, [chosen, previewId])
  /** §239. Ряд вкладок — к нему докручиваем после «Авторское решение». */
  const tabsRef = useRef<HTMLDivElement>(null)

  // Видео темы живёт в topic_material_items: плитка «Видео» в модалке
  // преподавателя пишет ссылку туда (kind='video'), старая topic_materials
  // здесь больше не читается.
  const { materials, loading: materialsLoading, error: materialsError, reload: reloadMaterials } = useTopicMaterialItems(topicId ?? null)

  // Существует ли решение и открыто ли оно этому ученику. Сами материалы
  // решения до проверки не приходят вовсе — здесь только флаги, без путей
  // к файлам (§258: плюс «есть критерии» и «есть условие»).
  const studentSolution = useTopicSolutionState(lessonTasksOnly || previewId ? null : topicId ?? null)
  const solutionState = previewId ? { ...studentSolution, unlocked: true } : studentSolution

  // Задачи к уроку (§162). Хук живёт здесь, а не внутри вкладки: страница
  // показывает «решено N из M» в шапке группы, и второй такой же запрос при
  // открытии урока был бы лишним. Ученический RPC создаёт выдачу при первом
  // обращении, поэтому наличие задач определяем по его ответу.
  const topicTasks = useTopicTasks(topicId ?? undefined)

  // Тренировка (§234) — задачник по кодификатору, своя группа вкладок между
  // «Теорией» и «Уроком». Ученику скрытые подтемы база не отдаёт; фильтр ниже
  // нужен предпросмотру персонала, которому RLS отдаёт всё.
  const training = useTopicTraining(topicId ?? null)
  const trainingSubtopics = subtopicsForStudent(training.subtopics)
  const hasTraining = trainingSubtopics.length > 0

  // Самоотметки «Отметить как сделанное» убраны из интерфейса (владелец
  // 15.10): «пройдено» в курсе считается по сданным ДЗ (student_home_courses).

  // Состояние моей работы — словами, для ряда «Домашнее задание».
  const homeworkState = useMyTopicHomeworkState(homework)
  const hasPhotoSubmission = homeworkState.hasPhotoSubmission

  // §224.2. Пробники группы — для баннера «Идёт пробник» сверху. Скриншот
  // жалобы владельца 26.09 был именно отсюда: ученик дошёл до темы, а про
  // идущий пробник тема не говорила ничего.
  const mockByGroup = useMyMockExams([groupId])
  const mockExams = (groupId && mockByGroup[groupId]) || []

  // ── Load data ────────────────────────────────────────────────────────────────

  useEffect(() => {
    if (!topicId || (!groupId && !previewId) || !profileId) return
    let cancelled = false
    const studentProfileId = profileId
    setHomework(undefined)
    setHasHomework(false)
    setHasTest(false)

    const homeworkQuery = supabase.from('topic_homework')
      .select('id, autocheck, photo_task_numbers', { count: 'exact' }).eq('topic_id', topicId)
    const homeworkRead = preview && !previewId ? homeworkQuery.eq('is_published', true) : homeworkQuery
    void Promise.resolve(homeworkRead).then(({ data, count }) => {
      if (cancelled) return
      const rows = data as unknown as typeof homework[]
      setHomework((Array.isArray(rows) ? rows[0] : rows) ?? null)
      setHasHomework((count ?? 0) > 0)
    }, () => { if (!cancelled) setHomework(null) })

    void Promise.resolve(supabase.from('topic_test_assignments')
      .select('id', { count: 'exact', head: true }).eq('topic_id', topicId))
      .then(({ count }) => { if (!cancelled) setHasTest((count ?? 0) > 0) }, () => {})

    async function load() {
      setLoading(true)
      try {
        const [student, topicRes, groupRes] = await Promise.all([
          preview ? null : ownStudentRow(studentProfileId),
          supabase.from('topics')
            .select('id, title, order_index, available_from, is_open, module_id, kind, lesson_format, modules(id, title, courses(id, title, subject))')
            .eq('id', topicId!).maybeSingle(),
          previewId ? null : supabase.from('groups')
            .select('id, name').eq('id', groupId!).maybeSingle(),
        ])
        if (cancelled || (!preview && !student?.data)) return

        const td: any = topicRes.data
        const gd: any = groupRes?.data
        if (!td || (previewId && td.modules?.courses?.id !== previewId)) return

        setTopic({
          id:             td.id,
          title:          td.title,
          order_index:    td.order_index,
          available_from: td.available_from,
          is_open:        td.is_open ?? null,
          module_id:      td.module_id ?? td.modules?.id ?? null,
          module_title:   td.modules?.title || '',
          course_title:   td.modules?.courses?.title || '',
          course_id:      td.modules?.courses?.id ?? null,
          group_id:       groupId ?? null,
          group_name:     gd?.name || '',
          kind:           normalizeTopicKind(td.kind),
          lesson_format:  normalizeLessonFormat(td.lesson_format),
        })
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void load().catch(() => { if (!cancelled) setTopic(null) })
    return () => { cancelled = true }
  }, [topicId, groupId, profileId, profile?.role, preview, previewId])

  // §258. Окно работы по времени — для замка на «Условии» и плашки
  // предпросмотра. У урока не читается вовсе.
  const timedWindow = useTopicTimedWindow(topicId ?? null, !previewId && !!topic && isTimedKind(topic.kind), preview)
  // Окно открылось, пока страница открыта: ученику база теперь отдаёт условие —
  // перечитываем материалы (вкладка «Работа» делает это сама, но ученик может
  // ждать и на вкладке «Условие»). Первый ответ — не «открытие».
  // §263. Идёт СВОЯ работа (режим работы из базы — та же функция, что закрывает
  // каталог и материалы): страница работы ставит отметку «открыл условие»
  // (вкладки «Работа» и «Условие» обе показывают условие) и считает уходы со
  // страницы. Сдал или окно кончилось — режим снят, счёт останавливается.
  const workMode = useWorkModeStore(s => s.work)
  const ownWorkLive = !preview && !!timedWindow.homeworkId
    && workMode?.kind === 'timed' && workMode.homeworkId === timedWindow.homeworkId
  useWorkOpenMark(timedWindow.homeworkId, ownWorkLive)
  useAwayTracker({ homeworkId: timedWindow.homeworkId, active: ownWorkLive })
  const prevOpened = useRef<boolean | null>(null)
  useEffect(() => {
    if (!timedWindow.loaded) return
    const before = prevOpened.current
    prevOpened.current = timedWindow.opened
    if (before === false && timedWindow.opened) reloadMaterials?.()
  }, [timedWindow.loaded, timedWindow.opened, reloadMaterials])

  // В предпросмотре эталоны персонала сбрасываются «как у нового ученика».
  const autocheckHomework = !!topic && topic.id === topicId && !isTimedKind(topic.kind)
    && hasAutocheckHomework(topic.lesson_format, homework?.autocheck === true)
  const planItem = searchParams.get('planItem')
  const repeatItemId = !preview && isWorkPlanItemId(planItem) ? planItem : null
  const repeatTasks = searchParams.get('repeat') === 'tasks' ? repeatItemId : null
  const repeatHomework = searchParams.get('repeat') === 'homework' ? repeatItemId : null
  const autocheck = useTopicAutocheck(topicId ?? null, {
    preview, enabled: autocheckHomework, ...(repeatTasks ? { repeatItemId: repeatTasks } : {}),
  })

  // §288. Курс «по прохождению»: замок урока — решение базы; после того как все
  // задачи автопроверки завершены, замки перечитываются — мог открыться следующий.
  const progressLocks = useCourseTopicLocks(previewId ? null : topic?.course_id ?? null, preview ? null : profile?.id ?? null)
  const progressLock = progressLocks.data?.mode === 'progress'
    ? progressLocks.data.topics.find(l => l.topic_id === topicId) ?? null
    : null
  const autocheckFinished = !previewId && !repeatTasks && !!autocheck.state?.finished
  const refreshLocks = progressLocks.refresh
  useEffect(() => {
    if (autocheckFinished) refreshLocks()
  }, [autocheckFinished, refreshLocks])
  // «Открыт урок «…»» — теперь модалкой «Урок пройден / открыт следующий» (письмо 16.10).
  const autocheckTotal = autocheck.state?.total ?? 0

  // ── Derived ──────────────────────────────────────────────────────────────────

  // §285. В предпросмотре персоналу RLS отдаёт и скрытые материалы
  // (`is_visible = false`), а ученик их не видит. Вкладки и их счётчики
  // считаем по тому, что увидит ученик, иначе в предпросмотре висят пустые
  // «Рабочий лист ДЗ» / «Решение ДЗ» у задач с автопроверкой.
  const pdfIds = new Set(lessonTasksOnly ? materials.filter(material =>
    material.kind === 'file' && [material.fileName, material.storagePath].some(path => /\.pdf$/i.test(path ?? '')),
  ).map(material => material.id) : [])
  const visibleMaterials = preview ? visibleMaterialsForStudent(materials) : materials
  const studentMaterials = lessonTasksOnly ? visibleMaterials.filter(material => !pdfIds.has(material.id)) : visibleMaterials

  const videoMaterial = studentMaterials.find(m => m.kind === 'video') ?? null
  const videoUrl   = videoMaterial?.url || ''
  const ytEmbed    = getYouTubeEmbed(videoUrl)
  const vimeoEmbed = isVimeo(videoUrl) ? getVimeoEmbed(videoUrl) : null
  // Bunny — третьим, тем же разбором, что в карточке материала (§168).
  // Прежние две строки оставлены как есть: они и раньше работали, а вот адрес
  // Bunny здесь плеером не становился вовсе — вкладка показывала ссылку
  // «Смотреть видео» наружу. Считать просмотр у ссылки, которая уводит со
  // страницы, нечего, поэтому §204 без этой строки не заработал бы там, где
  // лежат собственные видео школы.
  const embedUrl   = ytEmbed || vimeoEmbed || getVideoEmbedUrl(videoUrl)

  // Отметка «просмотрено» на вкладке «Видео» (§204): своя строка, если она
  // уже записана. В предпросмотре не считаем и не спрашиваем.
  const countsVideoWatch = !preview
  const videoWatchMarks = useVideoWatchMarks(
    videoMaterial ? [videoMaterial.id] : [],
    countsVideoWatch,
    profile?.id ?? null,
  )
  // Сравниваем по локальной дате (YYYY-MM-DD), без сдвига в UTC.
  // В предпросмотре — полное правило открытости (`isTopicOpen`, тумблер и
  // дата): ученику закрытую тумблером тему база не отдаёт, а персоналу отдаёт,
  // и без этой проверки владелец увидел бы то, чего ученик не видит.
  // §288: в курсе «по прохождению» решает только замок из базы (is_open и дата
  // там не действуют); персоналу замок — только в превью.
  // Курс по датам — то же правило, что база (`topic_open_now`): ручное открытие
  // (is_open = true) главнее даты (письмо ЛК_СРОЧНО_открытый_урок_с_будущей_датой.md,
  // 17.10 — раньше здесь у ученика решала одна дата, и открытый вручную урок с
  // датой в будущем показывался «Тема ещё не открыта»).
  const isLocked   = previewId ? false : progressLocks.data?.mode === 'progress'
    ? !!progressLock && !progressLock.open && (preview || !canBypassAvailability)
    : topic
      ? !isTopicOpen(topic) && (preview || !canBypassAvailability)
      : false

  // Вернулись в урок со страницы видео — прокрутка туда, где нажали ▶.
  const restoredScroll = useRef(false)
  useEffect(() => {
    if (previewId || loading || materialsLoading || !topic || restoredScroll.current) return
    restoredScroll.current = true
    const y = takeScrollPosition(window.location.pathname)
    if (y == null) return
    requestAnimationFrame(() => window.scrollTo(0, y))
    noteNav('restore')
  }, [loading, materialsLoading, topic, previewId])

  useScreenReadyTiming('lesson', !embedded && !preview && !!topic && !loading && !materialsLoading && !materialsError)

  const backToSection = () => {
    if (session) {
      session.selectModule(topic?.module_id ?? null)
      session.openLesson(null)
      return
    }
    if (!groupId) { navigate('/my-course'); return }
    const section = topic?.module_id ? `?module=${encodeURIComponent(topic.module_id)}` : ''
    navigate(`/my-course/${groupId}${section}`)
  }
  const backClass = 'mb-3 inline-flex min-h-12 items-center justify-center gap-2 rounded-xl border border-gray-200 bg-white px-5 py-3 text-base font-semibold text-gray-700 shadow-sm transition-colors hover:bg-gray-50 hover:text-gray-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600'

  // ── States ───────────────────────────────────────────────────────────────────

  if (loading) return (
    <div className="flex items-center justify-center h-64 gap-2 text-gray-400">
      <Loader2 size={22} className="animate-spin" />Загрузка…
    </div>
  )

  if (!topic) return (
    <div className="flex flex-col items-center justify-center h-64 gap-3 text-gray-400">
      <AlertCircle size={36} className="opacity-40" />
      <p>Тема не найдена</p>
      <button onClick={backToSection} className={backClass}><ArrowLeft size={20} />Назад</button>
    </div>
  )

  if (isLocked) return (
    <div className="max-w-2xl mx-auto space-y-4">
      {groupId && <MockExamAlert exams={mockExams} groupId={groupId} className="text-left" />}
      {staffBar}
      <div className="mt-12 text-center space-y-4">
      <div className="w-16 h-16 bg-gray-100 rounded-2xl flex items-center justify-center mx-auto">
        <Lock size={28} className="text-gray-400" />
      </div>
      <h2 className="text-xl font-bold text-gray-800">Тема ещё не открыта</h2>
      <p className="text-gray-500 text-sm">
        {progressLock && !progressLock.open
          ? progressNote(progressLock)
          : topic.is_open === false
          ? 'Урок пока закрыт'
          : willOpenByDate(topic)
          ? `Откроется ${new Date(willOpenByDate(topic) + 'T00:00:00').toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' })}`
          : 'Откроется позже'}
      </p>
      <button onClick={backToSection} className={backClass}><ArrowLeft size={20} />Назад к разделу</button>
      </div>
    </div>
  )

  // ── Determine available tabs ─────────────────────────────────────────────
  // Порядок: Видео, Конспект, Теория, Задачи, Решение ДЗ, Домашнее задание, Тест

  type TabKey = 'video' | TopicMaterialSection | 'homework' | 'test' | 'training'

  const availableTabs: TabKey[] = []
  // §240. Проверочная / контрольная: главное на странице — сама работа.
  const timed = isTimedKind(topic.kind)
  const inlinePhotoWorksheet = !lessonTasksOnly && hasPhotoSubmission && hasHomework && !timed

  // «Видео» стоит всегда, даже без видео: до перестройки на вкладки этот блок
  // с заглушкой «Видеоурок ещё не добавлен» был на странице постоянно, и его
  // исчезновение владелец прочитал как пропажу раздела. У работы по времени
  // видео — только если оно правда есть: пустая заглушка над контрольной
  // уводила бы от главного.
  if (!timed || videoMaterial) availableTabs.push('video')

  // Счёт и порядок вкладок берём из общего списка рубрик, а не перечисляем
  // руками: с §95 их семь, и перечень здесь стал бы пятой копией.
  const sectionCounts = Object.fromEntries(
    STUDENT_SECTION_ORDER.map(s => [s, studentMaterials.filter(m => m.section === s).length]),
  ) as Record<TopicMaterialSection, number>

  // §258. «Ответы и критерии» — за тем же гейтом, что решение (RLS:
  // `topic_solution_unlocked`). В предпросмотре персоналу строки отдаются все,
  // поэтому замок ставим и по ним — до PENDING_258 сервер флага не знает.
  const hasCriteria = !!solutionState.hasCriteria || (preview && sectionCounts.criteria > 0)
  const criteriaLocked = hasCriteria && !solutionState.unlocked

  // §258. «Условие» работы по времени. Ученику база отдаёт его с открытием
  // окна (или после сдачи) — закрыто ровно тогда, когда строк нет, а условие
  // есть. Персоналу строки отдаются всегда: в предпросмотре закрываем по окну,
  // как у ученика без сданной работы.
  const hasConditionRows = sectionCounts.worksheet_homework > 0
  const conditionLocked = !previewId && timed && (hasConditionRows || !!solutionState.hasCondition)
    && (preview ? !timedWindow.opened : !hasConditionRows && !materialsLoading)

  for (const s of STUDENT_SECTION_ORDER) {
    // «Решение ДЗ» — особый случай: вкладка нужна и тогда, когда материалов не
    // видно из-за гейта, иначе рубрика выглядит пропавшей. С §258 так же —
    // «Ответы и критерии» и «Условие» работы по времени.
    if (s === 'solution' || (lessonTasksOnly && (s === 'criteria' || s === 'worksheet_homework'))) continue
    if (s === 'criteria' && hasCriteria) { availableTabs.push(s); continue }
    if (s === 'worksheet_homework' && conditionLocked) { availableTabs.push(s); continue }
    if (sectionCounts[s] > 0) availableTabs.push(s)
  }
  if (!lessonTasksOnly && (solutionState.hasSolution || sectionCounts.solution > 0)) availableTabs.push('solution')

  const hasTopicTasks = topicTasks.total > 0
  if (hasHomework || (lessonTasksOnly && hasTopicTasks) || (autocheckHomework && autocheckTotal > 0)) availableTabs.push('homework')
  // Use the lesson's existing assignments so both tabs show the same progress.
  const showOnlineHomework = lessonTasksOnly || (usesOnlineHomework(topic.id) && hasHomework && !timed && !autocheckHomework)
  const hasAnyTest = (hasTest || hasTopicTasks) && isTopicSectionVisible('test')
  if (hasAnyTest) availableTabs.push('test')
  // Отдельным рядом, а не рубрикой перечня: у тренировки нет ни отметки, ни
  // места в «тема пройдена» (решение владельца), и в `TOPIC_SECTION_GROUPS`
  // она сдвинула бы общее определение групп темы (§121, §162).
  if (hasTraining) availableTabs.push('training')
  // §240.1. У проверочной и контрольной ученик видит только саму работу,
  // условие, решение и критерии — остальные вкладки на работе по времени
  // лишние (решение владельца 28.09).
  if (timed) {
    const keep: readonly TabKey[] = ['homework', 'worksheet_homework', 'solution', 'criteria']
    for (let i = availableTabs.length - 1; i >= 0; i -= 1) {
      if (!keep.includes(availableTabs[i])) availableTabs.splice(i, 1)
    }
  }

  // Compute active tab WITHOUT useEffect to avoid infinite loops (PROJECT_STATE §35.2):
  // if chosen tab is no longer available, switch to the first one.
  // §240: у работы по времени по умолчанию открыта сама работа.
  //
  // Владелец 15.10: плеер — над переключателем, а не вкладка «Видео»; ниже
  // крупный переключатель «Теория / Урок / ДЗ / … / Отзыв».
  const tabs: TabKey[] = availableTabs.filter(t => t !== 'video')
  const hasPlayer = availableTabs.includes('video') && !!(videoMaterial || videoUrl)
  const defaultTab: TabKey | null = timed && tabs.includes('homework') ? 'homework' : tabs[0] ?? null
  const reviewOpen = chosen === 'review'
  const homeworkTabPending = (timed || chosen === 'homework') && homework === undefined
  const active: TabKey | null = reviewOpen || homeworkTabPending ? null
    : chosen && tabs.includes(chosen as TabKey) ? (chosen as TabKey)
    : defaultTab

  // ── Render ───────────────────────────────────────────────────────────────────

  /**
   * Отметка группы в её же ряду.
   *
   * Три случая, и все три — про честность подписи:
   *  · «Домашнее задание» — кнопки нет ни в одном состоянии, только состояние
   *    словами: засчитывает преподаватель, приняв работу;
   *  · у персонала кнопки нет вовсе — за ученика не отмечают;
   *  · остальное — самоотметка, и подпись прямо это говорит: «Отметил сам», а
   *    не «прочитал». Автоматический учёт просмотров (§107) живёт отдельно.
   */
  function renderGroupMark(groupKey: TopicGroupKey) {
    if (groupKey === 'homework' && autocheckHomework && !hasPhotoSubmission && autocheck.state) {
      const st = autocheck.state
      return (
        <span
          data-testid="topic-group-autocheck-state"
          className={cn(
            'shrink-0 rounded-lg px-2 py-1 text-[11px] font-medium sm:ml-auto',
            st.finished ? 'bg-emerald-50 text-emerald-800' : 'bg-gray-100 text-gray-500',
          )}
        >
          {st.finished && st.grade !== null ? `оценка ${st.grade} из 100 ✓` : `решено ${st.solved} из ${st.total}`}
        </span>
      )
    }
    if (groupKey === 'homework' && !showOnlineHomework) {
      return (
        <span
          data-testid="topic-group-homework-state"
          className={cn(
            'shrink-0 rounded-lg px-2 py-1 text-[11px] font-medium sm:ml-auto',
            homeworkState.state === 'accepted' ? 'bg-emerald-50 text-emerald-800'
              : homeworkState.state === 'returned' ? 'bg-amber-50 text-amber-800'
                : homeworkState.state === 'submitted' ? 'bg-blue-50 text-blue-700'
                  : 'bg-gray-100 text-gray-500',
          )}
        >
          {TOPIC_HOMEWORK_STATE_LABEL[homeworkState.state]}
          {homeworkState.state === 'accepted' && ' ✓'}
        </span>
      )
    }

    // Задачи к уроку отметки не имеют: группу закрывают решённые задачи.
    // Поэтому вместо кнопки — счёт, тот же, что ученик видит внутри вкладки.
    if (groupKey === 'tasks' || (groupKey === 'homework' && showOnlineHomework)) {
      if (topicTasks.total === 0) return null
      const done = topicTasks.solved >= topicTasks.total
      return (
        <span
          data-testid={groupKey === 'tasks' ? 'topic-group-tasks-state' : 'topic-group-online-homework-state'}
          className={cn(
            'shrink-0 rounded-lg px-2 py-1 text-[11px] font-medium sm:ml-auto',
            done ? 'bg-emerald-50 text-emerald-800' : 'bg-gray-100 text-gray-500',
          )}
        >
          {topicTasks.attemptLimit ? 'верно' : 'решено'} {topicTasks.solved} из {topicTasks.total}
          {done && ' ✓'}
        </span>
      )
    }

    // Самоотметки «Отметить как сделанное» в интерфейсе нет (владелец 15.10).
    return null
  }

  /**
   * Ряды вкладок: группы рубрик (§121) и ряд «Тренировка» сразу после
   * «Теории» — учебный маршрут владельца: теория → тренировка → формат ЕГЭ →
   * ДЗ. Нет «Теории» — ряд встаёт первым.
   */
  const sectionRows = groupTopicSections(tabs.filter(t => t !== 'training') as TopicSection[])
  const tabRows: Array<(typeof sectionRows)[number] | 'training'> = [...sectionRows]
  if (hasTraining) {
    const theoryIdx = sectionRows.findIndex(r => r.group?.key === 'theory')
    tabRows.splice(theoryIdx + 1, 0, 'training')
  }

  /** Крупный переключатель: разделы урока (группы рубрик §121) + «Отзыв». */
  const rawSegments = tabRows.map(row => row === 'training'
    ? { key: 'training', label: 'Тренировка', tabs: ['training'] as string[], groups: [] as TopicGroupKey[] }
    : {
        key: row.group?.key ?? 'other',
        label: !row.group ? 'Ещё'
          : row.group.key === 'homework' ? (timed ? TOPIC_KIND_LABEL[topic.kind] : 'ДЗ')
          : row.group.label,
        tabs: row.sections as string[],
        groups: (row.group ? [row.group.key] : []) as TopicGroupKey[],
      })
  // «Задачи к уроку» — часть «Урока»: одна кнопка вместо двух. Порядок
  // разделов — учебный маршрут: Теория → Тренировка → Урок → ДЗ.
  const tasksSeg = rawSegments.find(sg => sg.key === 'tasks')
  const lessonSeg = rawSegments.find(sg => sg.key === 'lesson')
  if (tasksSeg && lessonSeg) {
    lessonSeg.tabs.push(...tasksSeg.tabs)
    lessonSeg.groups.push(...tasksSeg.groups)
  } else if (tasksSeg) tasksSeg.label = 'Урок'
  const SEG_ORDER = ['theory', 'training', 'lesson', 'tasks', 'homework', 'other']
  const segments = rawSegments
    .filter(sg => !(sg === tasksSeg && lessonSeg))
    .sort((a, b) => SEG_ORDER.indexOf(a.key) - SEG_ORDER.indexOf(b.key))
  const activeSeg = reviewOpen || homeworkTabPending ? null : segments.find(sg => active && sg.tabs.includes(active)) ?? segments[0] ?? null

  /** Плеер урока — над переключателем (владелец 15.10). */
  function renderPlayer() {
    if (!hasPlayer) return null
    return embedUrl && videoMaterial ? (
      // Тот же iframe с приёмником событий и отметкой «просмотрено» (§204).
      <WatchedVideo
        materialId={videoMaterial.id}
        embed={embedUrl}
        title="Видео темы"
        countWatch={countsVideoWatch}
        watchMark={videoWatchMarks[videoMaterial.id]}
        thumbFile={videoMaterial.kind === 'video' ? videoMaterial.thumbFile : null}
        frameClassName="aspect-video w-full overflow-hidden rounded-2xl bg-black shadow-md"
        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen"
      />
    ) : videoUrl ? (
      <a href={videoUrl} target="_blank" rel="noopener noreferrer"
        className="flex items-center gap-4 rounded-2xl bg-black p-6 shadow-md transition-colors hover:bg-gray-900">
        <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-xl bg-red-600">
          <Play size={26} className="ml-1 text-white" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-white">Смотреть видео</div>
          <div className="mt-0.5 truncate text-xs text-gray-400">{videoUrl}</div>
        </div>
        <ExternalLink size={16} className="text-gray-500" />
      </a>
    ) : null
  }

  /** Содержимое одной рубрики; в разделе рубрики идут подряд (владелец 15.10). */
  function renderOnlineHomework() {
    return (
      <section aria-labelledby="topic-online-homework-heading" className="space-y-3">
        <h2 id="topic-online-homework-heading" className="text-base font-semibold text-gray-900">
          Задания с автопроверкой
        </h2>
        <TopicTasksStudent tasks={topicTasks} />
      </section>
    )
  }

  function renderSection(key: TabKey) {
    if (!topic) return null
    return key === 'solution' && solutionState.hasSolution && !solutionState.unlocked ? (
        <div className="rounded-2xl border border-dashed border-amber-300 bg-amber-50/60 px-4 py-8 text-center">
          <Lock size={20} className="mx-auto text-amber-500" />
          <p className="mt-2 text-sm font-medium text-amber-900">Решение пока закрыто</p>
          <p className="mt-1 text-sm text-amber-800">
            Оно откроется, когда преподаватель проверит вашу работу. Так задание остаётся заданием.
          </p>
        </div>
      ) : key === 'criteria' && criteriaLocked ? (
        <div data-testid="topic-criteria-locked" className="rounded-2xl border border-dashed border-amber-300 bg-amber-50/60 px-4 py-8 text-center">
          <Lock size={20} className="mx-auto text-amber-500" />
          <p className="mt-2 text-sm font-medium text-amber-900">Ответы и критерии пока закрыты</p>
          <p className="mt-1 text-sm text-amber-800">
            Откроются, когда преподаватель проверит вашу работу.
          </p>
        </div>
      ) : key === 'worksheet_homework' && conditionLocked ? (
        <div data-testid="topic-condition-locked" className="rounded-2xl border border-dashed border-graphite-300 bg-white px-4 py-8 text-center">
          <Lock size={20} className="mx-auto text-graphite-400" />
          <p className="mt-2 text-sm font-medium text-graphite-900">
            {timedWindow.opensAt && !timedWindow.opened
              ? `Условие откроется ${formatMoscowDay(timedWindow.opensAt)} в ${formatMoscowTime(timedWindow.opensAt)}`
              : timedWindow.opensAt
                ? 'Условие открывается — обновите страницу'
                : 'Время работы ещё не назначено'}
          </p>
          <p className="mt-1 text-sm text-graphite-600">
            {timedWindow.opensAt
              ? 'Оно появится в момент начала работы — до этого его не видно.'
              : 'Условие откроется в момент начала — учитель поставит дату и время.'}
          </p>
        </div>
      ) : isMaterialSection(key) ? (
        // По общему списку, а не перечислением: с §95 рубрик семь, и вкладка
        // «Решение задач» открывалась пустой — её не было в перечне (§100).
        <TopicMaterialItems topicId={topic.id} canManage={false} section={key}
          preloaded={{ materials, loading: materialsLoading, error: materialsError }}
          // Ролик плеера сверху в рубрике не повторяем: два iframe одного видео (письмо 19.10).
          hideIds={[...pdfIds, ...(hasPlayer && videoMaterial ? [videoMaterial.id] : [])]} />
      ) : key === 'training' ? (
        <TopicTrainingStudent topicId={topic.id} subtopics={trainingSubtopics} countView={!preview} />
      ) : key === 'homework' && timed ? (
        <TopicTimedWorkStudent
          topicId={topic.id}
          kind={topic.kind}
          onOpenSection={section => {
            setChosen(section)
            window.requestAnimationFrame(() => tabsRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' }))
          }}
          // Окно открылось или работа проверена — сервер отдаёт новые
          // материалы (условие, решение, критерии): перечитываем вкладки.
          onPhaseChange={() => { reloadMaterials?.() }}
        />
      ) : key === 'homework' && lessonTasksOnly ? renderOnlineHomework()
      : key === 'homework' && autocheckHomework && (!hasPhotoSubmission || !!repeatTasks) ? (
        autocheck.state ? (
          <TopicAutocheckStudent state={autocheck.state} onCheck={autocheck.check} preview={preview} />
        ) : (
          <div className="flex items-center justify-center gap-2 py-10 text-sm text-gray-400">
            {autocheck.loading ? <><Loader2 size={16} className="animate-spin" />Загрузка задач…</> : autocheck.error ?? 'Задачи сейчас недоступны'}
          </div>
        )
      ) : key === 'homework' ? (
        <div className="space-y-4">
          {showOnlineHomework && renderOnlineHomework()}
          {autocheckHomework && autocheck.state && autocheckTotal > 0 && (
            <TopicAutocheckStudent state={autocheck.state} onCheck={autocheck.check} preview={preview} />
          )}
          <TopicHomeworkStudent
            key={topic.id + (repeatHomework ?? '')}
            topicId={topic.id}
            allowSubmission={!showOnlineHomework}
            workPlanRepeatItemId={repeatHomework}
            worksheetMaterials={inlinePhotoWorksheet ? studentMaterials.filter(material => material.section === 'worksheet_homework') : undefined}
            onSubmitted={repeatHomework ? undefined : homeworkState.markSubmitted}
            // §239. После «Принято» разбор ведёт к вкладке «Решение ДЗ».
            solution={{ unlocked: solutionState.unlocked, hasSolution: solutionState.hasSolution }}
            onOpenSolution={() => {
              setChosen('solution')
              window.requestAnimationFrame(() => tabsRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' }))
            }}
          />
        </div>
      ) : key === 'test' ? (
        /* Задачи к уроку (§162) и тест из банка — разные системы. Если есть
           оба, показываем оба с подписями, а не выбираем один молча. */
        <div className="space-y-6">
          {hasTopicTasks && (
            <section>
              {hasTest && (
                <h3 className="mb-2 text-sm font-semibold text-gray-700">Задачи к уроку</h3>
              )}
              <TopicTasksStudent tasks={topicTasks} />
            </section>
          )}
          {hasTest && (
            <section>
              {hasTopicTasks && (
                <h3 className="mb-2 text-sm font-semibold text-gray-700">Тест по теме</h3>
              )}
              <TopicTestStudent topicId={topic.id} />
            </section>
          )}
        </div>
      ) : null
  }

  return (
    // §239. На вкладке ДЗ разбор проверенной работы с 1024 идёт в две колонки
    // (страницы с рамками | задания) — в 768 px им тесно, вкладке дана ширина.
    // На компьютере колонка по центру экрана, а не прижата влево (просьба владельца 14.11).
    <div className={cn('mx-auto max-w-3xl space-y-6 pb-10', activeSeg?.tabs.includes('homework') && 'lg:max-w-5xl')}>

      {groupId && <MockExamAlert exams={mockExams} groupId={groupId} />}

      {/* «Урок пройден / открыт следующий» (письмо 16.10) — вместо полоски «🔓 Открыт урок»:
          ДЗ сдано — программа перечитывается, модалка сразу. Только ученику. */}
      {!preview && !embedded && groupId && profile?.role === 'student' && !homeworkState.loading && (
        <TopicLessonEvents who={profile.id} courseId={topic.course_id} groupId={groupId} refreshKey={homeworkState.state} />
      )}

      {/* §282. Прямая ссылка на тему закрытого подпиской курса: объяснить, а не показать пустоту. */}
      {!preview && <SubscriptionLockBanner courseId={topic.course_id} />}

      {/* ── Шапка: «Назад» и название темы (владелец 15.10) ── */}
      <div>
        {!embedded && (
          <button onClick={backToSection} className={backClass}>
            <ArrowLeft size={20} />Назад к разделу
          </button>
        )}
        {/* §240. Метка работы по времени — над названием: это не урок. */}
        {timed && (
          <span data-testid="topic-kind-badge" className="mb-2 inline-flex items-center gap-1.5 rounded-full bg-primary-900 px-2.5 py-1 text-xs font-extrabold text-white">
            <Clock size={12} className="shrink-0" />
            {TOPIC_KIND_LABEL[topic.kind]}
          </span>
        )}
        <h1 className="text-2xl font-bold text-gray-900">{topic.title}</h1>
      </div>

      {/* §250. Полоса учителя — только во встроенном виде («Курс» у персонала). */}
      {staffBar}

      {/* §258. Предпросмотр работы по времени: чьи это замки и когда они
          откроются. Без строки владелец читал вкладки персонала как ученические. */}
      {preview && !session && timed && (
        <p data-testid="topic-preview-locks" className="flex items-start gap-1.5 text-[12.5px] leading-snug text-graphite-600">
          <Lock size={13} className="mt-0.5 shrink-0 text-graphite-400" />
          <span>
            Замки показаны как у ученика: условие — {timedWindow.opensAt ? `с ${formatMoscowShort(timedWindow.opensAt)}` : 'когда будет назначено время'},
            {' '}решение и критерии — после проверки.
          </span>
        </p>
      )}

      {/* ── Плеер урока: сверху, вне вкладок (владелец 15.10) ── */}
      {hasPlayer && <div data-testid="topic-player">{renderPlayer()}</div>}

      {/* ── Переключатель разделов ──
          Крупно: «Теория / Урок / ДЗ» (группы рубрик §121, состав — в
          `topicMaterialItems.ts`) и «Отзыв». Под ним — рубрики выбранного
          раздела «таблетками» и отметка группы (§122) в том же ряду. */}
      <div ref={tabsRef} role="tablist" aria-label="Разделы темы" className="scroll-mt-4 space-y-3">
        <div className="flex gap-1 rounded-2xl border border-gray-200 bg-white p-1 shadow-sm" data-testid="topic-segments">
          {segments.map(sg => (
            <button
              key={sg.key}
              type="button"
              aria-pressed={activeSeg?.key === sg.key}
              data-testid={`topic-seg-${sg.key}`}
              onClick={() => setChosen(sg.tabs.includes('homework') ? 'homework' : sg.tabs[0])}
              className={cn(
                'min-w-0 flex-1 truncate rounded-xl px-1.5 py-2.5 text-[14px] font-bold transition-colors sm:px-3 sm:text-[15px]',
                activeSeg?.key === sg.key ? 'bg-primary-600 text-white shadow' : 'text-gray-600 hover:bg-gray-50 hover:text-gray-900',
              )}
            >
              {sg.label}
            </button>
          ))}
          <button
            type="button"
            aria-pressed={reviewOpen}
            data-testid="topic-seg-review"
            onClick={() => setChosen('review')}
            className={cn(
              'min-w-0 flex-1 truncate rounded-xl px-1.5 py-2.5 text-[14px] font-bold transition-colors sm:px-3 sm:text-[15px]',
              reviewOpen ? 'bg-primary-600 text-white shadow' : 'text-gray-600 hover:bg-gray-50 hover:text-gray-900',
            )}
          >
            Отзыв
          </button>
        </div>

        {/* Под переключателем — только состояние раздела словами (ДЗ, задачи);
            кнопки «Отметить как сделанное» нет (владелец 15.10). */}
        {activeSeg && activeSeg.groups.some(g => g === 'homework' || g === 'tasks') && (
          <div className="flex flex-wrap items-center justify-end gap-2" data-testid={`topic-tab-group-${activeSeg.key}`}>
            {activeSeg.groups.filter(g => g === 'homework' || g === 'tasks').map(g => <span key={g}>{renderGroupMark(g)}</span>)}
          </div>
        )}
      </div>


      {/* ── Tab content ── */}
      {homeworkTabPending && !reviewOpen ? (
        <div role="status" className="rounded-2xl border border-dashed border-gray-200 py-10 text-center text-sm text-gray-400">
          Загрузка задания…
        </div>
      ) : tabs.length === 0 && !reviewOpen && !hasPlayer ? (
        <div className="rounded-2xl border border-dashed border-gray-200 py-10 text-center text-sm text-gray-400">
          {materialsLoading ? 'Загрузка материалов…' : materialsError ?? 'Преподаватель ещё не добавил материалы'}
        </div>
      ) : activeSeg && !reviewOpen ? (
        // Владелец 15.10: рубрики раздела — подряд, без подвкладок.
        <div className="space-y-4" data-testid="topic-section-stack">
          {activeSeg.tabs.filter(key => !inlinePhotoWorksheet || key !== 'worksheet_homework').map(k => (
            <div key={k} data-testid={`topic-section-${k}`}>
              <Suspense fallback={<Loader2 role="status" aria-label="Загрузка задания" className="mx-auto animate-spin text-gray-400" />}>
                {renderSection(k as TabKey)}
              </Suspense>
            </div>
          ))}
        </div>
      ) : null}

      {/* §271. «Оцените урок» — раздел «Отзыв» переключателя (владелец 15.10).
          В предпросмотре виден, но выключен. */}
      {reviewOpen && <TopicRatingBlock topicId={topic.id} preview={preview} />}
      {/* Опрос по уроку (письмо 16.10) — своя карточка сразу под оценкой.
          Владелец 11.11: только в разделе «Отзыв», а не под каждым разделом
          урока — опрос грузится, лишь когда ученик сам открыл «Отзыв».
          У работы по времени опроса нет. */}
      {reviewOpen && !timed && topicFeedbackEnabled() && <TopicFeedbackCard topicId={topic.id} preview={preview} />}
      {!embedded && !timed && (session || groupId) && topic.course_id && (
        <LessonNavigation groupId={groupId} courseId={topic.course_id} topicId={topic.id}
          locks={progressLocks.data} onOpen={session?.openLesson} bypassAvailability={!!session || canBypassAvailability} />
      )}
    </div>
  )
}
