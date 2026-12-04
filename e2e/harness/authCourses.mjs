// HARNESS_PORT=5199 node e2e/harness/authCourses.mjs (with Vite running on that port).
import assert from 'node:assert/strict'
import { chromium, expect } from '@playwright/test'
import { BASE, makeSession, makeHandler } from './lib.mjs'
import { baseFixtures, IDS } from './fixtures.mjs'

const backend = 'https://kthfozyfruorwjhvvsbw.supabase.co'
const storageKey = `sb-${new URL(backend).hostname.split('.')[0]}-auth-token`
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome' })

async function studentScenario({ letter, profileId, studentId, groupId, expired }) {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  try {
    const fx = baseFixtures('student')
    const group = fx.tables.groups.find(row => row.id === groupId)
    const courseTitle = `Личный курс ${letter}`
    const course = { ...group.courses, title: courseTitle }
    const profile = { id: profileId, email: `student-${letter.toLowerCase()}@harness.invalid`, full_name: `Ученик ${letter}`, role: 'student' }
    fx.tables.profiles = [profile]
    fx.tables.students = fx.tables.students.filter(row => row.id === studentId)
    fx.tables.groups = [{ ...group, courses: course }]
    fx.tables.courses = [course]
    fx.tables.group_students = fx.tables.group_students
      .filter(row => row.group_id === groupId && row.student_id === studentId)
      .map(row => ({ ...row, groups: fx.tables.groups[0] }))
    fx.rpc.my_course_access = { has_access: true, demo: false }
    fx.rpc.my_course_demo = { demo: false }
    fx.rpc.student_home_courses = [{ course_id: course.id, topics_done: 0, topics_total: 0, modules: [], continue: null }]
    fx.rpc.rpc_batch = body => body.p_calls.map(call => {
      const single = fx.rpc[call.fn]
      return { status: 200, body: typeof single === 'function' ? single(call.args) : single ?? null }
    })
    const session = makeSession(profile)
    if (expired) await context.addInitScript(({ storageKey, session }) => {
      if (!localStorage.getItem(storageKey)) {
        localStorage.setItem(storageKey, JSON.stringify({
          ...session, access_token: 'expired', refresh_token: 'old-refresh-token',
          expires_at: Math.floor(Date.now() / 1000) - 300,
        }))
      }
    }, { storageKey, session })

    let refreshes = 0
    let logins = 0
    const denied = []
    const handler = makeHandler({ fixtures: fx, session, log: () => {}, backend })
    const privateRpc = new Set(['my_course_demo', 'student_home_courses', 'my_course_assessments', 'my_course_access', 'rpc_batch'])
    await context.route(url => url.origin !== BASE, async (route, request) => {
      const url = new URL(request.url())
      if (url.origin !== backend) return route.abort()
      if (url.pathname === '/auth/v1/token') {
        if (url.searchParams.get('grant_type') === 'refresh_token') {
          refreshes++
          assert.equal(request.postDataJSON().refresh_token, 'old-refresh-token')
        }
        if (url.searchParams.get('grant_type') === 'password') logins++
      }
      const isPrivate = url.pathname === '/rest/v1/profiles'
        || privateRpc.has(url.pathname.split('/').at(-1))
      if (isPrivate && request.headers().authorization !== `Bearer ${session.access_token}`) {
        denied.push(url.pathname)
        return route.fulfill({ json: { code: '42501', message: 'Fixture denied' }, status: 401 })
      }
      return handler(route, request)
    })

    const page = await context.newPage()
    const coursePath = `/my-course/${groupId}`
    await page.goto(BASE + coursePath)
    if (!expired) {
      await expect(page).toHaveURL(/\/login$/)
      await page.locator('input[type="email"]').fill(profile.email)
      await page.locator('input[type="password"]').fill('synthetic-password')
      await page.getByRole('button', { name: 'Войти', exact: true }).click()
      await expect.poll(() => logins).toBe(1)
      await expect(page).not.toHaveURL(/\/login$/)
      await page.goto(BASE + coursePath)
    }
    await expect(page.getByRole('heading', { name: courseTitle, exact: true }).first()).toBeVisible()
    await page.reload()
    await expect(page.getByRole('heading', { name: courseTitle, exact: true }).first()).toBeVisible()
    const cachedSession = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), storageKey)
    assert.equal(cachedSession.access_token, session.access_token)
    assert.equal(cachedSession.refresh_token, session.refresh_token)
    await expect(page.getByText(`Личный курс ${letter === 'A' ? 'B' : 'A'}`, { exact: true })).toHaveCount(0)
    assert.equal(refreshes, expired ? 1 : 0)
    assert.deepEqual(denied, [])
    console.log(`${letter}: курс открывается после ${expired ? 'восстановления токена' : 'логина'} и перезагрузки, ответов 401 нет`)
  } finally {
    await context.close()
  }
}

try {
  await studentScenario({ letter: 'A', profileId: IDS.student, studentId: IDS.studentRow, groupId: IDS.group, expired: true })
  await studentScenario({ letter: 'B', profileId: IDS.profile(0), studentId: IDS.otherStudent(0), groupId: IDS.group2, expired: false })
} finally {
  await browser.close()
}
