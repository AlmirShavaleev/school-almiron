import { useEffect, useRef } from 'react'
import { noteScreenReady, timingStart } from '@/lib/perf/rum'

export function useScreenReadyTiming(screen: 'home' | 'course' | 'lesson', ready: boolean, scope?: string): void {
  const timing = useRef<{ startedAt: ReturnType<typeof timingStart>; sent: boolean } | null>(null)

  useEffect(() => {
    timing.current = { startedAt: timingStart(), sent: false }
  }, [scope])

  useEffect(() => {
    const sample = timing.current
    if (!ready || !sample || sample.sent) return
    const frame = requestAnimationFrame(() => {
      sample.sent = true
      noteScreenReady(screen, sample.startedAt)
    })
    return () => cancelAnimationFrame(frame)
  }, [ready, scope, screen])
}
