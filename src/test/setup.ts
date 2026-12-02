import '@testing-library/jest-dom'
import { cleanup } from '@testing-library/react'
import { afterEach, vi } from 'vitest'

// A missing fetch mock used to send synthetic pupil and teacher IDs to production.
globalThis.fetch = async () => { throw new Error('Unexpected network request in a unit test. Install a fetch mock.') }

const mockCanvasContext = {
  canvas: undefined as HTMLCanvasElement | undefined,
  clearRect: () => {},
  save: () => {},
  restore: () => {},
  scale: () => {},
  rotate: () => {},
  translate: () => {},
  transform: () => {},
  setTransform: () => {},
  resetTransform: () => {},
  beginPath: () => {},
  closePath: () => {},
  moveTo: () => {},
  lineTo: () => {},
  stroke: () => {},
  fill: () => {},
  rect: () => {},
  fillRect: () => {},
  strokeRect: () => {},
  clip: () => {},
  arc: () => {},
  arcTo: () => {},
  ellipse: () => {},
  bezierCurveTo: () => {},
  quadraticCurveTo: () => {},
  drawImage: () => {},
  createImageData: () => ({ data: new Uint8ClampedArray(0) }),
  getImageData: () => ({ data: new Uint8ClampedArray(0) }),
  putImageData: () => {},
  createLinearGradient: () => ({ addColorStop: () => {} }),
  createPattern: () => null,
  createRadialGradient: () => ({ addColorStop: () => {} }),
  fillText: () => {},
  strokeText: () => {},
  measureText: () => ({ width: 0 }),
  setLineDash: () => {},
  getLineDash: () => [],
}

Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
  configurable: true,
  value: function getContext() {
    return { ...mockCanvasContext, canvas: this } as unknown as CanvasRenderingContext2D
  },
})

afterEach(() => {
  cleanup()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
  sessionStorage.clear()
  localStorage.clear()
})

// Общие кэши «на сессию» (свой students.id, «что моё» персонала — письмо 27.10):
// между тестами сбрасываем, иначе ответ одного теста перетекает в другой.
afterEach(() => {
  const g = globalThis as { __resetOwnStudentCache?: () => void; __resetTeachingScopeCache?: () => void; __resetActiveVideo?: () => void; __resetStudentGroupMembershipsCache?: () => void }
  g.__resetOwnStudentCache?.()
  g.__resetTeachingScopeCache?.()
  g.__resetStudentGroupMembershipsCache?.()
  g.__resetActiveVideo?.()
})
