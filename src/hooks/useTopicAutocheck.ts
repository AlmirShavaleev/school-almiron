import { useCoursePreview } from '@/lib/coursePreview'
import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from '@/lib/supabase'
import {
  asFreshStudent, AUTOCHECK_MAX_ATTEMPTS, autocheckGrade,
  autocheckErrorMessage,
  parseAutocheckResults,
  parseAutocheckState,
  type AutocheckResults,
  type AutocheckState,
} from '@/lib/autocheck'

// RPC §266 нет в сгенерированных типах: их перегенерирует оркестратор после
// применения PENDING_266 (руками типы не дописываем — CLAUDE.md).
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- см. выше
const db = supabase as any

export interface CheckResult {
  ok: boolean
  correct?: boolean
  error?: string
}

/**
 * §266. Задачи с автопроверкой урока: состояние (RPC `topic_autocheck_state`)
 * и проверка ответа (`topic_autocheck_check`). Эталон и решение приходят от
 * сервера только у закрытых задач; у персонала — всегда, поэтому в
 * предпросмотре (`preview`) состояние сбрасывается «как у нового ученика», а
 * обычная проверка не вызывается. В сеансе курса доступен вердикт без записи.
 *
 * Ошибка чтения (нет миграции, нет прав) не роняет страницу: `state = null`,
 * блока просто нет.
 */
export function useTopicAutocheck(topicId: string | null | undefined, opts: {
  preview?: boolean; enabled?: boolean; repeatItemId?: string | null
} = {}) {
  const session = useCoursePreview()
  const lesson = session?.lesson
  const source = useRef<AutocheckState | null>(null)
  const preview = !!opts.preview || !!session
  const enabled = opts.enabled ?? true
  const repeatItemId = preview ? null : opts.repeatItemId
  const [state, setState] = useState<AutocheckState | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    if (!topicId || !enabled) { setState(null); return }
    let cancelled = false
    setLoading(true)
    setError(null)
    db.rpc(repeatItemId ? 'student_work_plan_repeat_tasks' : 'topic_autocheck_state', {
      p_topic_id: topicId,
      ...(repeatItemId ? { p_item_id: repeatItemId } : {}),
    }).then(
      ({ data, error: e }: { data: unknown; error: { message: string } | null }) => {
        if (cancelled) return
        if (e) { setError(e.message); setState(null) }
        else {
          const parsed = parseAutocheckState(data)
          source.current = parsed
          if (parsed && lesson) {
            // Keep only current tasks in the session. Never expose a solution before closure.
            const fresh = asFreshStudent(parsed)
            const previous = lesson.autocheck
            const restored = previous && previous.tasks.length === fresh.tasks.length
              && previous.tasks.every((task, i) => task.id === fresh.tasks[i].id)
            lesson.autocheck = restored ? previous : fresh
            setState(lesson.autocheck)
          } else setState(parsed && preview ? asFreshStudent(parsed) : parsed)
        }
        setLoading(false)
      },
      (e: unknown) => {
        if (cancelled) return
        setError(e instanceof Error ? e.message : 'Не удалось загрузить задачи')
        setState(null)
        setLoading(false)
      },
    )
    return () => { cancelled = true }
  }, [topicId, enabled, preview, reloadKey, repeatItemId, lesson])

  const reload = useCallback(() => setReloadKey(k => k + 1), [])

  /** Отправить ответ. Новое состояние урока сервер возвращает тем же вызовом. */
  const check = useCallback(async (taskId: string, answer: string): Promise<CheckResult> => {
    if (session && lesson && topicId) {
      const original = source.current?.tasks.find(t => t.id === taskId)
      const current = lesson.autocheck
      const task = current?.tasks.find(t => t.id === taskId)
      if (!original || !current || !task || task.closed) return { ok: false, error: 'Задача недоступна' }
      const { data, error } = await db.rpc('course_preview_autocheck', {
        p_course_id: session.courseId, p_topic_id: topicId, p_task_id: taskId, p_answer: answer,
      })
      if (error || typeof data !== 'boolean') return { ok: false, error: autocheckErrorMessage(error?.message) }
      if (lesson.autocheck !== current) return { ok: false, error: 'Состояние изменилось, повторите проверку' }
      const used = task.attemptsUsed + 1
      const closed = data || used >= AUTOCHECK_MAX_ATTEMPTS
      const tasks = current.tasks.map(t => t.id !== taskId ? t : {
        ...(closed ? original : task), closed, solved: data, attemptsUsed: used,
        attemptsLeft: AUTOCHECK_MAX_ATTEMPTS - used,
        answers: [...task.answers, { attemptNo: used, answer: answer.trim(), correct: data }],
      })
      const solved = tasks.filter(t => t.solved).length
      const finished = tasks.every(t => t.closed)
      lesson.autocheck = {
        ...current, tasks, solved, closed: tasks.filter(t => t.closed).length, finished,
        grade: finished ? autocheckGrade(solved, tasks.length) : null,
      }
      setState(lesson.autocheck)
      return { ok: true, correct: data }
    }
    if (preview) return { ok: false, error: 'В предпросмотре ответы не проверяются' }
    const { data, error: e } = await db.rpc(repeatItemId ? 'student_work_plan_repeat_check' : 'topic_autocheck_check', {
      p_task_id: taskId, p_answer: answer,
      ...(repeatItemId ? { p_item_id: repeatItemId } : {}),
    })
    if (e) {
      // Закрытую задачу (вторая вкладка, двойной клик) показываем как есть.
      if (String(e.message ?? '').includes('AUTOCHECK_CLOSED')) reload()
      return { ok: false, error: autocheckErrorMessage(e.message) }
    }
    const next = parseAutocheckState((data as Record<string, unknown> | null)?.state)
    if (next) setState(next)
    return { ok: true, correct: (data as Record<string, unknown> | null)?.correct === true }
  }, [preview, reload, repeatItemId, lesson, session, topicId])

  return { state, loading, error, reload, check }
}

/** §266. Результаты класса по уроку — только персонал курса (иначе 42501). */
export function useTopicAutocheckResults(topicId: string | null | undefined, enabled = true) {
  const [results, setResults] = useState<AutocheckResults | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    if (!topicId || !enabled) { setResults(null); return }
    let cancelled = false
    setLoading(true)
    setError(null)
    db.rpc('topic_autocheck_results', { p_topic_id: topicId }).then(
      ({ data, error: e }: { data: unknown; error: { message: string } | null }) => {
        if (cancelled) return
        if (e) { setError(e.message); setResults(null) }
        else setResults(parseAutocheckResults(data))
        setLoading(false)
      },
      (e: unknown) => {
        if (cancelled) return
        setError(e instanceof Error ? e.message : 'Не удалось загрузить результаты')
        setLoading(false)
      },
    )
    return () => { cancelled = true }
  }, [topicId, enabled, reloadKey])

  const reload = useCallback(() => setReloadKey(k => k + 1), [])
  return { results, loading, error, reload }
}

/** §266. Порядок и удаление задач (персонал курса). Ошибку отдаёт текстом. */
export async function reorderAutocheckTasks(topicId: string, ids: string[]): Promise<string | null> {
  const { error } = await db.rpc('topic_autocheck_reorder', { p_topic_id: topicId, p_task_ids: ids })
  return error ? String(error.message ?? 'Не удалось сохранить порядок') : null
}

export async function deleteAutocheckTask(taskId: string): Promise<string | null> {
  const { error } = await db.rpc('topic_autocheck_delete', { p_task_id: taskId })
  return error ? String(error.message ?? 'Не удалось удалить задачу') : null
}
