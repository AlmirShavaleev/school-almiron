import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from '@/lib/supabase'
import type { AiConfidence, AiGrading, AiJobStatus } from '@/lib/aiHomeworkCheck'

/**
 * Состояние ИИ-проверки для СПИСКА работ.
 *
 * Раньше узнать, разобрал ли ИИ работу, можно было только открыв её. Из-за
 * этого проверка ничего не экономила: преподаватель всё равно обходил очередь
 * подряд. Здесь состояние приезжает на список — одним запросом на все
 * видимые попытки, а не по запросу на строку.
 */
export interface QueueAiJob {
  attemptId: string
  status: AiJobStatus
  findings: number
  suggestedScore: number | null
  confidence: AiConfidence | null
  /** Черновик уже перенесён в разметку — значит, работу открывали. */
  applied: boolean
  /** §260. Баллы по критериям учителя; null — их нет (обычное ДЗ, старая проверка). */
  pointsTotal?: number | null
  pointsMax?: number | null
  grading?: AiGrading | null
}

const JOB_COLUMNS = 'id, attempt_id, status, suggested_score, confidence, accepted_at, created_at'
/** §260. Столбцы PENDING_260 — отдельно: пока миграция не применена, список живёт без них. */
const POINTS_COLUMNS = 'points_total, points_max, grading'

/** Сколько работ отправляем в модель одновременно. */
const CONCURRENCY = 3

export function useQueueAiJobs(attemptIds: string[]) {
  const [jobs, setJobs] = useState<Record<string, QueueAiJob>>({})
  const [running, setRunning] = useState<Set<string>>(new Set())
  const activeRuns = useRef(new Set<string>())
  const idsKey = attemptIds.slice().sort().join(',')

  const load = useCallback(async (ids: string[]) => {
    if (ids.length === 0) {
      setJobs({})
      return
    }
    // Свежая задача на попытку: сортируем по создан­ию и берём первую.
    const fetchJobs = (columns: string) => supabase
      .from('topic_homework_ai_jobs')
      .select(columns)
      .in('attempt_id', ids)
      .order('created_at', { ascending: false })
    // §260. Сначала со столбцами баллов; неизвестный столбец (миграция ещё не
    // применена) — тот же запрос, что до §260: значки ИИ в списке важнее баллов.
    let { data, error } = await fetchJobs(`${JOB_COLUMNS}, ${POINTS_COLUMNS}`)
    if (error?.code === '42703') ({ data, error } = await fetchJobs(JOB_COLUMNS))
    if (error) throw new Error(error.message)

    const rows = (data ?? []) as unknown as {
      id: string; attempt_id: string; status: AiJobStatus
      suggested_score: number | null; confidence: AiConfidence | null
      accepted_at: string | null
      points_total?: number | null; points_max?: number | null; grading?: AiGrading | null
    }[]

    const firstByAttempt = new Map<string, typeof rows[number]>()
    for (const r of rows) if (!firstByAttempt.has(r.attempt_id)) firstByAttempt.set(r.attempt_id, r)

    const jobIds = Array.from(firstByAttempt.values()).filter(r => r.status === 'done').map(r => r.id)
    const counts = new Map<string, number>()
    if (jobIds.length > 0) {
      const { data: f } = await supabase
        .from('topic_homework_ai_findings')
        .select('job_id')
        .in('job_id', jobIds)
      for (const row of (f ?? []) as { job_id: string }[]) {
        counts.set(row.job_id, (counts.get(row.job_id) ?? 0) + 1)
      }
    }

    const next: Record<string, QueueAiJob> = {}
    for (const [attemptId, r] of firstByAttempt) {
      next[attemptId] = {
        attemptId,
        status: r.status,
        findings: counts.get(r.id) ?? 0,
        suggestedScore: r.suggested_score,
        confidence: r.confidence,
        applied: !!r.accepted_at,
        pointsTotal: r.points_total ?? null,
        pointsMax: r.points_max ?? null,
        grading: r.grading ?? null,
      }
    }
    // Сливаем, а не заменяем. `load` часто зовут для ПОДМНОЖЕСТВА строк — при
    // запуске проверки по одной работе сюда приходит один идентификатор. Полная
    // замена стирала статусы у всех остальных строк: преподаватель запускал три
    // проверки подряд и видел значок только у последней. Записи запрошенных
    // работ всё равно пересобираем заново, иначе исчезнувшая задача осталась бы
    // висеть навсегда.
    setJobs(prev => {
      const merged = { ...prev }
      for (const id of ids) delete merged[id]
      return { ...merged, ...next }
    })
  }, [])

  useEffect(() => {
    const ids = idsKey ? idsKey.split(',') : []
    let cancelled = false
    void Promise.resolve().then(() => {
      if (!cancelled) return load(ids)
    }).catch(error => console.error('Не удалось загрузить очередь ИИ-проверки', error))
    return () => { cancelled = true }
  }, [idsKey, load])

  // Пока хоть одна задача в работе — переспрашиваем. Опрос, а не подписка:
  // прогон живёт меньше минуты, и держать канал реального времени ради
  // нескольких строк дороже, чем раз в пять секунд сходить за статусом.
  //
  // Здесь же зовём сторожа. Задача, чей воркер убили по лимиту ресурсов,
  // остаётся в processing навсегда — писать `failed` уже некому, и значок
  // крутится вечно. Порог у сторожа пять минут, живому прогону он не мешает.
  // Место выбрано не случайно: этот эффект просыпается ровно тогда, когда
  // что-то висит, поэтому лишнего вызова на спокойном списке не будет.
  const pollRef = useRef<number | null>(null)
  useEffect(() => {
    const busy = Object.values(jobs).some(j => j.status === 'pending' || j.status === 'processing')
    if (!busy) {
      if (pollRef.current) { window.clearTimeout(pollRef.current); pollRef.current = null }
      return
    }
    pollRef.current = window.setTimeout(() => {
      const ids = idsKey ? idsKey.split(',') : []
      void supabase
        .rpc('topic_homework_ai_expire_stale_jobs', { p_attempt_ids: ids })
        .then(() => undefined, () => undefined)
        .then(() => load(ids))
    }, 5000)
    return () => { if (pollRef.current) window.clearTimeout(pollRef.current) }
  }, [jobs, idsKey, load])

  /**
   * Строка в базе создаётся при фактическом запуске. Работы, до которых
   * браузер не дошёл, не оставляют зависшие задачи в pending.
   */
  const runChecks = useCallback(async (ids: string[]) => {
    const queue = [...new Set(ids)].filter(id => !activeRuns.current.has(id) && jobs[id]?.status !== 'done')
    if (!queue.length) return
    for (const id of queue) activeRuns.current.add(id)
    setRunning(new Set(activeRuns.current))
    async function worker() {
      for (;;) {
        const id = queue.shift()
        if (!id) return
        try {
          const { data, error } = await supabase.functions.invoke('check-homework-ai', { body: { attempt_id: id } })
          if (error || data?.error) console.warn('ИИ-проверка не завершилась', error?.message ?? data.error)
        } catch (error) {
          console.error('Не удалось запустить ИИ-проверку', error)
        } finally {
          // Ошибка чтения одной строки не останавливает оставшуюся очередь.
          await load([id]).catch(error => console.error('Не удалось обновить статус ИИ-проверки', error))
          activeRuns.current.delete(id)
          setRunning(new Set(activeRuns.current))
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker))
  }, [jobs, load])

  return { jobs, running, runChecks, reload: () => load(idsKey ? idsKey.split(',') : []) }
}
