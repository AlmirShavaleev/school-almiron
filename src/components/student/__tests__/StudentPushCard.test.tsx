import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { pushConfig, savePush } from '@/lib/studentPush'
import { StudentPushCard } from '../StudentPushCard'

vi.mock('@/lib/studentPush', () => ({
  pushReady: vi.fn(async () => true),
  pushConfig: vi.fn(async () => ({ publicKey: 'key', prefs: null })),
  savePush: vi.fn(async () => ({ assigned: true, reviewed: true })),
}))
const reg = {}
beforeEach(() => {
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  vi.stubGlobal('PushManager', {})
  vi.stubGlobal('Notification', { permission: 'default' })
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { ready: Promise.resolve(reg) } })
})
afterEach(() => {
  Reflect.deleteProperty(navigator, 'serviceWorker')
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('offers opt-in to a new student and registers only after a click', async () => {
  render(<StudentPushCard profileId="new-student" />)
  const enable = await screen.findByRole('button', { name: 'Включить уведомления' })
  expect(pushConfig).toHaveBeenCalledWith('new-student', reg, false)
  expect(savePush).not.toHaveBeenCalled()
  fireEvent.click(enable)
  expect(await screen.findByText('Уведомления включены')).toBeInTheDocument()
  expect(savePush).toHaveBeenCalledWith('new-student', reg, 'key', { assigned: true, reviewed: true }, false)
})

it('keeps preferences per device and lets a student turn off one category', async () => {
  vi.mocked(pushConfig).mockResolvedValueOnce({ publicKey: 'key', prefs: { assigned: true, reviewed: true } })
  render(<StudentPushCard profileId="another-student" settings />)
  fireEvent.click(await screen.findByLabelText('Работа проверена'))
  await waitFor(() => expect(savePush).toHaveBeenCalledWith('another-student', reg, 'key', { assigned: true, reviewed: false }, false))
})

it('does not contact the push service before installation or after permission denial', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  const card = render(<StudentPushCard profileId="student" />)
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  vi.stubGlobal('Notification', { permission: 'denied' })
  card.rerender(<StudentPushCard profileId="student" settings />)
  expect(screen.getByText(/Разреши уведомления/)).toBeInTheDocument()
  expect(pushConfig).not.toHaveBeenCalled()
  expect(savePush).not.toHaveBeenCalled()
})

it('offers separate controls for initial and repeat submissions to the administrator', async () => {
  vi.mocked(pushConfig).mockResolvedValueOnce({ publicKey: 'key', prefs: { assigned: true, reviewed: true } })
  render(<StudentPushCard profileId="admin" settings admin />)
  fireEvent.click(await screen.findByLabelText('Повторная сдача'))
  expect(screen.getByLabelText('Новая работа на проверку')).toBeInTheDocument()
  await waitFor(() => expect(savePush).toHaveBeenCalledWith('admin', reg, 'key', { assigned: true, reviewed: false }, true))
})
