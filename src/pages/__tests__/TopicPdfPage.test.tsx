import { act, render, screen } from '@testing-library/react'
import type { User } from '@supabase/supabase-js'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'

const sign = vi.fn()
vi.mock('@/lib/supabase', () => ({
  supabase: { storage: { from: () => ({ createSignedUrl: sign }) } },
}))
vi.mock('@/lib/pdfDocument', () => ({ openPdfDocument: async () => ({ numPages: 2 }) }))

afterEach(() => {
  vi.unstubAllGlobals()
  sign.mockReset()
})

async function open(hash: string) {
  vi.resetModules() // A restored tab has a new JS heap but retains sessionStorage.
  const { default: TopicPdfPage } = await import('../TopicPdfPage')
  return render(<MemoryRouter initialEntries={['/topic-pdf#' + hash]}><TopicPdfPage /></MemoryRouter>)
}

it.each(['topic-homework', 'topic-materials'])('re-signs %s after restore and stops on denied access', async bucket => {
  const fetchPdf = vi.fn(async () => new Response('pdf'))
  vi.stubGlobal('fetch', fetchPdf)
  sign.mockResolvedValueOnce({ data: { signedUrl: 'first' } })
    .mockResolvedValueOnce({ data: { signedUrl: 'renewed' } })
    .mockResolvedValueOnce({ error: { status: 403, message: 'forbidden' } })
  const hash = bucket + '=lesson%2Ftask.pdf'
  for (const url of ['first', 'renewed']) {
    const view = await open(hash)
    await screen.findByTestId('pdf-page-view')
    expect(fetchPdf).toHaveBeenLastCalledWith(url)
    expect(sign).toHaveBeenLastCalledWith('lesson/task.pdf', 300, undefined)
    expect(screen.getByText('Скачать PDF').closest('a')).toHaveAttribute('href', '#')
    view.unmount()
  }
  await open(hash)
  await screen.findByText(/Нет доступа к PDF/)
  expect(screen.queryByRole('link')).toBeNull()
  expect(sign).toHaveBeenCalledTimes(3)
  expect(fetchPdf).toHaveBeenCalledTimes(2)
})

it.each(['topic-homework', 'topic-materials'] as const)('rechecks %s on account change in the same tab', async bucket => {
  vi.resetModules()
  const { useAuthStore } = await import('@/store/authStore')
  const { default: TopicPdfPage } = await import('../TopicPdfPage')
  const { getSignedFileUrl } = await import('@/lib/storage')
  const path = 'lesson/task.pdf'
  const switchUser = (id: string) => useAuthStore.setState({ user: { id } as User })
  const fetchPdf = vi.fn(async () => new Response('pdf'))
  vi.stubGlobal('fetch', fetchPdf)
  sign.mockResolvedValueOnce({ data: { signedUrl: 'view' } })
    .mockResolvedValueOnce({ data: { signedUrl: 'download' } })
    .mockResolvedValue({ error: { status: 403 } })
  switchUser('student-a')
  render(<MemoryRouter initialEntries={['/topic-pdf#' + bucket + '=' + path]}><TopicPdfPage /></MemoryRouter>)
  await screen.findByTestId('pdf-page-view')
  expect(await getSignedFileUrl(bucket, path, 300, 'task.pdf')).toBe('download')
  act(() => switchUser('student-b'))
  await screen.findByText(/Нет доступа к PDF/)
  expect(screen.queryByRole('link')).toBeNull()
  expect(fetchPdf).toHaveBeenCalledTimes(1)
  await expect(getSignedFileUrl(bucket, path, 300, 'task.pdf')).rejects.toThrow(/Нет доступа/)
})

it.each([403, 503])('offers a download only for non-permission failures (GET %i)', async status => {
  sign.mockResolvedValueOnce({ data: { signedUrl: 'signed' } })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status })))
  await open('topic-materials=lesson%2Ftask.pdf')
  await screen.findByText(status === 403 ? /Нет доступа к PDF/ : /Не удалось показать файл/)
  expect(!!screen.queryByRole('link', { name: 'Скачать PDF' })).toBe(status !== 403)
  expect(sign).toHaveBeenCalledTimes(1)
})

it.each(['topic-materials=https://elsewhere/test.pdf', 'topic-homework=../test.pdf', 'other=lesson/file.pdf'])(
  'rejects invalid file references before signing: %s', async hash => {
    await open(hash)
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(sign).not.toHaveBeenCalled()
  })
