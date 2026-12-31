import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { Eye, RotateCcw } from 'lucide-react'
import { StudentViewScope } from '@/store/staffModeStore'
import { useStudentTheme } from '@/store/studentThemeStore'
import { supabase } from '@/lib/supabase'
import { CoursePreviewContext, type PreviewLesson } from '@/lib/coursePreview'

const Course = lazy(() => import('@/pages/StudentCoursePage').then(m => ({ default: m.StudentCoursePage })))
const Lesson = lazy(() => import('@/pages/TopicPage').then(m => ({ default: m.TopicPage })))

async function canPreviewCourse(courseId: string, topicId: string | null = null) {
  try {
    const { data, error } = await supabase.rpc('can_preview_course' as never, {
      p_course_id: courseId, p_topic_id: topicId,
    } as never)
    return !error && data === true
  } catch {
    return false
  }
}

export function CoursePreviewButton({ courseId, onOpen }: { courseId: string; onOpen: () => void }) {
  const [allowed, setAllowed] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    void canPreviewCourse(courseId).then(ok => { if (live) setAllowed(ok ? courseId : null) })
    return () => { live = false }
  }, [courseId])
  if (allowed !== courseId) return null
  return (
    <button type="button" onClick={onOpen} className="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-primary-200 bg-primary-50 px-2.5 text-xs font-semibold text-primary-700 hover:bg-primary-100">
      <Eye size={15} aria-hidden />Предпросмотр курса
    </button>
  )
}

// Local navigation keeps the teacher's original course, tab and URL intact.
// Check again on entry and before mounting any lesson hooks, including on reset.
export function CoursePreview({ courseId, onExit }: { courseId: string; onExit: () => void }) {
  const theme = useStudentTheme(s => s.theme)
  const [lessons] = useState(() => new Map<string, PreviewLesson>())
  const [moduleId, selectModule] = useState<string | null>(null)
  const [topicId, setTopicId] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const [gate, setGate] = useState<{ key: string; allowed: boolean } | null>(null)
  const top = useRef<HTMLDivElement>(null)
  const key = [courseId, topicId, revision].join(':')
  function openLesson(id: string | null) {
    setGate(null)
    setTopicId(id)
  }
  useEffect(() => {
    top.current?.scrollIntoView?.({ block: 'start' })
  }, [moduleId, key])
  useEffect(() => {
    let live = true
    void canPreviewCourse(courseId, topicId).then(allowed => {
      if (!live) return
      if (allowed && topicId && !lessons.has(topicId)) lessons.set(topicId, {})
      setGate({ key, allowed })
    })
    return () => { live = false }
  }, [courseId, topicId, key, lessons])

  const waiting = <p role="status" className="p-6">Загрузка курса…</p>
  return (
    <div ref={top} className="stu min-w-0 scroll-mt-20" data-theme={theme}>
      <div className="sm:sticky sm:top-16 z-20 mb-5 flex flex-wrap items-center gap-2 rounded-xl border border-primary-200 bg-primary-50 px-3 py-2 text-sm text-primary-900">
        <Eye size={17} aria-hidden />
        <span className="min-w-48 flex-1"><strong>Режим предпросмотра.</strong> Вы просматриваете курс от лица ученика. Результаты не сохраняются.</span>
        {topicId && <button type="button" className="inline-flex min-h-10 items-center gap-1 px-2 font-semibold" onClick={() => {
          lessons.delete(topicId)
          setRevision(n => n + 1)
        }}><RotateCcw size={15} aria-hidden />Пройти урок заново</button>}
        <button type="button" className="min-h-10 rounded-lg bg-primary-700 px-3 font-semibold text-white hover:bg-primary-800" onClick={onExit}>Выйти из предпросмотра</button>
      </div>
      {gate?.key !== key ? waiting : !gate.allowed ? (
        <p role="alert">Не удалось подтвердить доступ к курсу. Выйдите из предпросмотра и обновите страницу.</p>
      ) : (
        <CoursePreviewContext.Provider value={{ courseId, moduleId, selectModule, openLesson, lesson: topicId ? lessons.get(topicId)! : null }}>
          <StudentViewScope>
            <Suspense fallback={waiting}>
              {topicId ? <Lesson key={key} topicId={topicId} /> : <Course />}
            </Suspense>
          </StudentViewScope>
        </CoursePreviewContext.Provider>
      )}
    </div>
  )
}
