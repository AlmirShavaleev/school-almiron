import { useEffect, useMemo } from 'react'
import { Link, useParams } from 'react-router-dom'
import CatalogPrintPreview from '@/components/catalog/CatalogPrintPreview'
import { readCatalogPdfPreview } from '@/lib/catalogPdfPreview'
import { useAuthStore } from '@/store/authStore'

export default function CatalogPdfPage() {
  const { key } = useParams<{ key: string }>()
  const profileId = useAuthStore(state => state.profile?.id)
  const preview = useMemo(() => key && profileId ? readCatalogPdfPreview(key, profileId) : null, [key, profileId])

  useEffect(() => {
    window.opener = null
    const previousTitle = document.title
    document.title = preview ? `${preview.title} · PDF · Almiron` : 'Предпросмотр PDF · Almiron'
    return () => { document.title = previousTitle }
  }, [preview])

  return (
    <main className="mx-auto max-w-[1100px] space-y-4 px-4 py-6 sm:px-6">
      <Link to="/catalog" className="text-sm font-medium text-primary-700 hover:underline">← Каталог заданий</Link>
      <h1 className="text-2xl font-bold text-slate-900">{preview?.title ?? 'Предпросмотр PDF'}</h1>
      {preview ? (
        <CatalogPrintPreview key={key} tasks={preview.tasks} title={preview.title} subject={preview.subject} examType={preview.examType} />
      ) : (
        <p role="status" className="text-sm text-slate-700">Предпросмотр недоступен. Откройте его заново из списка заданий.</p>
      )}
    </main>
  )
}
