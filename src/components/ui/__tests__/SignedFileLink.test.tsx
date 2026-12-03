import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SignedFileLink } from '@/components/ui/SignedFileLink'
import { getSignedFileUrl } from '@/lib/storage'

vi.mock('@/lib/storage', () => ({
  getSignedFileUrl: vi.fn(),
  SIGNED_URL_TTL_S: 3600,
  SHORT_SIGNED_URL_TTL_S: 300,
}))

afterEach(() => vi.restoreAllMocks())

it('reserves the PDF tab before awaiting the Storage signature', async () => {
  let complete!: (url: string) => void
  vi.mocked(getSignedFileUrl).mockReturnValue(new Promise(resolve => { complete = resolve }))
  const fileTab = { opener: window, closed: false, location: { replace: vi.fn() }, close: vi.fn() }
  const open = vi.spyOn(window, 'open').mockReturnValue(fileTab as unknown as Window)

  render(<SignedFileLink bucket="topic-homework" url="exercises.pdf">Открыть ДЗ</SignedFileLink>)
  fireEvent.click(screen.getByRole('link', { name: 'Открыть ДЗ' }))
  expect(open).toHaveBeenCalledWith('about:blank', '_blank')
  expect(fileTab.opener).toBeNull()
  expect(fileTab.location.replace).not.toHaveBeenCalled()

  complete('https://storage.example/signed/exercises.pdf')
  await waitFor(() => expect(fileTab.location.replace).toHaveBeenCalledWith('https://storage.example/signed/exercises.pdf'))
  expect(open).toHaveBeenCalledTimes(1)
})
