import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { ArrowLeft, RefreshCw, Search } from 'lucide-react'
import { supabase } from '@/lib/supabase'

type Money = number | null
type Totals = {
  today_usd: Money; week_usd: Money; month_usd: Money; total_usd: Money; average_check_usd: Money
  today_estimated_usd: Money; week_estimated_usd: Money; month_estimated_usd: Money; total_estimated_usd: Money
  successful_usd: Money; unsuccessful_usd: Money; failed_checks_usd: Money
  today_unknown: number; week_unknown: number; month_unknown: number; unknown_cost: number; unknown_tokens: number
  input_tokens: number | null; output_tokens: number | null
  requests: number; checks: number; estimated_requests: number; pending_requests: number
}
type Daily = { day: string; cost_usd: Money; requests: number; average_check_usd: Money }
type Model = { provider: string; upstream_providers: string | null; model: string; cost_usd: Money; requests: number; unknown_cost: number; estimated_requests: number }
type Review = {
  homework_title: string | null
  operation_id: string; attempt_id: string | null; started_at: string; cost_usd: Money; status: string | null
  requests: number; unknown_cost: number; input_tokens: number | null; output_tokens: number | null; estimated: boolean
}
type RequestRow = {
  homework_title: string | null
  id: string; operation_id: string; attempt_id: string | null; operation: string; purpose: string; call_number: number
  provider: string; upstream_provider: string | null; provider_request_id: string | null; model: string; requested_model: string
  started_at: string; status: string; http_status: number | null; benchmark_run_id: string | null; job_status: string | null
  cost_usd: Money; cost_source: 'openrouter' | 'estimate' | null
  input_tokens: number | null; output_tokens: number | null; is_retry: boolean; high_tokens: boolean
}
type Report = { totals: Totals; days: Daily[]; models: Model[]; checks: Review[]; recent: RequestRow[]; high_token_threshold: number }

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 8 })
const number = new Intl.NumberFormat('ru-RU')
const moscow = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short' })
const dayLabel = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'short' })
const dateOnly = (day: string) => dayLabel.format(new Date(`${day}T00:00:00Z`))
const money = (value: Money) => value === null ? '—' : value > 0 && value < 0.00000001 ? '< $0.00000001' : usd.format(value)
const count = (value: number | null) => value === null ? '—' : number.format(value)
const sumTokens = (input: number | null, output: number | null) => input === null && output === null ? null : (input ?? 0) + (output ?? 0)
const isUuid = (value: string) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
const panel = 'rounded-2xl border border-graphite-200 bg-white p-4 sm:p-5'
const control = 'min-h-10 rounded-xl border border-graphite-200 bg-white px-3 text-sm text-graphite-800 focus-visible:outline-2 focus-visible:outline-primary-600'
const requestStatuses: Record<string, string> = {
  success: 'Успешно', http_error: 'Ошибка HTTP', provider_error: 'Ошибка модели',
  transport_error: 'Ошибка соединения', pending: 'Ответ не записан', duplicate: 'Дубль',
}
const requestPurposes: Record<string, string> = {
  grade: 'Проверка', solution_pdf: 'PDF решения', worksheet_pdf: 'PDF условия', criteria_pdf: 'PDF критериев', comment: 'Комментарий',
}
const filters = [
  ['all', 'Все запросы'], ['retry', 'Повторы и дубли'], ['high_tokens', 'Высокий расход токенов'], ['paid_errors', 'Ошибки с оплатой'],
] as const

function DailyChart({ title, days, field, dollars = true }: {
  title: string; days: Daily[]; field: 'cost_usd' | 'average_check_usd' | 'requests'; dollars?: boolean
}) {
  const [selected, setSelected] = useState<string>()
  const active = days.find(d => d.day === selected) ?? days.at(-1)
  const max = Math.max(0, ...days.map(d => d[field] ?? 0))
  const label = dollars ? money : count
  return (
    <figure className={`${panel} min-w-0`}>
      <figcaption className="font-semibold text-graphite-900">{title}</figcaption>
      <div aria-live="polite" className="mt-2 min-h-6 text-sm tabular-nums text-graphite-600">
        {active && <>{dateOnly(active.day)} · <strong className="text-graphite-900">{label(active[field])}</strong></>}
      </div>
      <div className="mt-3 flex h-24 items-end gap-px border-b border-graphite-200" aria-label={title}>
        {days.map((d, i) => {
          const value = d[field]
          return (
            <button key={d.day} type="button" onMouseEnter={() => setSelected(d.day)} onFocus={() => setSelected(d.day)}
              onClick={() => setSelected(d.day)} aria-pressed={active?.day === d.day} aria-label={`${dateOnly(d.day)}, ${label(value)}`}
              tabIndex={active?.day === d.day ? 0 : -1}
              onKeyDown={e => {
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
                e.preventDefault()
                const next = Math.max(0, Math.min(days.length - 1, i + (e.key === 'ArrowRight' ? 1 : -1)))
                e.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus()
              }}
              className="group flex h-full min-w-0 flex-1 items-end rounded-t-sm focus-visible:outline-2 focus-visible:outline-primary-600">
              <span aria-hidden="true" className={`w-full rounded-t-sm ${active?.day === d.day ? 'bg-primary-700' : 'bg-primary-300 group-hover:bg-primary-500'}`}
                style={{ height: value === null ? 0 : value > 0 && max > 0 ? `${Math.max(3, value / max * 100)}%` : 2 }} />
            </button>
          )
        })}
      </div>
      <div aria-hidden="true" className="mt-1 flex justify-between text-xs text-graphite-600">
        <span>{days[0] && dateOnly(days[0].day)}</span><span>{days.at(-1) && dateOnly(days.at(-1)!.day)}</span>
      </div>
    </figure>
  )
}

export function HomeworkAiCostsPage() {
  const [params, setParams] = useSearchParams()
  const [lookup, setLookup] = useState(params.get('attempt') ?? '')
  const [lookupError, setLookupError] = useState(false)
  const [revision, setRevision] = useState(0)
  const rawDays = params.get('days')
  const days = rawDays === '7' || rawDays === '90' ? Number(rawDays) : 30
  const filter = filters.find(([key]) => key === params.get('filter'))?.[0] ?? 'all'
  const attempt = params.get('attempt') ?? ''
  const operation = params.get('check') ?? ''
  const key = [days, filter, attempt, operation, revision].join('/')
  const [result, setResult] = useState<{ key: string; report?: Report; error?: string }>()

  useEffect(() => {
    const controller = new AbortController()
    if ((attempt && !isUuid(attempt)) || (operation && !isUuid(operation))) return
    void supabase.rpc('homework_ai_cost_report' as never, {
      p_days: days, p_filter: filter, p_attempt_id: attempt || null, p_operation_id: operation || null,
    } as never).abortSignal(controller.signal).then(({ data, error }) => {
      if (controller.signal.aborted) return
      setResult(error || !data
        ? { key, error: error?.message ?? 'Пустой ответ сервера' }
        : { key, report: data as Report })
    })
    return () => controller.abort()
  }, [attempt, days, filter, key, operation])

  function update(values: Record<string, string>) {
    setParams(p => {
      const next = new URLSearchParams(p)
      for (const [name, value] of Object.entries(values)) {
        if (value) next.set(name, value)
        else next.delete(name)
      }
      return next
    })
  }

  const report = result?.key === key ? result.report : undefined
  const error = (attempt && !isUuid(attempt)) || (operation && !isUuid(operation))
    ? 'Проверьте ID работы или проверки в ссылке.' : result?.key === key ? result.error : undefined
  const scoped = Boolean(attempt || operation)
  const t = report?.totals

  return (
    <div className="mx-auto grid max-w-7xl gap-5 pb-10 text-graphite-900">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div><h1 className="text-2xl font-bold sm:text-3xl">Расходы на ИИ</h1><p className="mt-1 text-sm text-graphite-600">Проверка ДЗ · USD · московское время</p></div>
        <button type="button" className={`${control} inline-flex items-center gap-2`} onClick={() => setRevision(n => n + 1)}><RefreshCw size={16} /> Обновить</button>
      </header>

      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-sm">Период графиков
          <select className={control} value={days} onChange={e => update({ days: e.target.value })}>
            <option value={7}>7 дней</option><option value={30}>30 дней</option><option value={90}>90 дней</option>
          </select>
        </label>
        <form className="flex flex-wrap items-end gap-2" onSubmit={e => {
          e.preventDefault()
          const value = lookup.trim()
          setLookupError(!!value && !isUuid(value))
          if (!value || isUuid(value)) update({ attempt: value, check: '', filter: '' })
        }}>
          <label className="grid min-w-0 gap-1 text-sm">Найти работу по ID
            <input value={lookup} onChange={e => { setLookup(e.target.value); setLookupError(false) }}
              maxLength={36} aria-invalid={lookupError} className={`${control} w-56 max-w-full font-mono`} />
          </label>
          <button className={`${control} inline-flex items-center gap-2`} type="submit"><Search size={15} /> Найти</button>
        </form>
        {scoped && <button type="button" className={`${control} inline-flex items-center gap-2`} onClick={() => {
          setLookup(''); setLookupError(false); update({ attempt: '', check: '', filter: '' })
        }}><ArrowLeft size={15} /> Все работы</button>}
      </div>
      {lookupError && <p role="alert" className="text-sm text-red-700">Введите полный идентификатор работы.</p>}
      {scoped && <p className="break-all text-sm text-graphite-600">{operation ? 'Проверка' : 'Работа'} <span className="font-mono">{operation || attempt}</span></p>}
      {error ? <p role="alert" className={`${panel} text-red-700`}>Не удалось загрузить расходы. {error}</p>
        : !report || !t ? <p role="status" className={panel}>Загружаем расходы…</p>
        : <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-4">
            <CostMetric label="Сегодня" value={t.today_usd} estimated={t.today_estimated_usd} missing={t.today_unknown} />
            <CostMetric label="За 7 дней" value={t.week_usd} estimated={t.week_estimated_usd} missing={t.week_unknown} />
            <CostMetric label="В этом месяце" value={t.month_usd} estimated={t.month_estimated_usd} missing={t.month_unknown} />
            <CostMetric label={operation ? 'Расходы по запросам' : 'Всего расходов'} value={t.total_usd} estimated={t.total_estimated_usd} missing={t.unknown_cost} />
            <Metric label="Всего проверок" value={count(t.checks)} note={`${count(t.requests)} учтённых запросов`} />
            <Metric label="Всего токенов" value={count(sumTokens(t.input_tokens, t.output_tokens))}
              note={`Вход ${count(t.input_tokens)} · выход ${count(t.output_tokens)}`} />
            <Metric label="Средняя стоимость проверки" value={money(t.average_check_usd)} note="По завершённым проверкам с полной стоимостью" />
          </div>
          <p className="text-sm text-graphite-600" role="status">
            {t.requests ? `${count(t.estimated_requests)} запросов с расчётной оплатой · ${count(t.unknown_cost)} без стоимости · ${count(t.unknown_tokens)} без полного числа токенов` : 'Данных по запросам пока нет.'}
            {t.pending_requests > 0 && ` · ${count(t.pending_requests)} без записанного ответа`}
          </p>
          <div className="grid gap-3 sm:grid-cols-3">
            <Metric label="Оплата успешных запросов" value={money(t.successful_usd)} note="За выбранный период" />
            <Metric label="Оплата запросов с ошибкой" value={money(t.unsuccessful_usd)} note="За выбранный период" />
            <Metric label="Расходы по сорванным проверкам" value={money(t.failed_checks_usd)} note="Все запросы проверок, завершившихся ошибкой" />
          </div>
          <div className="grid gap-3 lg:grid-cols-2">
            <DailyChart title="Расходы по дням" days={report.days} field="cost_usd" />
            <DailyChart title="Запросы по дням" days={report.days} field="requests" dollars={false} />
            <DailyChart title="Средняя стоимость проверки по дням" days={report.days} field="average_check_usd" />
            <ModelsChart models={report.models} />
          </div>
          <section className={panel}>
            <h2 className="font-semibold">Самые дорогие проверки</h2>
            {report.checks.length === 0 ? <p className="mt-3 text-sm text-graphite-600">Проверок с известной стоимостью пока нет.</p>
              : <ul className="mt-2 divide-y divide-graphite-200">{report.checks.map(item => (
                <li key={item.operation_id}>
                  <button type="button" onClick={() => update({ check: item.operation_id, filter: '' })}
                    className="flex w-full items-center justify-between gap-3 rounded-lg py-3 text-left focus-visible:outline-2 focus-visible:outline-primary-600">
                    <span className="min-w-0"><strong className="block truncate text-sm">{item.homework_title ?? 'Работа'}</strong>
                      <span className="block text-xs text-graphite-600">{moscow.format(new Date(item.started_at))} {item.status === 'failed' && '· Ошибка'}</span></span>
                    <span className="shrink-0 text-right text-sm tabular-nums"><strong>{item.estimated ? '≈ ' : ''}{money(item.cost_usd)}</strong>
                      <span className="block text-xs text-graphite-600">{count(item.requests)} запр. {item.unknown_cost > 0 && '· частичная сумма'}</span></span>
                  </button>
                </li>
              ))}</ul>}
          </section>
          <section className={panel}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold">Последние запросы</h2>
              <label className="inline-flex items-center gap-2 text-sm">Показывать
                <select className={control} value={filter} onChange={e => update({ filter: e.target.value })}>
                  {filters.map(([key, label]) => <option value={key} key={key}>{label}</option>)}
                </select>
              </label>
            </div>
            {filter === 'high_tokens' && <p className="mt-1 text-sm text-graphite-600">От {count(report.high_token_threshold)} токенов на запрос.</p>}
            <RequestsTable rows={report.recent} focus={(id) => update({ check: id, filter: '' })} />
          </section>
        </>}
    </div>
  )
}

function unknown(n: number) { return n > 0 ? `Запросов без стоимости · ${count(n)}` : undefined }

function CostMetric({ label, value, estimated, missing }: { label: string; value: Money; estimated: Money; missing: number }) {
  const note = [estimated !== null ? `По тарифу ${money(estimated)}` : null, unknown(missing)].filter(Boolean).join(' · ')
  return <Metric label={label} value={`${estimated !== null ? '≈ ' : ''}${money(value)}`} note={note} />
}

function Metric({ label, value, note }: { label: string; value: string; note?: string }) {
  return <div className={panel}><div className="text-sm text-graphite-600">{label}</div>
    <div className="mt-1 break-words text-lg font-semibold tabular-nums sm:text-2xl">{value}</div>
    {note && <div className="mt-1 text-xs text-graphite-600">{note}</div>}
  </div>
}

function ModelsChart({ models }: { models: Model[] }) {
  const max = Math.max(0, ...models.map(m => m.cost_usd ?? 0))
  return <figure className={panel}><figcaption className="font-semibold">Расходы по моделям</figcaption>
    {models.length === 0 ? <p className="mt-3 text-sm text-graphite-600">В этом периоде запросов нет.</p>
      : <ul className="mt-3 grid max-h-56 gap-3 overflow-y-auto">{models.map(m => (
        <li key={`${m.provider}/${m.model}`}>
          <div className="flex justify-between gap-2 text-sm"><span className="min-w-0 break-all">{m.model} <small className="text-graphite-600">{m.upstream_providers ?? m.provider}</small></span>
            <span className="shrink-0 tabular-nums">{m.estimated_requests > 0 ? '≈ ' : ''}{money(m.cost_usd)}</span></div>
          <div className="mt-1 h-2 rounded-full bg-graphite-100" aria-hidden="true"><div className="h-2 rounded-full bg-primary-500"
            style={{ width: max > 0 ? `${(m.cost_usd ?? 0) / max * 100}%` : 0 }} /></div>
          {m.unknown_cost > 0 && <p className="mt-1 text-xs text-graphite-600">{unknown(m.unknown_cost)}</p>}
        </li>
      ))}</ul>}
  </figure>
}

function RequestsTable({ rows, focus }: { rows: RequestRow[]; focus: (id: string) => void }) {
  if (!rows.length) return <p className="mt-3 text-sm text-graphite-600">По выбранному фильтру запросов нет.</p>
  return <div className="mt-3 overflow-x-auto"><table className="w-full min-w-[760px] text-left text-sm">
    <thead className="border-b border-graphite-200 text-xs text-graphite-600"><tr>
      {['Дата', 'Модель', 'Входные токены', 'Выходные токены', 'Стоимость', 'Статус'].map(label => <th scope="col" key={label} className="px-2 py-3">{label}</th>)}
    </tr></thead>
    <tbody className="divide-y divide-graphite-100">{rows.map(row => <tr key={row.id}>
      <td className="whitespace-nowrap px-2 py-3"><time dateTime={row.started_at}>{moscow.format(new Date(row.started_at))}</time></td>
      <td className="px-2 py-3"><button type="button" onClick={() => focus(row.operation_id)} className="break-all text-left font-medium text-primary-700 hover:underline">{row.model}</button>
        {row.homework_title && <span className="block text-xs text-graphite-700">{row.homework_title}</span>}
        <span className="block text-xs text-graphite-600">{row.provider}{row.upstream_provider ? ` · ${row.upstream_provider}` : ''} · {requestPurposes[row.purpose] ?? row.purpose}
          {row.operation === 'benchmark' && ' · Сравнение моделей'}</span>
        {row.provider_request_id && <span className="block break-all font-mono text-xs text-graphite-600">{row.provider_request_id}</span>}
      </td>
      <td className="px-2 py-3 tabular-nums">{count(row.input_tokens)}</td>
      <td className="px-2 py-3 tabular-nums">{count(row.output_tokens)}</td>
      <td className="whitespace-nowrap px-2 py-3 tabular-nums">{money(row.cost_usd)}
        <span className="block text-xs text-graphite-600">{row.cost_source === 'estimate' ? 'По тарифу' : row.cost_source === 'openrouter' ? 'От OpenRouter' : 'Нет данных'}</span></td>
      <td className="px-2 py-3">{requestStatuses[row.status] ?? row.status}{row.http_status && row.http_status >= 400 ? ` ${row.http_status}` : ''}
        <span className="block text-xs text-graphite-600">{[
          row.is_retry && `Повтор №${row.call_number > 1 ? row.call_number - 1 : 1}`,
          row.high_tokens && 'Много токенов', row.job_status === 'failed' && 'Проверка сорвалась',
        ].filter(Boolean).join(' · ')}</span></td>
    </tr>)}</tbody>
  </table></div>
}
