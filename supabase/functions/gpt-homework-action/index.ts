import { createClient } from 'jsr:@supabase/supabase-js@2'
import {
  createActionHandler, effectiveStatus, UUID,
  type ActionServices, type CheckJob, type HomeworkAttempt,
} from './handler.ts'

const projectUrl = Deno.env.get('SUPABASE_URL') ?? ''
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
const workerSecret = Deno.env.get('CRON_SECRET') ?? ''
const actionToken = Deno.env.get('ALMIRON_GPT_ACTION_TOKEN') ?? ''
const reviewerId = Deno.env.get('ALMIRON_GPT_REVIEWER_ID') ?? ''
const courseIds = (Deno.env.get('ALMIRON_GPT_COURSE_IDS') ?? '').split(',').map(id => id.trim()).filter(Boolean)
const runtime = (globalThis as typeof globalThis & {
  EdgeRuntime?: { waitUntil: (task: Promise<unknown>) => void }
}).EdgeRuntime

const ATTEMPT_SELECT = 'id,submitted_at,homework:topic_homework!inner(topic:topics!inner(title,module:modules!inner(course_id,course:courses!inner(title))))'
const JOB_SELECT = 'id,attempt_id,status,created_at,started_at,summary,suggested_score,confidence,readable,tasks'

type AttemptRow = {
  id: string
  submitted_at: string | null
  homework: { topic: { title: string; module: { course_id: string; course: { title: string } } } }
}

function publicAttempt(row: AttemptRow): HomeworkAttempt {
  return {
    attempt_id: row.id,
    submitted_at: row.submitted_at,
    topic: row.homework.topic.title,
    course: row.homework.topic.module.course.title,
  }
}

function isInCourseScope(row: AttemptRow) {
  return courseIds.includes(row.homework.topic.module.course_id)
}

function configure() {
  if (!projectUrl || !serviceKey || !workerSecret || !runtime
    || !/^[a-f0-9]{64}$/i.test(actionToken) || !UUID.test(reviewerId)
    || courseIds.length < 1 || !courseIds.every(id => UUID.test(id))) return null

  const admin = createClient(projectUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const scopedAttempts = () => admin.from('topic_homework_attempts')
    .select(ATTEMPT_SELECT)
    .in('homework.topic.module.course_id', courseIds)
    .not('submitted_at', 'is', null)

  async function lastJob(attemptId: string, activeOnly = false) {
    let query = admin.from('topic_homework_ai_jobs').select(JOB_SELECT).eq('attempt_id', attemptId)
    if (activeOnly) query = query.in('status', ['pending', 'processing'])
    const { data, error } = await query.order('created_at', { ascending: false }).limit(1).maybeSingle()
    if (error) throw error
    return data as CheckJob | null
  }

  async function dispatch(job: CheckJob) {
    try {
      const response = await fetch(`${projectUrl.replace(/\/$/, '')}/functions/v1/check-homework-ai`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${serviceKey}`,
          'X-Cron-Secret': workerSecret,
        },
        body: JSON.stringify({ queue_recheck: true, job_id: job.id, attempt_id: job.attempt_id }),
      })
      const body = await response.json().catch(() => null)
      if (!response.ok || !body || body.error) throw new Error('Worker did not finish the check')
    } catch {
      // Обработчик проверки сам записывает свои ошибки. Здесь закрываем
      // заявку, которую воркер ещё не успел забрать.
      await admin.from('topic_homework_ai_jobs').update({
        status: 'failed',
        last_error: 'Не удалось передать проверку в обработчик GPT Action.',
        completed_at: new Date().toISOString(),
      }).eq('id', job.id).eq('status', 'pending')
    }
  }

  const services: ActionServices = {
    async checkReviewer() {
      const { data, error } = await admin.from('profiles').select('role').eq('id', reviewerId).maybeSingle()
      if (error) throw error
      return data?.role === 'admin' || data?.role === 'owner'
    },

    async listAttempts({ course, topic, limit }) {
      let query = scopedAttempts().eq('status', 'submitted')
      if (topic) query = query.ilike('homework.topic.title', `%${topic}%`)
      if (course) query = query.ilike('homework.topic.module.course.title', `%${course}%`)
      const { data, error } = await query.order('submitted_at', { ascending: false })
        .order('id', { ascending: false }).limit(limit)
      if (error) throw error
      return ((data ?? []) as unknown as AttemptRow[]).filter(isInCourseScope).map(publicAttempt)
    },

    async findAttempt(attemptId, onlySubmitted) {
      let query = scopedAttempts().eq('id', attemptId)
      if (onlySubmitted) query = query.eq('status', 'submitted')
      const { data, error } = await query.maybeSingle()
      if (error) throw error
      const row = data as unknown as AttemptRow | null
      return row && isInCourseScope(row) ? publicAttempt(row) : null
    },

    async findJob(jobId) {
      const { data, error } = await admin.from('topic_homework_ai_jobs')
        .select(JOB_SELECT).eq('id', jobId).maybeSingle()
      if (error) throw error
      return data as CheckJob | null
    },

    async createJob(attemptId) {
      const active = await lastJob(attemptId, true)
      if (active && effectiveStatus(active) !== 'failed') return { job: active, start: false }
      if (active) {
        const { error } = await admin.from('topic_homework_ai_jobs').update({
          status: 'failed',
          last_error: 'Истекло время ожидания проверки.',
          completed_at: new Date().toISOString(),
        }).eq('id', active.id).eq('status', active.status)
        if (error) throw error
      }

      const last = await lastJob(attemptId)
      if (last && effectiveStatus(last) !== 'failed') return { job: last, start: false }

      const { data, error } = await admin.from('topic_homework_ai_jobs')
        .insert({ attempt_id: attemptId, requested_by: reviewerId, status: 'pending' })
        .select(JOB_SELECT).single()
      if (error?.code === '23505') {
        const concurrent = await lastJob(attemptId, true)
        if (concurrent) return { job: concurrent, start: false }
      }
      if (error || !data) throw error ?? new Error('Check job not created')
      return { job: data as CheckJob, start: true }
    },

    startJob(job) { runtime!.waitUntil(dispatch(job)) },
  }
  return createActionHandler(actionToken, services)
}

const handler = configure()
Deno.serve(handler ?? (() => Response.json(
  { error: 'GPT Action не настроен' }, { status: 503, headers: { 'Cache-Control': 'no-store' } },
)))
