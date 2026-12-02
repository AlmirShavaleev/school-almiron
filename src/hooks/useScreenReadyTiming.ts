import { useEffect, useRef } from 'react'
import { noteScreenReady, timingStart } from '@/lib/perf/rum'

export function useScreenReadyTiming(screen: 'home' | 'course' | 'lesson', ready: boolean, scope?: string): void {
  const timing = useRef({ startedAt: timingStart(), sent: false })

  useEffect(() => {
    timing.current = { startedAt: timingStart(), sent: false }
  }, [scope])

  useEffect(() => {
    if (!ready || timing.current.sent) return
    const frame = requestAnimationFrame(() => {
      timing.current.sent = true
      noteScreenReady(screen, timing.current.startedAt)
    })
    return () => cancelAnimationFrame(frame)
  }, [ready, scope, screen])
}