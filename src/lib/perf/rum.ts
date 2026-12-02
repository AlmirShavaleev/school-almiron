/**
 * §291 «Скорость у ученика» — свой RUM, без внешних SDK.
 *
 * Что пишем (и ничего больше — ни тел, ни фильтров, ни id):
 *   route — сколько ждали вкладку: от смены маршрута до «запросы страницы
 *           завершились и 300 мс тишины». Метка — путь с id → `:id`;
 *   api   — запрос к Supabase: «МЕТОД /rest/v1/<таблица>», «POST /rest/v1/rpc/<функция>»,
 *           «… /storage/v1/object», «POST /functions/v1/<функция>», статус, мс;
 *   nav   — первая загрузка: ttfb, dcl, lcp; с 21.10 (письмо
 *           ЛК_СРОЧНО_урок_перезагрузка_НЕ_исправлено.md) ещё диагностика —
 *           `type <navigate|reload|back_forward|prerender> <путь>` (как открыли
 *           страницу), `reload <причина> <путь>` (перед программной перезагрузкой),
 *           а также ошибки загрузки без текста исключения и личных данных.
 * Для обычных замеров профиль и роль добавляет сервер (`perf_ingest`). Отправка
 * пачкой раз в 30 с и при уходе со страницы; любые ошибки — молча: RUM не
 * должен мешать ученику.
 */

import { BUILD_ID } from '@/lib/buildVersion'
import { classifyChunkFailure, safeAssetResource } from '@/lib/lazyPage'

export type PerfKind = 'route' | 'api' | 'nav'
export interface PerfEvent {
  k: PerfKind
  l: string
  ms: number
  s?: number
  d: 'mobile' | 'desktop'
  build_id?: string
  resource_url?: string
  error_type?: 'chunk_js' | 'chunk_css' | 'runtime'
  client_ms?: number
  tab_id?: string
}

const MAX_QUEUE = 1000
const BATCH = 200
const QUIET_MS = 300
const STORAGE_CEILING_MS = 600_000

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

export function deviceClass(ua: string = typeof navigator !== 'undefined' ? navigator.userAgent : ''): 'mobile' | 'desktop' {
  return /Mobi|Android|iPhone|iPad|iPod/i.test(ua) ? 'mobile' : 'desktop'
}

/** Расширение файла для телеметрии (`file-open:pdf`): буквы/цифры, иначе `other`. */
export function fileExtLabel(url: string): string {
  const name = url.split('?')[0].split('#')[0].split('/').pop() ?? ''
  const ext = name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : ''
  return /^[a-z0-9]{1,5}$/.test(ext) ? ext : 'other'
}

/** Путь вкладки без id: uuid и числа → `:id`, хвостовой «/» убран. */
export function routeLabel(pathname: string): string {
  const p = pathname.split(/[?#]/, 1)[0]
    .replace(/^\/(join|jt)\/[^/]+(?:\/.*)?$/, '/$1/:id')
    .replace(UUID_RE, ':id')
    .split('/')
    .map((seg) => (/^\d+$/.test(seg) ? ':id' : seg))
    .join('/')
    .replace(/\/+$/, '')
  return (p || '/').slice(0, 120)
}

/**
 * Метка запроса к Supabase или null (не Supabase / сам RUM). Только путь до
 * имени таблицы/функции; query-строка (фильтры с id) отбрасывается.
 */
export function apiLabel(url: string, method: string = 'GET'): string | null {
  let path: string
  try {
    path = new URL(url, 'http://x').pathname
  } catch {
    return null
  }
  const m = method.toUpperCase()
  let label: string | null = null
  let r: RegExpMatchArray | null
  if ((r = path.match(/^\/rest\/v1\/rpc\/([\w-]+)/))) label = `/rest/v1/rpc/${r[1]}`
  else if ((r = path.match(/^\/rest\/v1\/([\w-]+)/))) label = `/rest/v1/${r[1]}`
  else if ((r = path.match(/^\/functions\/v1\/([\w-]+)/))) label = `/functions/v1/${r[1]}`
  else if ((r = path.match(/^\/storage\/v1\/(object\/sign|object\/public|object|bucket)/))) label = `/storage/v1/${r[1]}`
  else if ((r = path.match(/^\/auth\/v1\/(\w+)/))) label = `/auth/v1/${r[1]}`
  if (!label || label === '/rest/v1/rpc/perf_ingest') return null
  return `${m} ${label}`.slice(0, 120)
}

// ── очередь ────────────────────────────────────────────────────────────────

const queue: PerfEvent[] = []
let sampled = true
const device = deviceClass()

export function record(k: PerfKind, l: string, ms: number, s?: number): void {
  if (!sampled || !l || !Number.isFinite(ms) || ms < 0) return
  if (queue.length >= MAX_QUEUE) queue.shift()
  queue.push(s == null ? { k, l, ms: Math.round(ms), d: device } : { k, l, ms: Math.round(ms), s, d: device })
}

/** Для тестов и отправки: забрать до `n` событий из очереди. */
export function takeBatch(n: number = BATCH): PerfEvent[] {
  return queue.splice(0, n)
}

export function queueSize(): number {
  return queue.length
}

// ── запросы к Supabase и «вкладка готова» ──────────────────────────────────

let routeStart: number | null = null
let routeLabelNow = ''
let lastEnd = 0
let inflight = 0
let sawRequest = false
let routeGeneration = 0
let visibilityGeneration = 0
let quietTimer: ReturnType<typeof setTimeout> | null = null

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

function observable() {
  return document.visibilityState !== 'hidden' && navigator.onLine !== false
}

export function timingStart() {
  return { at: now(), generation: visibilityGeneration, visible: observable() }
}

function recordDuration(kind: PerfKind, label: string, duration: number, status?: number) {
  if (Math.round(duration) > 0 && duration < STORAGE_CEILING_MS) record(kind, label, duration, status)
}

function interruptTiming() {
  visibilityGeneration++
  routeGeneration++
  routeStart = null
  inflight = 0
  if (quietTimer) clearTimeout(quietTimer)
}

function scheduleRouteDone() {
  if (routeStart == null) return
  if (quietTimer) clearTimeout(quietTimer)
  quietTimer = setTimeout(() => {
    quietTimer = null
    if (routeStart == null || inflight > 0) return
    if (observable()) recordDuration('route', routeLabelNow, (sawRequest ? lastEnd : now()) - routeStart)
    routeStart = null
  }, QUIET_MS)
}

export function routeChanged(pathname: string): void {
  routeGeneration++
  inflight = 0
  routeStart = observable() ? now() : null
  routeLabelNow = routeLabel(pathname)
  sawRequest = false
  scheduleRouteDone()
  markAlive()
}

export function noteScreenReady(screen: 'home' | 'course' | 'lesson', start: ReturnType<typeof timingStart>): void {
  if (start.visible && observable() && start.generation === visibilityGeneration)
    recordDuration('nav', `ready ${screen}`, now() - start.at)
}

export function timedFetch(base: typeof fetch): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')
    const label = apiLabel(url, method)
    if (!label) return base(input, init)
    const start = timingStart()
    const generation = routeGeneration
    inflight++
    if (routeStart != null) sawRequest = true
    let status = 0
    let aborted = false
    try {
      const res = await base(input, init)
      status = res.status
      return res
    } catch (err) {
      aborted = (err as { name?: string } | null)?.name === 'AbortError'
      throw err
    } finally {
      const end = now()
      if (start.visible && observable() && start.generation === visibilityGeneration && !aborted)
        record('api', label, end - start.at, status)
      if (generation === routeGeneration) {
        inflight--
        lastEnd = end
        if (aborted || !status) routeStart = null
        if (inflight === 0) scheduleRouteDone()
      }
    }
  }
}

// ── диагностика перезагрузок и ошибок (21.10) ────────────────────────────────

const PENDING_KEY = 'rum:pending:v2'
const DIAGNOSTICS_KEY = 'rum:diagnostics'
const TAB_KEY = 'rum:tab'
const MAX_ERRORS = 20
const errorsThisPage = new Set<string>()
let tabId: string | undefined
let diagnostics: PerfEvent[] | undefined
let diagnosticsInFlight = false
let activeTransport: RumTransport | null = null

function keepPending(events: PerfEvent[]): void {
  try {
    const raw = localStorage.getItem(PENDING_KEY)
    const prev = raw ? JSON.parse(raw) : []
    localStorage.setItem(PENDING_KEY, JSON.stringify([...(Array.isArray(prev) ? prev : []), ...events].slice(-50)))
  } catch { /* RUM молчит */ }
}

/**
 * Важное событие, которое обязано пережить смерть вкладки: сначала в
 * localStorage, потом сразу keepalive-запросом. Нет входа или запрос не ушёл —
 * событие лежит и уйдёт при ближайшей возможности (`sendPending`) или при
 * следующем старте страницы. Письма 21.10 (перезагрузки) и 27.10 (iPhone:
 * `play` шёл обычной пачкой раз в 30 с и умирал вместе со страницей).
 */
// Защита от штормов (письмо 28.10: 950 `play-ready` за 3 с): одинаковое важное
// событие — один раз за загрузку, всего — не больше MAX_URGENT.
const MAX_URGENT = 20
const urgentSeen = new Set<string>()

function noteUrgent(label: string, ms: number = 0): void {
  const l = label.slice(0, 120)
  if (urgentSeen.has(l) || urgentSeen.size >= MAX_URGENT) return
  urgentSeen.add(l)
  try {
    keepPending([{ k: 'nav', l, ms: Math.round(ms), d: device }])
    sendPending()
  } catch { /* RUM молчит */ }
}

/** Отправить отложенные важные события, если есть вход. */
function sendPending(): void {
  if (!activeTransport?.signedIn()) return
  try {
    const raw = localStorage.getItem(PENDING_KEY)
    const list = raw ? JSON.parse(raw) : []
    localStorage.removeItem(PENDING_KEY)
    if (Array.isArray(list) && list.length) activeTransport.sendOnExit(list.slice(-50))
  } catch { /* RUM молчит */ }
  sendDiagnostics()
}

function readDiagnostics(): PerfEvent[] {
  if (!diagnostics) {
    diagnostics = []
    try {
      const saved = JSON.parse(sessionStorage.getItem(DIAGNOSTICS_KEY) ?? '[]')
      if (Array.isArray(saved)) diagnostics = saved.slice(-MAX_ERRORS)
    } catch { /* Storage can be unavailable. */ }
  }
  return diagnostics
}

function persistDiagnostics() {
  try { sessionStorage.setItem(DIAGNOSTICS_KEY, JSON.stringify(readDiagnostics())) } catch { /* best effort */ }
}

function sendDiagnostics() {
  if (!activeTransport?.signedIn() || diagnosticsInFlight || !navigator.onLine) return
  const batch = readDiagnostics().slice()
  if (!batch.length) return
  diagnosticsInFlight = true
  try {
    void Promise.resolve(activeTransport.sendOnExit(batch)).then(sent => {
      if (sent === false) return
      diagnostics = readDiagnostics().filter(event => !batch.includes(event))
      persistDiagnostics()
    }).catch(() => {}).finally(() => { diagnosticsInFlight = false })
  } catch { diagnosticsInFlight = false }
}

/** Перед любой программной перезагрузкой: причина — важным событием. */
export function noteReload(reason: string): void {
  noteUrgent(`reload ${reason} ${typeof location !== 'undefined' ? routeLabel(location.pathname) : ''}`)
}

/**
 * Шаги запуска видео — важными событиями, чтобы было видно, на каком шаге
 * умирает вкладка: `play` (нажали ▶), `play-load` (iframe загрузился),
 * `play-ready` (плеер ответил `ready`).
 */
export function noteUrgentNav(kind: string, path: string = typeof location !== 'undefined' ? location.pathname : ''): void {
  noteUrgent(`${kind} ${routeLabel(path)}`)
}

/**
 * Событие навигации без длительности: `play` (создан плеер видео), `hide`
 * (вкладка ушла в фон), `restore` (после выгрузки вкладки восстановили раздел
 * и прокрутку), `crash` (прошлую загрузку убили — см. ALIVE_KEY). Письма 27.10
 * про телефон: так видно, после чего вкладку убивает браузер.
 */
export function noteNav(kind: string, path: string = typeof location !== 'undefined' ? location.pathname : ''): void {
  record('nav', `${kind} ${routeLabel(path)}`.slice(0, 120), 0)
}

/**
 * «Сессия жива»: при старте страницы пишем маршрут, на `pagehide` снимаем.
 * Осталась отметка с прошлого раза — страницу убили, не дав ей закрыться.
 * Эти две отметки храним в sessionStorage текущей вкладки: localStorage общий
 * для всех вкладок сайта и давал ложные crash при параллельной работе.
 *
 * С 15.11 два случая различаются (у 16 из 17 учеников с телефона 14.11 был
 * `crash`, и по одному слову нельзя было понять, где беда):
 *   `evicted <маршрут>` — вкладку убили, пока она была в фоне (ученик ушёл в
 *       калькулятор/Telegram/PDF в соседней вкладке, телефон забрал память).
 *       Рядом три числа в поле ms: `evicted-away-s` — сколько секунд вкладка
 *       пробыла в фоне до возврата (верхняя граница: когда именно убили,
 *       не видно); `evicted-dom` — элементов на странице в момент ухода;
 *       `evicted-media` — картинок + canvas + iframe в момент ухода.
 *       Вытеснили через 10 с с лёгкой страницы — повод смотреть на соседа
 *       (PDF во второй вкладке); через полчаса — обычная жизнь телефона.
 *   `crash <маршрут>` — убили, пока ученик смотрел на страницу: это уже
 *       наша тяжесть или падение браузера.
 */
const ALIVE_KEY = 'rum:alive'
const HIDDEN_KEY = 'rum:hidden'

interface HiddenMark { at: number; dom: number; media: number }

// Один раз на загрузку документа: повторный `startRum` (StrictMode в деве,
// перемонтирование трекера) видел бы свою же отметку и сообщал ложный `crash`.
let crashChecked = false

function checkCrash(): void {
  if (crashChecked) return
  crashChecked = true
  try {
    const previousPath = sessionStorage.getItem(ALIVE_KEY)
    const prev = previousPath ? routeLabel(previousPath) : null
    const hidden = readHidden()
    sessionStorage.removeItem(HIDDEN_KEY)
    // Важным событием: вкладка, которую убили раз, часто убивают и второй —
    // раньше, чем уйдёт обычная пачка.
    if (prev && hidden) {
      noteUrgent(`evicted ${prev}`)
      noteUrgent(`evicted-away-s ${prev}`, Math.max(0, Math.round((Date.now() - hidden.at) / 1000)))
      noteUrgent(`evicted-dom ${prev}`, hidden.dom)
      noteUrgent(`evicted-media ${prev}`, hidden.media)
    } else if (prev) {
      noteUrgent(`crash ${prev}`)
    }
  } catch { /* RUM молчит */ }
  markOpen()
}

function readHidden(): HiddenMark | null {
  try {
    const raw = sessionStorage.getItem(HIDDEN_KEY)
    if (!raw) return null
    const v = JSON.parse(raw) as Partial<HiddenMark>
    if (typeof v?.at !== 'number' || !Number.isFinite(v.at)) return null
    return { at: v.at, dom: Number(v.dom) || 0, media: Number(v.media) || 0 }
  } catch { return null }
}

/** Ушли в фон: запомнить когда и насколько тяжёлой была страница. */
function markHidden(): void {
  try {
    if (!sessionStorage.getItem(ALIVE_KEY)) return
    const mark: HiddenMark = {
      at: Date.now(),
      dom: document.getElementsByTagName('*').length,
      media: document.images.length
        + document.getElementsByTagName('canvas').length
        + document.getElementsByTagName('iframe').length,
    }
    sessionStorage.setItem(HIDDEN_KEY, JSON.stringify(mark))
  } catch { /* RUM молчит */ }
}

/** Вернулись на живую вкладку — она не умирала. */
function markVisible(): void {
  try { sessionStorage.removeItem(HIDDEN_KEY) } catch { /* RUM молчит */ }
}

function markOpen(): void {
  try { sessionStorage.setItem(ALIVE_KEY, routeLabel(location.pathname)) } catch { /* RUM молчит */ }
}

function markClosed(): void {
  try { sessionStorage.removeItem(ALIVE_KEY); sessionStorage.removeItem(HIDDEN_KEY) } catch { /* RUM молчит */ }
}

/** Маршрут сменился внутри приложения — отметка жизни на новом маршруте. */
function markAlive(): void {
  try { if (sessionStorage.getItem(ALIVE_KEY)) sessionStorage.setItem(ALIVE_KEY, routeLabel(location.pathname)) } catch { /* RUM молчит */ }
}

function diagnosticTabId(): string | undefined {
  if (tabId) return tabId
  try { tabId = sessionStorage.getItem(TAB_KEY) ?? undefined } catch { /* best effort */ }
  if (!tabId) {
    tabId = globalThis.crypto?.randomUUID?.()
    try { if (tabId) sessionStorage.setItem(TAB_KEY, tabId) } catch { /* this document still has an ID */ }
  }
  return tabId
}

/** Collect a same-origin failed dependency when the browser exposes its HTTP status. */
function failedAsset(resource: string | null) {
  const entries = performance.getEntriesByType?.('resource') ?? []
  const failed = new Map<string, { status: number; ms: number }>()
  for (const raw of entries) {
    const entry = raw as PerformanceResourceTiming & { responseStatus?: number }
    if (!entry.responseStatus || entry.responseStatus < 400 || now() - entry.responseEnd > 3_000) continue
    const path = safeAssetResource(entry.name)
    if (path) failed.set(path, { status: entry.responseStatus, ms: Math.round(entry.duration) })
  }
  const selected = resource && failed.has(resource) ? resource
    : failed.size === 1 ? failed.keys().next().value as string : resource
  return { resource: selected, result: selected ? failed.get(selected) : undefined }
}

export function noteError(error: unknown): void {
  try {
    const failure = classifyChunkFailure(error)
    if (!sampled && !failure) return
    const asset = failure ? failedAsset(failure.resource) : null
    const resource = asset?.resource
    const type = resource ? (resource.endsWith('.css') ? 'chunk_css' : 'chunk_js') : failure?.type ?? 'runtime'
    const key = `${type}:${resource ?? ''}`
    if (errorsThisPage.size >= MAX_ERRORS || errorsThisPage.has(key)) return
    errorsThisPage.add(key)
    const id = diagnosticTabId()
    if (!id) return
    const list = readDiagnostics()
    list.push({
      k: 'nav', l: failure ? 'error asset' : 'error runtime', d: device,
      ms: asset?.result?.ms ?? 0, s: asset?.result?.status,
      build_id: BUILD_ID, resource_url: resource ?? undefined,
      error_type: type, client_ms: Date.now(), tab_id: id,
    })
    if (list.length > MAX_ERRORS) list.shift()
    persistDiagnostics()
    sendDiagnostics()
  } catch { /* RUM must leave recovery available. */ }
}

// ── отправка ───────────────────────────────────────────────────────────────

export interface RumTransport {
  /** Обычная отправка (RPC perf_ingest). Ошибки глотаются вызывающим. */
  send: (events: PerfEvent[]) => Promise<unknown>
  /** При уходе со страницы: keepalive-запрос (переживает закрытие вкладки). */
  sendOnExit: (events: PerfEvent[]) => void | Promise<boolean>
  /** Есть ли вход: без него не шлём (сервер всё равно вернёт 0). */
  signedIn: () => boolean
}

let started = false

/**
 * Уход в фон чаще, чем раз в эту паузу, пачку не шлёт (15.11, утро 14.11:
 * телефон ученика при каждом переключении на калькулятор/Telegram отправлял
 * `perf_ingest` — по 2–3 запроса за несколько секунд; под нагрузкой это был
 * самый дорогой по суммарному времени вызов школы). Закрытие страницы
 * (`pagehide`) шлёт всегда.
 */
export const MIN_HIDE_FLUSH_GAP_MS = 60_000

export function startRum(
  t: RumTransport,
  opts: { sampleRate?: number; intervalMs?: number; minHideFlushGapMs?: number } = {},
): () => void {
  if (started || typeof window === 'undefined') return () => {}
  started = true
  sampled = Math.random() < (opts.sampleRate ?? 1)
  let lastSentAt = 0
  const minHideGap = opts.minHideFlushGapMs ?? MIN_HIDE_FLUSH_GAP_MS
  activeTransport = t
  // Важные события прошлой страницы, которые не успели уйти (21.10, 27.10),
  // лежат в localStorage до первой отправки — `sendPending`, не в общей пачке:
  // вкладку, которую убили раз, часто убивают и второй.
  const onError = (e: ErrorEvent) => noteError(e.error ?? e.message)
  const onRejection = (e: PromiseRejectionEvent) => noteError(e.reason)
  const onPreloadError = (event: Event) => noteError((event as Event & { payload?: unknown }).payload)
  window.addEventListener('error', onError)
  window.addEventListener('unhandledrejection', onRejection)
  window.addEventListener('vite:preloadError', onPreloadError)
  window.addEventListener('online', sendPending)

  const flush = () => {
    sendPending()
    if (!t.signedIn() || queue.length === 0) return
    const batch = takeBatch()
    lastSentAt = Date.now()
    t.send(batch).catch(() => { /* RUM молчит */ })
  }
  const flushOnExit = () => {
    sendPending()
    if (!t.signedIn() || queue.length === 0) return
    try {
      lastSentAt = Date.now()
      t.sendOnExit(takeBatch())
    } catch {
      /* RUM молчит */
    }
  }
  const onVisibility = () => {
    if (document.visibilityState !== 'hidden') { markVisible(); return }
    interruptTiming()
    markHidden()
    noteNav('hide')
    // Частые уходы в фон копят события до обычной пачки, а не шлют каждый раз.
    if (Date.now() - lastSentAt >= minHideGap) flushOnExit()
  }
  const onPageHide = () => { interruptTiming(); markClosed(); flushOnExit() }
  // Вернулись из bfcache — страница та же и живая: отметку ставим заново.
  const onPageShow = (e: PageTransitionEvent) => { if (e.persisted) markOpen() }
  checkCrash()

  const timer = setInterval(flush, opts.intervalMs ?? 30_000)
  // Сессия supabase-js поднимается асинхронно: важные события старта
  // (`crash`) уходят, как только появился вход, а не через 30 с.
  const pendingTimers = [1500, 5000].map(ms => setTimeout(sendPending, ms))
  recordNavigationTiming()
  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('offline', interruptTiming)
  window.addEventListener('pagehide', onPageHide)
  window.addEventListener('pageshow', onPageShow)

  return () => {
    clearInterval(timer)
    pendingTimers.forEach(clearTimeout)
    document.removeEventListener('visibilitychange', onVisibility)
    window.removeEventListener('offline', interruptTiming)
    window.removeEventListener('pagehide', onPageHide)
    window.removeEventListener('pageshow', onPageShow)
    window.removeEventListener('error', onError)
    window.removeEventListener('unhandledrejection', onRejection)
    window.removeEventListener('vite:preloadError', onPreloadError)
    window.removeEventListener('online', sendPending)
    activeTransport = null
    started = false
  }
}

let navigationTimingRecorded = false

/** Метрики исходного документа. Восстановление из BFCache не создаёт новый замер. */
export function recordNavigationTiming(): void {
  if (navigationTimingRecorded) return
  navigationTimingRecorded = true
  try {
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
    const label = routeLabel(nav?.name ? new URL(nav.name, location.href).pathname : location.pathname)
    if (nav) {
      // Как открыли страницу: navigate / reload (F5 или программно) / back_forward.
      record('nav', `type ${nav.type || 'unknown'} ${label}`, nav.domContentLoadedEventEnd > 0 ? nav.domContentLoadedEventEnd : 0)
      if (nav.responseStart > 0) record('nav', `ttfb ${label}`, nav.responseStart)
      const dcl = () => {
        if (nav.domContentLoadedEventEnd > 0) record('nav', `dcl ${label}`, nav.domContentLoadedEventEnd)
      }
      if (nav.domContentLoadedEventEnd > 0) dcl()
      else window.addEventListener('DOMContentLoaded', () => setTimeout(dcl, 0), { once: true })
    }
    if (document.visibilityState === 'visible'
        && typeof PerformanceObserver !== 'undefined'
        && PerformanceObserver.supportedEntryTypes?.includes('largest-contentful-paint')) {
      let lcp = 0
      const collect = (entries: PerformanceEntry[]) => {
        for (const e of entries) lcp = Math.max(lcp, e.startTime)
      }
      const po = new PerformanceObserver((list) => collect(list.getEntries()))
      po.observe({ type: 'largest-contentful-paint', buffered: true })
      const done = () => {
        collect(po.takeRecords())
        po.disconnect()
        window.removeEventListener('pointerdown', done, true)
        window.removeEventListener('keydown', done, true)
        window.removeEventListener('pagehide', done)
        document.removeEventListener('visibilitychange', onVisibility)
        if (lcp > 0) record('nav', `lcp ${label}`, lcp)
      }
      const onVisibility = () => {
        if (document.visibilityState === 'hidden') done()
      }
      // LCP окончательный после первого взаимодействия или ухода
      addEventListener('pointerdown', done, { once: true, capture: true })
      addEventListener('keydown', done, { once: true, capture: true })
      window.addEventListener('pagehide', done, { once: true })
      document.addEventListener('visibilitychange', onVisibility)
    }
  } catch {
    /* RUM молчит */
  }
}

/** Только для тестов: сбросить состояние модуля. */
export function __resetRumForTests(): void {
  queue.length = 0
  errorsThisPage.clear()
  diagnostics = undefined
  diagnosticsInFlight = false
  tabId = undefined
  activeTransport = null
  inflight = 0
  routeStart = null
  sawRequest = false
  lastEnd = 0
  if (quietTimer) clearTimeout(quietTimer)
  quietTimer = null
  sampled = true
  started = false
  crashChecked = false
  navigationTimingRecorded = false
  urgentSeen.clear()
  try {
    for (const key of [ALIVE_KEY, HIDDEN_KEY, DIAGNOSTICS_KEY, TAB_KEY]) sessionStorage.removeItem(key)
  } catch { /* нет хранилища */ }
}
