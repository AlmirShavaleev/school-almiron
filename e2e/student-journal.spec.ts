/**
 * Teacher and student journal views against a dedicated two-student demo group.
 * Topic homework submission, grading and journal scores are covered by
 * topic-homework-cycle.spec.ts.
 */
import { test, expect, type Page, type BrowserContext } from '@playwright/test'
import { createClient } from '@supabase/supabase-js'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const SUPABASE_URL = 'https://kthfozyfruorwjhvvsbw.supabase.co'
const ANON_KEY = fs.readFileSync(path.resolve('.env'), 'utf8')
  .match(/VITE_SUPABASE_ANON_KEY=(.+)/)![1].trim()

const GROUP_ID = process.env.E2E_JOURNAL_GROUP_ID
const TEACHER_ID = 'c1000001-0000-0000-0000-000000000000'
const STUDENT_A_EMAIL = 'alex@demo.ru'
const STUDENT_A_PASSWORD = 'demo123'
const STUDENT_B_EMAIL = process.env.E2E_OTHER_STUDENT_EMAIL
const STUDENT_B_PASSWORD = process.env.E2E_OTHER_STUDENT_PASSWORD
const LESSON_ID = randomUUID()
const LESSON_TITLE = 'E2E JOURNAL group lesson'
const TEACHER_NOTE = 'E2E private teacher note'

let studentA: { id: string; name: string }
let studentB: { id: string; name: string }
let lessonCreated = false
let teacherCtx: BrowserContext
let studentACtx: BrowserContext
let studentBCtx: BrowserContext
let teacherPage: Page
let studentAPage: Page
let studentBPage: Page

function check(label: string, error: unknown) {
  if (error) throw new Error('Journal fixture failed at ' + label + ': ' + JSON.stringify(error))
}

async function signIn(email: string, password: string) {
  const client = createClient(SUPABASE_URL, ANON_KEY)
  const { data, error } = await client.auth.signInWithPassword({ email, password })
  check('demo login', error)
  if (!data.user) throw new Error('Demo login returned no user')
  return { client, profileId: data.user.id }
}

async function readDemoStudent(email: string, password: string) {
  const { client, profileId } = await signIn(email, password)
  const { data: student, error: studentError } = await client.from('students')
    .select('id').eq('profile_id', profileId).single()
  check('demo student', studentError)
  const { data: profile, error: profileError } = await client.from('profiles')
    .select('full_name, role').eq('id', profileId).single()
  check('demo student profile', profileError)
  if (!student || profile?.role !== 'student' || !profile.full_name) throw new Error('Expected a named demo student')
  return { id: student.id as string, name: profile.full_name as string }
}

async function loginStudent(page: Page, email: string, password: string) {
  await page.goto('/login')
  await page.getByTestId('login-email').fill(email, { timeout: 15_000 })
  await page.getByTestId('login-password').fill(password)
  await page.getByTestId('login-submit').click()
  await page.waitForURL(url => url.pathname !== '/login', { timeout: 30_000 })
}

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser, baseURL }) => {
  if (!GROUP_ID || !STUDENT_B_EMAIL || !STUDENT_B_PASSWORD) {
    throw new Error('Set E2E_JOURNAL_GROUP_ID, E2E_OTHER_STUDENT_EMAIL and E2E_OTHER_STUDENT_PASSWORD for the dedicated journal fixtures')
  }

  const { client } = await signIn('physics@demo.ru', 'demo123')
  studentA = await readDemoStudent(STUDENT_A_EMAIL, STUDENT_A_PASSWORD)
  studentB = await readDemoStudent(STUDENT_B_EMAIL, STUDENT_B_PASSWORD)
  if (studentA.id === studentB.id || studentA.name === studentB.name) throw new Error('Journal tests need two distinct demo students')

  const { data: roster, error: rosterError } = await client.from('group_students')
    .select('student_id').eq('group_id', GROUP_ID)
  check('demo group roster', rosterError)
  if (roster?.length !== 2 || ![studentA.id, studentB.id].every(id => roster.some(row => row.student_id === id))) {
    throw new Error('Journal fixture requires the dedicated demo group with exactly the two expected demo students')
  }

  const day = new Date(Date.now() - 5 * 86400_000).toISOString()
  check('lessons', (await client.from('lessons').insert({
    id: LESSON_ID, group_id: GROUP_ID, teacher_id: TEACHER_ID, title: LESSON_TITLE,
    scheduled_at: day, completed_at: day, duration_minutes: 90, status: 'completed',
    format: 'group', planned_topic: 'E2E: групповой журнал', teacher_notes: TEACHER_NOTE,
  })).error)
  lessonCreated = true

  check('attendance', (await client.from('attendance').insert([
    { lesson_id: LESSON_ID, student_id: studentA.id, status: 'present' },
    { lesson_id: LESSON_ID, student_id: studentB.id, status: 'absent' },
  ])).error)

  teacherCtx = await browser.newContext({ baseURL, storageState: path.resolve('test-results/auth.json') })
  studentACtx = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } })
  studentBCtx = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } })
  teacherPage = await teacherCtx.newPage()
  studentAPage = await studentACtx.newPage()
  studentBPage = await studentBCtx.newPage()
  await Promise.all([
    loginStudent(studentAPage, STUDENT_A_EMAIL, STUDENT_A_PASSWORD),
    loginStudent(studentBPage, STUDENT_B_EMAIL, STUDENT_B_PASSWORD),
  ])
})

test.afterAll(async () => {
  try {
    if (lessonCreated) {
      const { client } = await signIn('physics@demo.ru', 'demo123')
      check('remove test lesson', (await client.from('lessons').delete().eq('id', LESSON_ID)).error)
    }
  } finally {
    await Promise.all([teacherCtx?.close(), studentACtx?.close(), studentBCtx?.close()])
  }
})

function groupLesson(page: Page) {
  return page.getByRole('link', { name: new RegExp(LESSON_TITLE) })
}

test('teacher opens the lesson journal, changes period, and opens the lesson', async () => {
  await teacherPage.goto('/students/' + studentA.id)
  await teacherPage.getByRole('button', { name: 'Журнал ученика' }).click({ timeout: 20_000 })
  await teacherPage.waitForURL('**/students/' + studentA.id + '/journal', { timeout: 15_000 })
  await expect(teacherPage.getByRole('heading', { name: studentA.name, exact: true })).toBeVisible()
  await expect(teacherPage.getByText('Занятий завершено')).toBeVisible()
  await expect(teacherPage.getByText('Домашние задания и тесты')).toBeVisible()
  await expect(groupLesson(teacherPage)).toBeVisible()

  await teacherPage.getByRole('button', { name: 'Всё время', exact: true }).click()
  await expect(groupLesson(teacherPage)).toBeVisible()
  await groupLesson(teacherPage).click()
  await teacherPage.waitForURL('**/lessons/' + LESSON_ID, { timeout: 15_000 })
  await expect(teacherPage.getByText('E2E: групповой журнал', { exact: true }).first()).toBeVisible()
  await teacherPage.goBack()
  await expect(groupLesson(teacherPage)).toBeVisible()
})

test('teacher sees independent attendance for both students in the same lesson', async () => {
  const journal = (id: string) => '/students/' + id + '/journal'
  const attendance = async (label: string) => {
    const match = (await teacherPage.getByText(label, { exact: false }).first().innerText()).match(/\d+/)
    return Number(match?.[0] ?? '0')
  }

  await teacherPage.goto(journal(studentA.id))
  await expect(groupLesson(teacherPage)).toBeVisible()
  expect(await attendance('Присутствовал:')).toBeGreaterThan(0)

  await teacherPage.goto(journal(studentB.id))
  await expect(teacherPage.getByRole('heading', { name: studentB.name, exact: true })).toBeVisible()
  await expect(groupLesson(teacherPage)).toBeVisible()
  expect(await attendance('Отсутствовал:')).toBeGreaterThan(0)
  expect(await attendance('Присутствовал:')).toBe(0)
  await expect(teacherPage.getByText(studentA.name, { exact: true })).toHaveCount(0)
})

test('student A sees the lesson and course work in their own journal', async () => {
  await studentAPage.goto('/my-journal')
  await expect(studentAPage.getByRole('heading', { name: 'Журнал занятий и заданий' })).toBeVisible()
  await expect(groupLesson(studentAPage)).toBeVisible()
  await expect(studentAPage.getByText('Домашние задания и тесты')).toBeVisible()
  await studentAPage.getByRole('button', { name: 'Всё время', exact: true }).click()
  await groupLesson(studentAPage).click()
  await studentAPage.waitForURL('**/lessons/' + LESSON_ID, { timeout: 15_000 })
  await studentAPage.goBack()
  await expect(groupLesson(studentAPage)).toBeVisible()
})

test('student journal RPC responses omit teacher notes and other student records', async () => {
  const rpc = 'get_student_journal'
  const callsIn = (request: { postDataJSON(): { p_calls?: { fn: string }[] } }) =>
    request.postDataJSON()?.p_calls ?? []
  const journal = studentAPage.waitForResponse(response => {
    const endpoint = new URL(response.url()).pathname
    return response.ok() && (
      endpoint.endsWith('/rpc/' + rpc) ||
      (endpoint.endsWith('/rpc/rpc_batch') && callsIn(response.request()).some(call => call.fn === rpc))
    )
  }, { timeout: 20_000 })
  await studentAPage.goto('/my-journal')
  const response = await journal
  const body = await response.text()
  expect(body).toContain(LESSON_ID)
  for (const hidden of ['teacher_notes', TEACHER_NOTE, 'answer_html', 'solution_html', studentB.id, studentB.name]) {
    expect(body).not.toContain(hidden)
  }
})

test('student B sees their absence and no record for student A', async () => {
  await studentBPage.goto('/my-journal')
  await expect(studentBPage.getByRole('heading', { name: studentB.name, exact: true })).toBeVisible()
  await expect(groupLesson(studentBPage)).toBeVisible()
  await expect(studentBPage.getByText('Отсутствовал:', { exact: false }).first()).toContainText('1')
  await expect(studentBPage.getByText(studentA.name, { exact: true })).toHaveCount(0)
})
