import { useCoursePreview } from '@/lib/coursePreview'
import { useState } from 'react'
import {
  extractStoragePath, fileNameFromStoragePath, getSignedFileUrl, isTopicPdfPath,
  SHORT_SIGNED_URL_TTL_S, SIGNED_URL_TTL_S,
  type PrivateBucket,
} from '@/lib/storage'
import { fileExtLabel, noteUrgentNav } from '@/lib/perf/rum'

interface Props {
  bucket: PrivateBucket
  /** storage path or legacy full public URL from a *_url column */
  url: string | null | undefined
  className?: string
  /** Всплывающая подсказка. Ссылка часто ведёт на файл, который нельзя
   *  разметить, и объяснить это нужно до клика. */
  title?: string
  children: React.ReactNode
  onClick?: (e: React.MouseEvent) => void
  /**
   * Скачать файл, а не открыть его в просмотрщике. `true` — имя берётся из
   * пути в Storage, строка — своё человеческое имя.
   *
   * По умолчанию остаётся открытие в новой вкладке: почти все ссылки в
   * проекте ведут на картинки и работы учеников, которые смотрят, а не
   * сохраняют. Скачивание включается там, где кнопка так и подписана.
   */
  download?: boolean | string
  /**
   * Файл под гейтом (рубрика «Решения ДЗ», §95): ссылка живёт пять минут
   * вместо часа. Пропуск действует до конца срока, даже если право отобрали.
   */
  sensitive?: boolean
}

/**
 * Anchor for files in PRIVATE buckets. Resolves a fresh short-lived signed URL
 * at click time (not at render) so URLs never go stale in long-lived lists.
 */
export function SignedFileLink({ bucket, url, className, title, children, onClick, download, sensitive = false }: Props) {
  const session = useCoursePreview()
  const [busy, setBusy] = useState(false)

  // A restored tab must reopen the object under the current session, not replay a JWT.
  if (!download && (bucket === 'topic-homework' || bucket === 'topic-materials') && url && fileExtLabel(url) === 'pdf') {
    // Malformed legacy escapes stay on the click handler's existing error path.
    let path: string | null = null
    try { path = extractStoragePath(url, bucket) } catch { /* invalid URL */ }
    if (path && isTopicPdfPath(bucket, path)) {
      return (
        <a href={`/topic-pdf#${new URLSearchParams({ [bucket]: path })}`} target="_blank" rel="noopener"
          className={className} title={title} onClick={e => {
            e.stopPropagation()
            onClick?.(e)
            if (!session) noteUrgentNav('file-open:pdf')
          }}>
          {children}
        </a>
      )
    }
  }

  async function handleClick(e: React.MouseEvent) {
    e.preventDefault()
    e.stopPropagation()
    onClick?.(e)
    if (!url || busy) return
    setBusy(true)
    // Reserve the tab during the click. Signing can outlast the browser's
    // activation window, especially on mobile connections.
    const fileTab = download ? null : window.open('about:blank', '_blank')
    if (fileTab) fileTab.opener = null
    try {
      const downloadName = download
        ? (typeof download === 'string' ? download : fileNameFromStoragePath(url))
        : undefined
      const signed = await getSignedFileUrl(
        bucket, url,
        sensitive ? SHORT_SIGNED_URL_TTL_S : SIGNED_URL_TTL_S,
        downloadName,
      )
      if (!signed) {
        fileTab?.close()
        return
      }
      if (!downloadName) {
        // 15.11: на телефоне файл во второй вкладке (PDF теории) — главный
        // подозреваемый в выгрузке урока из памяти; рядом с `evicted` видно,
        // открывали ли перед этим файл и какой.
        if (!session) noteUrgentNav(`file-open:${fileExtLabel(url)}`)
        if (fileTab && !fileTab.closed) fileTab.location.replace(signed)
        else if (!fileTab) window.location.assign(signed)
        return
      }
      // Ссылка уже отдаётся с Content-Disposition: attachment, поэтому клик по
      // временному якорю кладёт файл в загрузки, а не уводит со страницы.
      // Якорь добавляется в DOM: Safari не кликает по неприсоединённому.
      const anchor = document.createElement('a')
      anchor.href = signed
      anchor.download = downloadName
      anchor.rel = 'noopener'
      anchor.style.display = 'none'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
    } catch (err) {
      fileTab?.close()
      alert(err instanceof Error ? err.message : 'Не удалось открыть файл')
    } finally {
      setBusy(false)
    }
  }

  return (
    <a href="#" onClick={handleClick} className={className} title={title} aria-busy={busy}>
      {children}
    </a>
  )
}
