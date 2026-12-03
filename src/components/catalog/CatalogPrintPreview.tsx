import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { VariantPrintPanel } from '@/components/pdf/VariantPrintPanel'
import type { CatalogTask } from '@/hooks/useCatalog'
import { applyTaskTexts, fetchCatalogTaskTexts } from '@/lib/catalogTaskTexts'
import { useAuthStore } from '@/store/authStore'
import { DEFAULT_VARIANT_PRINT_SETTINGS, type VariantMode } from '@/types/variantPrint'

const PRINT_FORMATS = [
  ['standard', 'Только задания'],
  ['worksheet', 'Рабочий лист с клеткой'],
  ['solutions', 'Задания, ответы и решения'],
] as const

type CatalogPrintFormat = (typeof PRINT_FORMATS)[number][0]

const typographyOptions = [
  ['standard', 'Arial · 11 пт'],
  ['book', 'Georgia · 11,5 пт'],
  ['large', 'Verdana · 12 пт'],
] as const

export default function CatalogPrintPreview({ tasks, title, subject, examType }: {
  tasks: CatalogTask[]
  title: string
  subject: string
  examType: string
}) {
  const [format, setFormat] = useState<CatalogPrintFormat>('standard')
  const [typography, setTypography] = useState<(typeof typographyOptions)[number][0]>('standard')
  const profile = useAuthStore(state => state.profile)
  const withSolutions = format === 'solutions'
  const taskIds = useMemo(() => tasks.map(task => task.id), [tasks])
  const texts = useQuery({
    queryKey: ['catalog-print-task-texts', profile?.id, profile?.role, taskIds],
    queryFn: () => fetchCatalogTaskTexts(taskIds),
    enabled: Boolean(withSolutions && profile?.id && taskIds.length),
    refetchOnWindowFocus: false,
  })
  const items = useMemo(() => tasks.map(task => {
    if (!withSolutions) return { id: task.id, task }
    const text = texts.data?.get(task.id)
    return { id: task.id, task: applyTaskTexts(task, text?.allowed ? text : undefined) }
  }), [tasks, withSolutions, texts.data])
  const lockedCount = withSolutions ? items.filter(item => item.task.answers_locked).length : 0
  const mode: VariantMode = format === 'worksheet' ? 'worksheet' : 'standard'
  const settings = useMemo(() => ({
    ...DEFAULT_VARIANT_PRINT_SETTINGS,
    title,
    headerLeft: `${subject} · ${examType}`,
    mode,
    showAnswers: withSolutions,
    showExplanations: withSolutions,
  }), [mode, title, subject, examType, withSolutions])

  return (
    <div className="space-y-4 rounded-2xl bg-white p-4 ring-1 ring-slate-200">
      <fieldset className="flex flex-wrap gap-2">
        <legend className="mb-2 text-sm font-medium text-slate-700">Формат PDF</legend>
        {PRINT_FORMATS.map(([value, label]) => (
          <label key={value} className="inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-xl border border-slate-200 px-3 text-sm text-slate-700 has-[:checked]:border-primary-300 has-[:checked]:bg-primary-50">
            <input type="radio" name="catalog-pdf-format" value={value} checked={format === value} onChange={() => setFormat(value)} />
            {label}
          </label>
        ))}
      </fieldset>
      <fieldset className="flex flex-wrap gap-2">
        <legend className="mb-2 text-sm font-medium text-slate-700">Шрифт и размер текста</legend>
        {typographyOptions.map(([value, label]) => (
          <label key={value} className="inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-xl border border-slate-200 px-3 text-sm text-slate-700 has-[:checked]:border-primary-300 has-[:checked]:bg-primary-50">
            <input type="radio" name="catalog-pdf-font" checked={typography === value} onChange={() => setTypography(value)} />
            {label}
          </label>
        ))}
      </fieldset>
      {withSolutions && texts.isError ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-red-700">
          Не удалось загрузить ответы и решения.
          <button type="button" className="font-medium underline" disabled={texts.isFetching} onClick={() => void texts.refetch()}>
            Повторить
          </button>
        </div>
      ) : withSolutions && texts.isPending ? (
        <p role="status" className="text-sm text-slate-600">Загружаем ответы и решения…</p>
      ) : (
        <>
          {lockedCount > 0 && (
            <p role="status" className="text-sm text-slate-600">Для {lockedCount} из {tasks.length} заданий ответы и решения пока недоступны.</p>
          )}
          <VariantPrintPanel
            key={`${format}-${typography}`}
            catalogTypography={typography}
            items={items}
            subject={subject}
            examType={examType}
            fileNamePrefix={withSolutions ? 'С ответами и решениями' : mode === 'worksheet' ? 'Рабочий лист' : undefined}
            lockedSettings={settings}
            hideSettingsPanel
            directDownload
            compactFigures
          />
        </>
      )}
    </div>
  )
}
