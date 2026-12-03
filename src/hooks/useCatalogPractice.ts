import { useCallback, useEffect, useState } from 'react'
import { supabase } from '@/lib/supabase'
import {
  checkErrorText, normalizeCheckResult, normalizePracticeState,
  type CheckResult, type PracticeState,
} from '@/lib/catalogRewards'
import { revealCatalogTaskTexts, type CatalogTaskTexts } from '@/lib/catalogTaskTexts'

/**
 * Каталог запрашивает состояние видимых задач, проверяет ответы и открывает
 * решения через сервер.
 *
 * Тип вызова — свой: сгенерированные типы базы отстают от прода (CLAUDE.md).
 */
type Res<T> = { data: T | null; error: { message?: string } | null }
interface RpcLike { rpc?: <T = unknown>(fn: string, args?: Record<string, unknown>) => PromiseLike<Res<T>> }

const db = () => supabase as unknown as RpcLike

async function call<T>(fn: string, args?: Record<string, unknown>): Promise<T | null> {
  const c = db()
  if (typeof c.rpc !== 'function') throw new Error('rpc недоступен')
  const { data, error } = await c.rpc<T>(fn, args)
  if (error) throw new Error(error.message ?? 'Ошибка базы')
  return data
}

export interface CheckOutcome {
  result: CheckResult | null
  error:  string | null
}

export function useCatalogPractice(taskIds: readonly string[], enabled: boolean) {
  const [state, setState] = useState<PracticeState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const idsKey = taskIds.join(',')

  useEffect(() => {
    let cancelled = false
    async function load() {
      await Promise.resolve()
      if (cancelled) return
      if (!enabled || !idsKey) { setState(null); setError(null); return }
      try {
        // Без номера раздела сервер пропускает расчёт зоны и вех.
        const raw = await call<unknown>('catalog_practice_state', { p_section_id: null, p_task_ids: idsKey.split(',') })
        if (cancelled) return
        setState(normalizePracticeState(raw))
        setError(null)
      } catch (e) {
        if (cancelled) return
        // Функции ещё нет (миграция не применена) — каталог работает как раньше.
        setState(null)
        setError(e instanceof Error ? e.message : 'Не удалось загрузить состояние')
      }
    }
    void load()
    return () => { cancelled = true }
  }, [idsKey, enabled])

  const check = useCallback(async (taskId: string, answer: string): Promise<CheckOutcome> => {
    let result: CheckResult | null
    try {
      result = normalizeCheckResult(await call<unknown>('catalog_check_answer', { p_task_id: taskId, p_answer: answer }))
    } catch (e) {
      return { result: null, error: checkErrorText(e instanceof Error ? e.message : null) }
    }
    if (!result) return { result: null, error: checkErrorText(null) }
    const r = result
    setState(s => {
      if (!s) return s
      const prev = s.tasks[taskId]
      if (!prev) return s
      return {
        ...s,
        tasks: {
          ...s.tasks,
          [taskId]: {
            ...prev,
            attempts: prev.attempts + (r.alreadySolved ? 0 : 1),
            lastVerdict: r.verdict,
            solved: prev.solved || r.verdict === 'correct',
            counted: prev.counted || r.counted,
          },
        },
      }
    })
    return { result: r, error: null }
  }, [])

  // §262: раскрытие и тексты одним вызовом (`catalog_reveal_answers`) — ответ,
  // решение, план и критерии приходят только отсюда, в строке задачи их нет.
  const reveal = useCallback(async (taskId: string): Promise<CatalogTaskTexts | null> => {
    const texts = (await revealCatalogTaskTexts([taskId])).get(taskId) ?? null
    setState(s => (s && s.tasks[taskId] ? { ...s, tasks: { ...s.tasks, [taskId]: { ...s.tasks[taskId], revealed: true } } } : s))
    return texts
  }, [])

  return { state, error, check, reveal }
}
