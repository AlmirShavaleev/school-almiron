import type { CatalogTask } from '@/hooks/useCatalog'
import { applyTaskTexts } from '@/lib/catalogTaskTexts'

export interface CatalogPdfPreviewData {
  tasks: CatalogTask[]
  title: string
  subject: string
  examType: string
  profileId: string
}

export function openCatalogPdfPreview(data: CatalogPdfPreviewData) {
  const key = crypto.randomUUID()
  const storageKey = `catalog-pdf:${key}`
  const preview = { ...data, tasks: data.tasks.map(task => applyTaskTexts(task, undefined)) }
  sessionStorage.setItem(storageKey, JSON.stringify(preview))
  try {
    // A new same-origin tab receives a copy of this tab's session storage.
    return Boolean(window.open(`/catalog/pdf/${key}`, '_blank'))
  } finally {
    sessionStorage.removeItem(storageKey)
  }
}

export function readCatalogPdfPreview(key: string, profileId: string): CatalogPdfPreviewData | null {
  try {
    const raw = sessionStorage.getItem(`catalog-pdf:${key}`)
    const preview = raw ? JSON.parse(raw) as CatalogPdfPreviewData : null
    if (preview?.profileId !== profileId || !preview.tasks.length) return null
    // Older preview tabs keep their original title in session storage.
    return preview.title === 'Подборка заданий'
      ? { ...preview, title: `${preview.subject} · ${preview.examType}` }
      : preview
  } catch {
    return null
  }
}
