import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import type { TopicMaterial } from '@/lib/topicMaterialItems'

/**
 * §204. Вкладка «Видео» темы у ученика.
 *
 * До этой правки у неё был свой разбор адреса (только YouTube и Vimeo), и
 * собственное видео школы на Bunny показывалось ссылкой «Смотреть видео»
 * наружу — считать там было нечего. Тест держит и плеер, и отметку
 * «просмотрено», и то, что минут ученику не видно.
 */

const TOPIC = 'f0000000-0000-0000-0000-000000000001'
const GROUP = 'g0000000-0000-0000-0000-000000000001'
const GUID = '0016b4df-58da-4ba4-b94a-cdc2d4584d86'
const BUNNY_EMBED = `https://iframe.mediadelivery.net/embed/726880/${GUID}`

let materials: TopicMaterial[] = []
let watchRows: Array<Record<string, unknown>> = []
const queried: string[] = []

function chain(table: string, result: unknown, count = 0) {
  queried.push(table)
  const c: any = {}
  for (const m of ['select', 'eq', 'order', 'in', 'limit']) c[m] = () => c
  c.single = () => Promise.resolve({ data: result, error: null })
  c.maybeSingle = () => Promise.resolve({ data: result, error: null })
  c.then = (f: (v: unknown) => unknown) => Promise.resolve({ data: result, error: null, count }).then(f)
  return c
}

vi.mock('@/lib/supabase', () => ({
  supabase: {
    rpc: () => Promise.resolve({ data: null, error: null }),
    from: (table: string) => {
      if (table === 'students') return chain(table, { id: 'student-1' })
      if (table === 'topics') return chain(table, {
        id: TOPIC, title: 'Кинематика', order_index: 0, available_from: null,
        modules: { id: 'mod-1', title: 'Механика', courses: { id: 'c1', title: 'Физика', subject: 'physics' } },
      })
      if (table === 'groups') return chain(table, { id: GROUP, name: '11А' })
      if (table === 'video_watch_daily') return chain(table, watchRows)
      return chain(table, null, 0)
    },
  },
}))

// Профиль — один объект, как в настоящем сторе: новый на каждый рендер
// перезапускал загрузку темы и снимал нажатый плеер.
vi.mock('@/store/authStore', () => {
  const state = { profile: { id: 'u1', role: 'student' } }
  return { useAuthStore: (sel: (s: unknown) => unknown) => sel(state) }
})
vi.mock('@/hooks/useTopicMaterialItems', () => ({
  useTopicMaterialItems: () => ({ materials, loading: false, error: null }),
}))
vi.mock('@/hooks/useTopicSolutionState', () => ({
  useTopicSolutionState: () => ({ hasSolution: false, unlocked: false, loading: false }),
}))
vi.mock('@/components/courseProgram/TopicVariantStudent', () => ({
  TopicVariantStudent: () => null,
  useTopicStudentVariants: () => ({ variants: [] }),
}))
vi.mock('@/components/courseProgram/TopicHomeworkStudent', () => ({ TopicHomeworkStudent: () => null }))
vi.mock('@/components/courseProgram/TopicTestStudent', () => ({ TopicTestStudent: () => null }))
// Рубрика раздела: помечаем, какие материалы ей велено не показывать (письмо 19.10).
vi.mock('@/components/courseProgram/TopicMaterialItems', () => ({
  TopicMaterialItems: ({ section, hideIds }: { section: string; hideIds?: string[] }) =>
    <div data-testid={`rubric-${section}`} data-hide={(hideIds ?? []).join(',')} />,
}))

import { TopicPage } from '@/pages/TopicPage'

const bunnyVideo: TopicMaterial =
  { kind: 'video', id: 'v1', title: 'Видеоразбор', position: 0, isVisible: true, section: null, url: BUNNY_EMBED }

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`/my-course/${GROUP}/topic/${TOPIC}`]}>
      <Routes>
        <Route path="/my-course/:groupId/topic/:topicId" element={<TopicPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  materials = [bunnyVideo]
  watchRows = []
  queried.length = 0
})

describe('Вкладка «Видео» темы (§204)', () => {
  it('видео Bunny показывается плеером, а не ссылкой наружу', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Смотреть: Видео темы' }))
    const frame = await screen.findByTitle('Видео темы')
    expect(frame.getAttribute('src')).toContain(`${BUNNY_EMBED}?`)
    expect(frame).toHaveAttribute('allowfullscreen')
    expect(frame.getAttribute('allow')?.split(/;\s*/)).toContain('fullscreen')
    const params = new URL(frame.getAttribute('src')!).searchParams
    expect(params.get('playsinline')).toBe('true')
    expect(params.get('disableIosPlayer')).toBe('false')
    expect(screen.queryByText('Смотреть видео')).not.toBeInTheDocument()
  })

  it('дошёл до 90 % — стоит отметка «просмотрено»', async () => {
    watchRows = [{ item_id: 'v1', max_position: 830, duration_seconds: 900 }]
    renderPage()
    expect(await screen.findByTestId('video-watched-badge')).toHaveTextContent('Просмотрено')
  })

  it('не дошёл — отметки нет', async () => {
    watchRows = [{ item_id: 'v1', max_position: 300, duration_seconds: 900 }]
    renderPage()
    await waitFor(() => expect(queried).toContain('video_watch_daily'))
    expect(screen.queryByTestId('video-watched-badge')).not.toBeInTheDocument()
  })

  it('минут ученику не видно даже у просмотренного видео', async () => {
    watchRows = [{ item_id: 'v1', max_position: 900, duration_seconds: 900 }]
    renderPage()
    await screen.findByTestId('video-watched-badge')
    // Только плеер и отметка: опрос по уроку («· 30 секунд») может выехать рядом
    // и к минутам просмотра отношения не имеет — тест через раз цеплял его.
    expect(screen.getByTestId('topic-player').textContent).not.toMatch(/мин(ут)?\b|секунд/)
  })

  it('у темы без видео плеера нет — ни пустой рамки, ни вкладки «Видео»', async () => {
    materials = []
    renderPage()
    expect(await screen.findByTestId('topic-seg-review')).toBeInTheDocument()
    expect(screen.queryByTestId('topic-player')).toBeNull()
    expect(screen.queryByText('Видеоурок ещё не добавлен')).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Видео' })).toBeNull()
  })

  it('внешняя ссылка, которую не узнали, по-прежнему открывается наружу', async () => {
    materials = [{ ...bunnyVideo, url: 'https://rutube.invalid/video/xyz' }]
    renderPage()
    expect(await screen.findByText('Смотреть видео')).toBeInTheDocument()
    expect(screen.queryByTitle('Видео темы')).not.toBeInTheDocument()
  })
})

describe('видео урока — один плеер (письмо 19.10: вкладка на телефоне перезагружалась)', () => {
  it('ролик в «Теории» не повторяется: рубрике велено скрыть ролик плеера, iframe один', async () => {
    materials = [{ ...bunnyVideo, section: 'theory' } as TopicMaterial]
    renderPage()
    expect(await screen.findAllByTestId('video-facade')).toHaveLength(1)
    expect(await screen.findByTestId('rubric-theory')).toHaveAttribute('data-hide', 'v1')
  })

  it('до нажатия ▶ iframe нет вовсе — только обложка (письмо 27.10)', async () => {
    renderPage()
    expect(await screen.findByTestId('video-facade')).toBeInTheDocument()
    expect(document.querySelector('iframe')).toBeNull()
  })
})

describe('возврат со страницы видео (письмо 27.10, iPhone)', () => {
  it('урок поднимает прокрутку, где нажали ▶, один раз', async () => {
    sessionStorage.setItem(`page-pos:/my-course/${GROUP}/topic/${TOPIC}`, JSON.stringify({ y: 480 }))
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { cb(0); return 0 })
    window.history.replaceState(null, '', `/my-course/${GROUP}/topic/${TOPIC}`)
    renderPage()
    await waitFor(() => expect(scrollTo).toHaveBeenCalledWith(0, 480))
    expect(JSON.parse(sessionStorage.getItem(`page-pos:/my-course/${GROUP}/topic/${TOPIC}`)!).y).toBe(0)
    scrollTo.mockRestore(); raf.mockRestore()
    sessionStorage.clear()
  })
})
