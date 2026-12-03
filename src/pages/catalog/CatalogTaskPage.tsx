/**
 * CatalogTaskPage — прямой доступ к задаче по UUID.
 *
 * URL: /catalog/task/:taskId
 *
 * Открывает любую задачу каталога без привязки к теме.
 * Для ролей teacher/admin/owner/curator показывает служебную метку
 * «Тема не назначена», если у задачи нет topic-связи.
 */

import { useParams, Link, useSearchParams } from 'react-router-dom'
import { useTaskLocked } from '@/lib/catalogLock'
import { CatalogLockedNotice } from '@/components/catalog/CatalogLockedNotice'
import { ChevronLeft, BookOpen, AlertCircle } from 'lucide-react'

import {
  useCatalogCompletionSync,
  useCatalogTask,
  SUBJECT_SLUGS,
} from '@/hooks/useCatalog'
import { useAuthStore } from '@/store/authStore'
import { AttachTaskButton } from '@/components/catalog/AttachTaskButton'
import { TaskDisplayCard } from '@/components/catalog/TaskDisplayCard'
import { useCatalogPractice } from '@/hooks/useCatalogPractice'
import { useMemo } from 'react'
import { useAttachTargetStore } from '@/store/attachStore'

const STAFF_ROLES = new Set(['teacher', 'curator', 'admin', 'owner'])

export function CatalogTaskPage() {
  const { taskId } = useParams<{ taskId: string }>()
  const [searchParams] = useSearchParams()
  const { profile } = useAuthStore()
  const attachingToLesson = useAttachTargetStore(s => s.target !== null)
  const { task, loading, error } = useCatalogTask(taskId)
  const syncCompletion = useCatalogCompletionSync()
  // §256. Ученик проверяет ответ и здесь (сюда ведёт поиск по разделу).
  const ids = useMemo(() => (taskId ? [taskId] : []), [taskId])
  const practice = useCatalogPractice(ids, profile?.role === 'student' && !!task)
  const taskLocked = useTaskLocked(!loading && !task ? taskId : undefined)

  const subjectSlug = searchParams.get('subject') ?? (task?.section ? (SUBJECT_SLUGS[task.section.subject] ?? 'math') : 'math')
  const examSlug    = searchParams.get('exam')    ?? 'ege'

  // §292: задача закрытого по подписке предмета — плашка, а не «Задача не найдена»
  if (taskLocked) return <div className="mx-auto max-w-3xl"><CatalogLockedNotice /></div>
  if (loading || (!task && taskId && taskLocked === null)) return <TaskSkeleton />
  if (error || !task) return <ErrorState message={error ?? 'Задача не найдена'} />

  const isStaff = profile && STAFF_ROLES.has(profile.role)
  const showNoTopicBadge = isStaff && !task.hasTopicAssigned

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      {/* Breadcrumb */}
      <nav className="flex items-center gap-2 text-sm text-gray-500 flex-wrap">
        <Link to={`/catalog?subject=${subjectSlug}&exam=${examSlug}`} className="hover:text-primary-600">
          Каталог
        </Link>
        <ChevronLeft className="w-3 h-3 rotate-180" />
        {task.section && (
          <>
            <Link
              to={`/catalog/${task.section_id}?subject=${subjectSlug}&exam=${examSlug}`}
              className="hover:text-primary-600"
            >
              {task.section.title}
            </Link>
            <ChevronLeft className="w-3 h-3 rotate-180" />
          </>
        )}
        <span className="text-gray-700">Задача #{task.external_id}</span>
      </nav>

      {/* Admin-only: no-topic badge */}
      {showNoTopicBadge && (
        <div
          className="flex items-center gap-2 px-3 py-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-700 text-xs"
          data-testid="no-topic-badge"
        >
          <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
          Тема не назначена
        </div>
      )}

      {/* Task card */}
      <TaskDisplayCard
        task={task}
        completed={practice.state?.tasks[task.id]?.solved}
        examNumber={task.section?.exam_number ?? null}
        extraActions={isStaff && attachingToLesson ? <AttachTaskButton taskId={task.id} /> : undefined}
        practice={practice.state ? {
          state: practice.state.tasks[task.id],
          onCheck: async answer => {
            const out = await practice.check(task.id, answer)
            if (out.result?.verdict === 'correct') syncCompletion(task.id)
            return out
          },
          onReveal: () => practice.reveal(task.id),
        } : undefined}
      />
    </div>
  )
}

// ── Skeletons / error states ──────────────────────────────────────────────────

function TaskSkeleton() {
  return (
    <div className="max-w-3xl mx-auto space-y-4 animate-pulse">
      <div className="h-5 bg-gray-200 rounded w-48" />
      <div className="bg-gray-100 rounded-xl h-48" />
    </div>
  )
}

function ErrorState({ message }: { message: string }) {
  return (
    <div className="max-w-3xl mx-auto py-10 text-center">
      <BookOpen className="w-12 h-12 text-gray-300 mx-auto mb-3" />
      <p className="text-red-600 font-medium">Ошибка загрузки</p>
      <p className="text-gray-500 text-sm mt-1">{message}</p>
    </div>
  )
}
