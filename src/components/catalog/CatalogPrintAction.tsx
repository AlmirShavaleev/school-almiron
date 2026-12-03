import { useState } from 'react'
import { ExternalLink, FileDown } from 'lucide-react'
import type { CatalogTask } from '@/hooks/useCatalog'
import { openCatalogPdfPreview } from '@/lib/catalogPdfPreview'
import { useAuthStore } from '@/store/authStore'

export function CatalogPrintAction({ tasks, title, subject, examType, filteredCount }: {
  tasks: CatalogTask[]
  title: string
  subject: string
  examType: string
  filteredCount?: number
}) {
  const profile = useAuthStore(state => state.profile)
  const [error, setError] = useState('')

  function openPreview() {
    if (!profile?.id) return
    setError('')
    try {
      if (!openCatalogPdfPreview({ tasks, title, subject, examType, profileId: profile.id })) {
        setError('Браузер заблокировал новую вкладку. Разрешите её открытие и повторите попытку.')
      }
    } catch {
      setError('Не удалось подготовить предпросмотр. Попробуйте ещё раз.')
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <button
          type="button"
          onClick={openPreview}
          title="Открыть предпросмотр в новой вкладке"
          className="inline-flex min-h-11 items-center gap-2 rounded-full bg-white px-4 text-sm font-semibold text-primary-700 ring-1 ring-primary-200 hover:bg-primary-50"
        >
          <FileDown size={16} aria-hidden />
          Сформировать PDF
          <ExternalLink size={14} aria-hidden />
        </button>
        {filteredCount !== undefined && (
          <span className="text-sm text-slate-600">Заданий в PDF: {tasks.length} из {filteredCount}</span>
        )}
      </div>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    </div>
  )
}
