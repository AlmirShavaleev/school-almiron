import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { listenForInstall } from '@/lib/pwaInstall'
import { InstallAppCard } from '../InstallAppCard'

let stop: ReturnType<typeof listenForInstall>
const ua = (value: string) => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(value)
const card = () => screen.queryByRole('region', { name: 'Альмирон на телефоне' })

beforeEach(() => {
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  ua('Android Chrome')
  stop = listenForInstall()
})

afterEach(() => {
  stop?.()
  vi.unstubAllGlobals()
})

function offer(outcome: 'accepted' | 'dismissed') {
  const prompt = vi.fn().mockResolvedValue(undefined)
  const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
    prompt, userChoice: Promise.resolve({ outcome }),
  })
  window.dispatchEvent(event)
  expect(event.defaultPrevented).toBe(true)
  return prompt
}

it('captures the event early and prompts once on a user gesture', async () => {
  const prompt = offer('accepted')
  render(<InstallAppCard profileId="a" />)
  expect(prompt).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Установить приложение'))
  expect(prompt).toHaveBeenCalledTimes(1)
  await waitFor(() => expect(card()).toBeNull())
})

it('hides after appinstalled and recovers on a fresh install offer', () => {
  render(<InstallAppCard profileId="b" settings />)
  act(() => { window.dispatchEvent(new Event('appinstalled')) })
  expect(card()).toBeNull()
  act(() => { offer('accepted') })
  expect(card()).toBeVisible()
})

it('handles dismissal and keeps the manual option in settings', async () => {
  offer('dismissed')
  const view = render(<InstallAppCard profileId="c" />)
  fireEvent.click(screen.getByText('Установить приложение'))
  await waitFor(() => expect(card()).toBeNull())
  view.rerender(<InstallAppCard profileId="c" settings />)
  fireEvent.click(screen.getByText('Как установить'))
  expect(screen.getByText(/Открой сайт в Chrome/)).toBeVisible()
})

it('falls back to instructions when the browser rejects prompt()', async () => {
  offer('accepted').mockRejectedValue(new Error('unavailable'))
  render(<InstallAppCard profileId="d" />)
  fireEvent.click(screen.getByText('Установить приложение'))
  expect(await screen.findByText(/Открой сайт в Chrome/)).toBeVisible()
})

it('shows iOS instructions and snoozes the home offer per student for 14 days', () => {
  ua('iPhone Mobile Safari')
  const view = render(<InstallAppCard profileId="e" />)
  fireEvent.click(screen.getByText('Как установить'))
  expect(screen.getByText(/Поделиться/)).toBeVisible()
  expect(screen.getByText(/Открыть как веб-приложение/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Напомнить через две недели' }))
  view.unmount()
  const again = render(<InstallAppCard profileId="e" />)
  expect(card()).toBeNull()
  again.rerender(<InstallAppCard key="f" profileId="f" />)
  expect(card()).toBeVisible()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 14 * 86400000)
  again.rerender(<InstallAppCard key="e" profileId="e" />)
  expect(card()).toBeVisible()
})

it('redirects embedded browser users to their system browser', () => {
  ua('Android; wv) Telegram')
  render(<InstallAppCard profileId="g" />)
  fireEvent.click(screen.getByText('Как установить'))
  expect(screen.getByText(/в Safari на iPhone/)).toBeVisible()
})

it.each(['desktop', 'standalone', 'insecure'])('hides the offer in %s mode', mode => {
  if (mode === 'desktop') ua('Windows Chrome')
  if (mode === 'standalone') vi.stubGlobal('matchMedia', () => ({ matches: true }))
  if (mode === 'insecure') vi.stubGlobal('isSecureContext', false)
  render(<InstallAppCard profileId="h" />)
  expect(card()).toBeNull()
})
