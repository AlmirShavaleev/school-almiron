import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SignedFileLink } from '@/components/ui/SignedFileLink'
import { getSignedFileUrl } from '@/lib/storage'

vi.mock(import('@/lib/storage'), async original => ({
  ...await original(),
  getSignedFileUrl: vi.fn(),
}))

afterEach(() => vi.restoreAllMocks())

it.each(['topic-homework', 'topic-materials'] as const)('keeps the %s tab reloadable without a bearer URL', bucket => {
  const url = `https://storage/object/sign/${bucket}/topic/task.pdf?token=old`
  render(<SignedFileLink bucket={bucket} url={url}>PDF</SignedFileLink>)
  const link = screen.getByRole('link') as HTMLAnchorElement
  expect(link.target).toBe('_blank')
  expect(link.rel).toContain('noopener')
  expect(link.pathname).toBe('/topic-pdf')
  expect(new URLSearchParams(link.hash.slice(1)).get(bucket)).toBe('topic/task.pdf')
  expect(link.href).not.toContain('token')
})

const worksheet = '42e16e0d-7f1d-478a-9f6b-6c9be15d26ae/course-sets-20261130/worksheet-c95c15096dc5af4a.pdf'

it.each([worksheet, `https://storage/object/sign/topic-materials/${worksheet}?token=expired`])(
  'opens the nested worksheet in the viewer without carrying over a signature: %s', url => {
    render(<SignedFileLink bucket="topic-materials" url={url}>PDF</SignedFileLink>)
    const link = screen.getByRole('link') as HTMLAnchorElement
    expect(link.pathname).toBe('/topic-pdf')
    expect(link.search).toBe('')
    expect([...new URLSearchParams(link.hash.slice(1))]).toEqual([['topic-materials', worksheet]])
  })

it('keeps explicit downloads and images out of the viewer', () => {
  render(<>
    <SignedFileLink bucket="topic-materials" url={worksheet} download>Worksheet</SignedFileLink>
    <SignedFileLink bucket="topic-materials" url="topic/file.pdf" download>Download</SignedFileLink>
    <SignedFileLink bucket="topic-homework" url="topic/photo.jpg">Image</SignedFileLink>
    <SignedFileLink bucket="topic-materials" url="/object/sign/topic-materials/topic/%ZZ.pdf">Invalid</SignedFileLink>
  </>)
  for (const link of screen.getAllByRole('link')) expect(link).toHaveAttribute('href', '#')
})

it('reserves the tab for other buckets before awaiting the Storage signature', async () => {
  let complete!: (url: string) => void
  vi.mocked(getSignedFileUrl).mockReturnValue(new Promise(resolve => { complete = resolve }))
  const fileTab = { opener: window, closed: false, location: { replace: vi.fn() }, close: vi.fn() }
  const open = vi.spyOn(window, 'open').mockReturnValue(fileTab as unknown as Window)

  render(<SignedFileLink bucket="mock-exams" url="exercises.pdf">Открыть ДЗ</SignedFileLink>)
  fireEvent.click(screen.getByRole('link', { name: 'Открыть ДЗ' }))
  expect(open).toHaveBeenCalledWith('about:blank', '_blank')
  expect(fileTab.opener).toBeNull()
  expect(fileTab.location.replace).not.toHaveBeenCalled()

  complete('https://storage.example/signed/exercises.pdf')
  await waitFor(() => expect(fileTab.location.replace).toHaveBeenCalledWith('https://storage.example/signed/exercises.pdf'))
  expect(open).toHaveBeenCalledTimes(1)
})
