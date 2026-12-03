import { useRef, useState } from 'react'
import { collapseLeadingMinus } from '@/lib/answerSign'
import { MinusToggle } from '@/components/ui/MinusToggle'
import { VerdictMark } from '@/components/ui/VerdictMark'
import type { CheckResult, TaskPracticeState } from '@/lib/catalogRewards'
import type { CheckOutcome } from '@/hooks/useCatalogPractice'

/**
 * Поле короткого ответа. Вердикт приходит из `catalog_check_answer`.
 */
export function TaskAnswerCheck({ taskId, state, onCheck }: {
  taskId: string
  state: TaskPracticeState | undefined
  onCheck: (answer: string) => Promise<CheckOutcome>
}) {
  const [answer, setAnswer] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [verdict, setVerdict] = useState<CheckResult['verdict'] | null>(null)
  const [error, setError] = useState<string | null>(null)

  const solved = state?.solved === true

  async function submit() {
    // §273: «--2,3» и подобное — один минус, иначе база не узнаёт число.
    const a = collapseLeadingMinus(answer.trim())
    if (!a) { setError('Введите ответ'); return }
    setBusy(true)
    setError(null)
    try {
      const out = await onCheck(a)
      if (out.error || !out.result) { setError(out.error ?? 'Не удалось проверить ответ'); return }
      setVerdict(out.result.verdict)
    } finally {
      setBusy(false)
    }
  }

  const inputId = `answer-${taskId}`

  return (
    <div className="grid gap-2 px-4 pb-3" data-testid="task-answer-check">
      {!solved && (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={e => { e.preventDefault(); void submit() }}
        >
          <label htmlFor={inputId} className="sr-only">Ваш ответ</label>
          <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
          <input
            ref={inputRef}
            id={inputId}
            data-testid="task-answer-input"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            maxLength={200}
            value={answer}
            placeholder="Ваш ответ"
            onChange={e => { setAnswer(e.target.value); setError(null) }}
            className="h-10 w-full min-w-0 flex-1 rounded-xl border border-graphite-300 bg-white px-3 text-[15px] font-semibold text-graphite-950 placeholder:font-normal placeholder:text-graphite-400 focus:outline-none focus:ring-2 focus:ring-primary-400 sm:w-48 sm:flex-none"
          />
          <MinusToggle value={answer} getInput={() => inputRef.current} onChange={v => { setAnswer(v); setError(null) }} testid="task-answer-minus" />
          </div>
          <button
            type="submit"
            disabled={busy}
            data-testid="task-answer-submit"
            className="h-10 rounded-xl bg-primary-600 px-4 text-sm font-extrabold text-white shadow-action hover:bg-primary-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-1 disabled:opacity-60"
          >
            {busy ? 'Проверяем…' : verdict === 'wrong' ? 'Проверить ещё раз' : 'Проверить'}
          </button>
        </form>
      )}

      {error && <p role="alert" className="text-sm font-semibold text-verdict-bad-ink">{error}</p>}

      {verdict === 'wrong' && (
        <div role="status" data-testid="task-answer-result" data-verdict="wrong" className="flex flex-wrap items-center gap-2 rounded-xl bg-verdict-bad-tint px-3 py-2 text-sm font-bold text-verdict-bad-ink">
          <VerdictMark state="bad" size={18} label={null} />
          Пока неверно. Попробуйте ещё раз или откройте решение.
        </div>
      )}
      {(verdict === 'correct' || (!verdict && solved)) && (
        <div role="status" data-testid="task-answer-result" data-verdict="correct" className="flex flex-wrap items-center gap-2 rounded-xl bg-verdict-ok-tint px-3 py-2 text-sm font-bold text-verdict-ok-ink">
          <VerdictMark state="ok" size={18} label={null} />
          {verdict === 'correct' ? 'Верно!' : 'Решено'}
        </div>
      )}
    </div>
  )
}
