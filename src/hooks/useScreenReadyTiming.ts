import { useEffect, useRef } from 'react'
import { noteScreenReady } from '@/lib/perf/rum'

export function useScreenReadyTiming(screen: 'home' | 'course' | 'lesson', ready: boolean, scope?: string): void {
  const timing = useRef({ startedAt: 0, sent: false, interrupted: false })

  useEffect(() => {
    const sample = { startedAt: performance.now(), sent: false, interrupted: document.visibilityState !== 'visible' }
    timing.current = sample
    // A hidden tab can resume requestAnimationFrame minutes later.
    const interrupt = () => { sample.interrupted = true }
    document.addEventListener('visibilitychange', interrupt)
    window.addEventListener('pagehide', interrupt)
    return () => {
      document.removeEventListener('visibilitychange', interrupt)
      window.removeEventListener('pagehide', interrupt)
    }
  }, [scope])

  useEffect(() => {
    if (!ready || timing.current.sent) return
    const frame = requestAnimationFrame(() => {
      timing.current.sent = true
      noteScreenReady(screen, timing.current.startedAt, timing.current.interrupted || document.visibilityState !== 'visible')
    })
    return () => cancelAnimationFrame(frame)
  }, [ready, scope, screen])
}