import { useEffect, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { extractStoragePath, forgetSignedUrl, getSignedFileUrl, SHORT_SIGNED_URL_TTL_S, SIGNED_URL_TTL_S, type PrivateBucket } from '@/lib/storage'
import { captureAuthOperation } from '@/lib/draftIdentity'
import { useAuthStore } from '@/store/authStore'

/**
 * §229. PDF из приватного бакета — документ pdf.js и число страниц.
 *
 * Условие варианта у ученика (листать и увеличивать) и PDF вместо фото на
 * проверке пробника (страницы как листы). Отрисовка — та же, что у панели
 * решения (`SolutionPdfPages`, её `SolutionPdfPage`), модуль грузится
 * динамически: pdf.js весит ~450 КБ и в общий бандл не идёт.
 *
 * Ссылка подписывается под токеном смотрящего — хранилище выдаёт только то,
 * что пускает политика (`mock_exam_file_readable`: условие — с начала окна и
 * только своего варианта). Байты читаются один раз и держатся в памяти
 * страницы (кэш по бакету и пути): протухшая ссылка не мешает листать.
 * Любой сбой (нет права, сеть, битый файл, окружение без canvas) — `failed`,
 * экран показывает ссылку «Открыть PDF» вместо страниц.
 */

export type SignedPdfState =
  | { status: 'idle' | 'loading' | 'failed'; doc: null; pages: 0 }
  | { status: 'ready'; doc: PDFDocumentProxy; pages: number }

const cache = new Map<string, Promise<PDFDocumentProxy>>()

async function load(bucket: PrivateBucket, path: string, sensitive: boolean): Promise<PDFDocumentProxy> {
  const assertActive = captureAuthOperation()
  const ttl = sensitive ? SHORT_SIGNED_URL_TTL_S : SIGNED_URL_TTL_S
  const url = await getSignedFileUrl(bucket, path, ttl)
  if (!url) throw new Error('Нет доступа к файлу')
  let res = await fetch(url)
  if (!res.ok && res.status === 400 && !/^https?:\/\//i.test(extractStoragePath(path, bucket) ?? '')) {
    const body = await res.json().catch(() => null)
    if (body?.code === 'InvalidJWT' || body?.error === 'InvalidJWT' || /jwt.*expir|expir.*jwt/i.test(body?.message ?? '')) {
      assertActive()
      forgetSignedUrl(bucket, path)
      const renewed = await getSignedFileUrl(bucket, path, ttl)
      if (!renewed) throw new Error('Нет доступа к файлу')
      res = await fetch(renewed)
    }
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const bytes = await res.arrayBuffer()
  assertActive()
  const mod = await import('@/lib/pdfDocument')
  const doc = await mod.openPdfDocument(bytes)
  try {
    assertActive()
    return doc
  } catch (error) {
    await doc.loadingTask.destroy().catch(() => undefined)
    throw error
  }
}

export function loadSignedPdf(bucket: PrivateBucket, path: string, sensitive = false): Promise<PDFDocumentProxy> {
  const epoch = useAuthStore.getState?.()?.identityEpoch ?? 0
  const k = `${epoch}:${bucket}/${path}:${sensitive}`
  let p = cache.get(k)
  if (!p) {
    p = load(bucket, path, sensitive)
    cache.set(k, p)
    if (cache.size > 20) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    // Неудача не кэшируется: второй заход (сеть вернулась) пробует снова.
    p.catch(() => { if (cache.get(k) === p) cache.delete(k) })
  }
  return p
}

export function useSignedPdf(bucket: PrivateBucket, path: string | null | undefined, opts: { sensitive?: boolean } = {}): SignedPdfState {
  const sensitive = !!opts.sensitive
  const epoch = useAuthStore(s => s.identityEpoch)
  const key = `${epoch}:${bucket}/${path}:${sensitive}`
  const [state, setState] = useState<{ key: string; s: SignedPdfState } | null>(null)

  useEffect(() => {
    if (!path) return
    let cancelled = false
    loadSignedPdf(bucket, path, sensitive).then(
      doc => { if (!cancelled) setState({ key, s: { status: 'ready', doc, pages: doc.numPages } }) },
      () => { if (!cancelled) setState({ key, s: { status: 'failed', doc: null, pages: 0 } }) },
    )
    return () => { cancelled = true }
  }, [bucket, path, sensitive, key])

  if (!path) return { status: 'idle', doc: null, pages: 0 }
  if (state?.key !== key) return { status: 'loading', doc: null, pages: 0 }
  return state.s
}
