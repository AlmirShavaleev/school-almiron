import { renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { takeBatch, __resetRumForTests } from '@/lib/perf/rum'
import { useScreenReadyTiming } from '../useScreenReadyTiming'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  __resetRumForTests()
})

function start(hidden = false) {
  vi.useFakeTimers()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(hidden ? 'hidden' : 'visible')
  const hook = renderHook((ready: boolean) => useScreenReadyTiming('lesson', ready), { initialProps: false })
  function finish() {
    hook.rerender(true)
    vi.advanceTimersToNextFrame()
    return takeBatch()
  }
  return { visibility, finish }
}

it('separates a background interval even if the tab is visible again at paint', () => {
  const { visibility, finish } = start()
  visibility.mockReturnValue('hidden')
  document.dispatchEvent(new Event('visibilitychange'))
  vi.advanceTimersByTime(700_000)
  visibility.mockReturnValue('visible')
  expect(finish()).toMatchObject([{ l: 'ready-interrupted lesson', ms: 0 }])
})

it('does not count a hidden start', () => {
  const { visibility, finish } = start(true)
  visibility.mockReturnValue('visible')
  expect(finish()[0].l).toBe('ready-interrupted lesson')
})

it('separates a page restored from bfcache', () => {
  const { finish } = start()
  window.dispatchEvent(new Event('pagehide'))
  expect(finish()[0].l).toBe('ready-interrupted lesson')
})

it('distinguishes the perf_ingest ceiling', () => {
  const { finish } = start()
  vi.advanceTimersByTime(600_000)
  expect(finish()).toMatchObject([{ l: 'ready-overflow lesson', ms: 600_000 }])
})

it('reports an uninterrupted foreground frame normally', () => {
  const { finish } = start()
  vi.advanceTimersByTime(35_000)
  const [event] = finish()
  expect(event.l).toBe('ready lesson')
  expect(event.ms).toBeGreaterThanOrEqual(35_000)
})
