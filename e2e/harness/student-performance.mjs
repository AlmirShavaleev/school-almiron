import { chromium } from '@playwright/test'
import { setTimeout as delay } from 'node:timers/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeHandler, makeSession, SB } from './lib.mjs'
import { baseFixtures, IDS, personas } from './fixtures.mjs'

const CLOUD = 'https://kthfozyfruorwjhvvsbw.supabase.co'
const LEVELS = [1, 5, 10, 20, 30]
const TARGETS = ['http://127.0.0.1:5311', 'http://127.0.0.1:5312']
const targets = process.argv.includes('--current') ? [TARGETS[1]] : TARGETS
const requestedLevel = process.argv.find(arg => arg.startsWith('--level='))?.split('=')[1]
const levels = requestedLevel ? [Number(requestedLevel)] : process.argv.includes('--smoke') ? [1] : LEVELS
if (!levels.every(level => LEVELS.includes(level))) throw new Error('Use --level=1, 5, 10, 20 or 30')
const uiTimeoutMs = Number(process.env.HARNESS_UI_TIMEOUT_MS) || 25_000
const assetsDir = resolve('screenshots/harness/assets')
const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWaUAAAAASUVORK5CYII=', 'base64')

function simulatedLatency(url) {
  if (url.pathname.endsWith('/topic_material_items')) {
    return url.searchParams.get('track') === 'eq.training' ? 51 : 350
  }
  if (url.pathname.endsWith('/topic_homework')) return 93
  if (url.pathname.endsWith('/topic_test_assignments')) return 82
  return 45
}

async function studentJourney(browser, site) {
  if (!TARGETS.includes(site)) throw new Error('Use a local preview')
  const teacher = process.argv.includes('--teacher')
  const mobile = process.argv.includes('--mobile')
  const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1050, height: 850 }, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' })
  const persona = teacher ? personas.ownerTeacher : personas.student
  const fixture = baseFixtures(teacher ? 'ownerTeacher' : 'student')
  if (teacher) fixture.tables.profiles = fixture.tables.profiles.map(row =>
    row.id === persona.user.id ? { ...row, role: 'teacher' } : row)
  fixture.tables.topic_homework_attempts = fixture.tables.topic_homework_attempts.map(row => ({ ...row }))
  fixture.tables.topic_homework_attempt_files = fixture.tables.topic_homework_attempt_files.map(row => ({ ...row }))
  const session = makeSession(persona.user)
  const counts = {}
  const errors = []
  const pageErrors = []
  let step = 'login'
  let mocksSubmitted = 0

  fixture.rpc.rpc_batch = ({ p_calls }) => p_calls.map(({ fn, args }) => {
    const handler = fixture.rpc[fn]
    const result = typeof handler === 'function' ? handler(args) : handler ?? null
    return result instanceof Error ? { status: 400, body: { code: 'P0001' } } : { status: 200, body: result }
  })
  fixture.rpc.topic_homework_submit_attempt = ({ p_attempt_id }) => {
    const attempt = fixture.tables.topic_homework_attempts.find(row => row.id === p_attempt_id)
    if (!attempt || !fixture.tables.topic_homework_attempt_files.some(row => row.attempt_id === attempt.id)) {
      return new Error('Fixture expected a draft with a photo')
    }
    attempt.status = 'submitted'
    mocksSubmitted++
    return null
  }

  const handler = makeHandler({ fixtures: fixture, session, assetsDir, log: () => {} })
  await context.routeWebSocket('**/*', socket => socket.close())
  await context.route('**/*', async (route, request) => {
    const url = new URL(request.url())
    if (url.origin === site) return route.continue()
    if (url.origin !== CLOUD) return route.abort()
    const key = step + ':' + url.pathname.replace(/\/storage\/v1\/object\/.+/, '/storage/v1/object')
    counts[key] = (counts[key] ?? 0) + 1
    await delay(simulatedLatency(url))
    if (url.pathname === '/rest/v1/rpc/my_score_forecast' || url.pathname === '/rest/v1/rpc/my_topic_feedback') {
      return route.fulfill({
        status: 404, json: { code: 'PGRST202', message: 'Missing in the audited schema' },
        headers: { 'access-control-allow-origin': '*' },
      })
    }
    return handler({
      abort: () => route.abort(),
      fulfill: options => route.fulfill({
        ...options, headers: { 'access-control-allow-origin': '*', ...options.headers },
      }),
    }, {
      url: () => SB + url.pathname + url.search,
      method: () => request.method(),
      postData: () => request.postData(),
      headers: () => request.headers(),
    })
  })

  const page = await context.newPage()
  page.on('pageerror', err => pageErrors.push(err.message))
  page.on('response', response => {
    if (new URL(response.url()).origin === CLOUD && response.status() >= 400) {
      errors.push(response.status() + ' ' + new URL(response.url()).pathname)
    }
  })
  page.setDefaultTimeout(uiTimeoutMs)
  const timings = {}
  const course = '/my-course/' + IDS.group
  const topic = n => course + '/topic/' + IDS.topic(n)
  async function navigate(name, path, selector) {
    step = name
    const start = performance.now()
    await page.goto(site + path, { waitUntil: 'domcontentloaded' })
    await page.locator(selector).first().waitFor()
    timings[name] = Math.round(performance.now() - start)
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {})
  }

  try {
    await page.goto(site + '/login', { waitUntil: 'domcontentloaded' })
    await page.locator('input[type=email]').fill(persona.user.email)
    await page.locator('input[type=password]').fill('test-password')
    let start = performance.now()
    await page.getByRole('button', { name: 'Войти', exact: true }).click()
    if (teacher) {
      await page.getByTestId('teacher-home').waitFor()
      timings.login = Math.round(performance.now() - start)
      await navigate('queue', '/homework-queue', '[data-testid=queue-filters]')
      await page.getByTestId('queue-course-filter').waitFor()
      if (pageErrors.length) throw new Error('Page error: ' + pageErrors[0])
      return { timings, counts, errors }
    }
    await page.getByTestId('student-home').waitFor()
    timings.login = Math.round(performance.now() - start)
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {})
    await navigate('home', '/student', '[data-testid=student-home]')
    await navigate('course', course, '[data-testid=course-topics-counter]')
    await navigate('lesson', topic(1), '[data-testid=topic-section-stack]')
    step = 'review'
    await page.getByTestId('topic-seg-review').click()
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {})
    await navigate('homeworkList', '/my-homework', '[data-testid=my-hw-stats]')
    await navigate('homework', topic(4) + '?tab=homework', '[data-testid=hw-start-attempt]')
    step = 'submit'
    start = performance.now()
    await page.getByTestId('hw-start-attempt').click()
    await page.locator('input[type=file]').last().setInputFiles({ name: 'solution.png', mimeType: 'image/png', buffer: photo })
    const submit = page.getByTestId('hw-submit-attempt')
    await Promise.all([
      page.waitForResponse(res => res.url().endsWith('/topic_homework_submit_attempt') && res.ok(), { timeout: uiTimeoutMs }),
      submit.click(),
    ])
    if (mocksSubmitted !== 1) throw new Error('Expected one successful homework submission')
    timings.submit = Math.round(performance.now() - start)
    if (pageErrors.length) throw new Error('Page error: ' + pageErrors[0])
    return { timings, counts, errors }
  } catch (error) {
    const title = await page.locator('main h1').first().textContent({ timeout: 300 }).catch(() => '')
    throw new Error(step + ': ' + title + ' ' + error.message.split('\n')[0] + '; ' + pageErrors.join(', '))
  } finally {
    await context.close()
  }
}

function summarize(results) {
  const percentile = (xs, p) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * p) - 1]
  const first = results[0]
  const timings = Object.fromEntries(Object.keys(first.timings).map(key => {
    const all = results.map(r => r.timings[key])
    return [key, { p50: percentile(all, 0.5), p95: percentile(all, 0.95) }]
  }))
  const average = fn => +(results.reduce((n, r) => n + fn(r), 0) / results.length).toFixed(2)
  const count = (r, step) => Object.entries(r.counts).filter(([key]) => key.startsWith(step + ':')).reduce((n, [, value]) => n + value, 0)
  return {
    timings,
    requestsPerJourney: average(r => Object.values(r.counts).reduce((n, value) => n + value, 0)),
    requestsByScreen: Object.fromEntries(['login','home','course','lesson','review','homeworkList','homework','submit'].map(step => [step, average(r => count(r, step))])),
    lessonHomeworkReads: average(r => r.counts['lesson:/rest/v1/topic_homework'] ?? 0),
    lessonMaterialReads: average(r => r.counts['lesson:/rest/v1/topic_material_items'] ?? 0),
    forecastAndFeedback404s: results.flatMap(r => r.errors).filter(key => key.startsWith('404 ') && /my_score_forecast|my_topic_feedback/.test(key)).length,
    otherErrors: [...new Set(results.flatMap(r => r.errors).filter(key => !/my_score_forecast|my_topic_feedback/.test(key)))],
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const browser = await chromium.launch({ channel: process.env.CHROMIUM_CHANNEL || 'chrome' })
  try {
    for (const level of levels) {
      for (const site of targets) {
        const results = await Promise.allSettled(Array.from({ length: level }, () => studentJourney(browser, site)))
        const successful = results.filter(result => result.status === 'fulfilled').map(result => result.value)
        const failed = results.filter(result => result.status === 'rejected').map(result => result.reason.message)
        process.stdout.write(JSON.stringify({
          site, level, completed: successful.length, failed: [...new Set(failed)],
          ...(successful.length ? summarize(successful) : {}),
        }) + '\n')
        if (failed.length) process.exitCode = 1
      }
    }
  } finally {
    await browser.close()
  }
}