import { expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  sign: vi.fn(),
  forget: vi.fn(),
  open: vi.fn(),
}))

vi.mock('@/lib/storage', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/storage')>(),
  getSignedFileUrl: mocks.sign,
  forgetSignedUrl: mocks.forget,
}))
vi.mock('@/lib/pdfDocument', () => ({ openPdfDocument: mocks.open }))

import { loadSignedPdf } from '@/hooks/useSignedPdf'
import { useAuthStore } from '@/store/authStore'

it('renews an invalid signature once and scopes parsed documents to the active account', async () => {
  const fetchFile = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'InvalidJWT' }), { status: 400 }))
    .mockResolvedValueOnce(new Response('PDF'))
    .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'NoSuchKey' }), { status: 400 }))
  vi.stubGlobal('fetch', fetchFile)
  const doc = { numPages: 1 }
  mocks.open.mockResolvedValue(doc)
  mocks.sign.mockResolvedValue('https://storage.invalid/file.pdf')
  const path = 'assigned/work.pdf'

  try {
    expect(await loadSignedPdf('topic-homework', path)).toBe(doc)
    expect(await loadSignedPdf('topic-homework', path)).toBe(doc)
    expect(mocks.forget).toHaveBeenCalledExactlyOnceWith('topic-homework', path)
    useAuthStore.setState(({ identityEpoch }) => ({ identityEpoch: identityEpoch + 1 }))
    await expect(loadSignedPdf('topic-homework', path)).rejects.toThrow('HTTP 400')
    expect(fetchFile).toHaveBeenCalledTimes(3)
    expect(mocks.forget).toHaveBeenCalledTimes(1)
  } finally {
    vi.unstubAllGlobals()
  }
})
