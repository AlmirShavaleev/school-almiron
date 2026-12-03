export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const MAX_CHECKS = 3
const FILTER = /^[\p{L}\p{N} .,+–—()№-]{1,100}$/u
const ACTIVE_JOB_TIMEOUT_MS = 10 * 60_000

export interface HomeworkAttempt {
  attempt_id: string
  topic: string
  course: string
  submitted_at: string | null
}

export interface CheckJob {
  id: string
  attempt_id: string
  status: 'pending' | 'processing' | 'done' | 'failed'
  created_at: string
  started_at: string | null
  summary: string | null
  suggested_score: number | null
  confidence: string | null
  readable: boolean | null
  tasks?: unknown
}

export interface ActionServices {
  checkReviewer: () => Promise<boolean>
  listAttempts: (filters: { topic: string; course: string; limit: number }) => Promise<HomeworkAttempt[]>
  findAttempt: (attemptId: string, onlySubmitted: boolean) => Promise<HomeworkAttempt | null>
  findJob: (jobId: string) => Promise<CheckJob | null>
  createJob: (attemptId: string) => Promise<{ job: CheckJob; start: boolean }>
  startJob: (job: CheckJob) => void
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}

function authorized(header: string | null, token: string) {
  const candidate = /^Bearer (\S+)$/i.exec(header ?? '')?.[1] ?? ''
  if (!token || candidate.length !== token.length) return false
  let mismatch = 0
  for (let i = 0; i < token.length; i++) mismatch |= token.charCodeAt(i) ^ candidate.charCodeAt(i)
  return mismatch === 0
}

export function effectiveStatus(job: CheckJob): CheckJob['status'] {
  if (job.status === 'pending' || job.status === 'processing') {
    const started = Date.parse(job.started_at ?? job.created_at)
    if (Date.now() - started > ACTIVE_JOB_TIMEOUT_MS) return 'failed'
  }
  return job.status
}

function taskResults(value: unknown) {
  if (!Array.isArray(value)) return []
  return value.slice(0, 60).flatMap(item => {
    if (!item || typeof item !== 'object' || typeof item.no !== 'string'
      || !['correct', 'wrong', 'partial', 'unchecked'].includes(item.verdict)) return []
    return [{
      number: item.no.slice(0, 32),
      verdict: item.verdict,
      note: typeof item.note === 'string' ? item.note.slice(0, 300) : null,
      points: typeof item.points === 'number' ? item.points : null,
      max_points: typeof item.max_points === 'number' ? item.max_points : null,
    }]
  })
}

export function createActionHandler(token: string, services: ActionServices) {
  return async (req: Request): Promise<Response> => {
    if (!authorized(req.headers.get('Authorization'), token)) return json({ error: 'Unauthorized' }, 401)
    const url = new URL(req.url)
    const route = /\/gpt-homework-action\/(attempts|checks)(?:\/([^/]+))?\/?$/.exec(url.pathname)
    if (!route) return json({ error: 'Маршрут не найден' }, 404)
    const [, resource, jobId] = route
    try {
      if (!await services.checkReviewer()) return json({ error: 'Доступ к проверке отозван' }, 403)

      if (req.method === 'GET' && resource === 'attempts' && !jobId) {
        const topic = url.searchParams.get('topic')?.trim() ?? ''
        const course = url.searchParams.get('course')?.trim() ?? ''
        const limit = Number(url.searchParams.get('limit') ?? MAX_CHECKS)
        if ((topic && !FILTER.test(topic)) || (course && !FILTER.test(course))
          || !Number.isInteger(limit) || limit < 1 || limit > MAX_CHECKS) {
          return json({ error: 'Укажите часть названия курса или темы и количество от 1 до 3' }, 400)
        }
        return json({ attempts: await services.listAttempts({ course, topic, limit }) })
      }

      if (req.method === 'POST' && resource === 'checks' && !jobId) {
        const body = await req.json().catch(() => null)
        const ids: unknown = body?.attempt_ids
        if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_CHECKS
          || !ids.every(id => typeof id === 'string' && UUID.test(id)) || new Set(ids).size !== ids.length) {
          return json({ error: 'Нужно передать от 1 до 3 разных идентификаторов работ' }, 400)
        }
        const allowed = await Promise.all(ids.map(id => services.findAttempt(id, true)))
        if (allowed.some(attempt => !attempt)) return json({ error: 'Сданная работа не найдена' }, 404)

        const checks = []
        for (const attemptId of ids) {
          const { job, start } = await services.createJob(attemptId)
          if (start) services.startJob(job)
          checks.push({ check_id: job.id, attempt_id: attemptId, status: effectiveStatus(job) })
        }
        return json({ checks }, 202)
      }

      if (req.method === 'GET' && resource === 'checks' && jobId && UUID.test(jobId)) {
        const job = await services.findJob(jobId)
        if (!job || !await services.findAttempt(job.attempt_id, false)) return json({ error: 'Проверка не найдена' }, 404)
        const status = effectiveStatus(job)
        return json({
          check_id: job.id,
          attempt_id: job.attempt_id,
          status,
          ...(status === 'done' ? {
            proposed_score: job.suggested_score,
            confidence: job.confidence,
            readable: job.readable,
            summary: job.summary?.slice(0, 8000) ?? null,
            tasks: taskResults(job.tasks),
          } : {}),
          ...(status === 'failed' ? { error: 'Проверка не завершилась. Запусти её ещё раз или открой очередь в Almiron.' } : {}),
        })
      }

      return json({ error: 'Маршрут или метод не поддерживается' }, 405)
    } catch {
      return json({ error: 'Almiron не смог выполнить запрос. Попробуй ещё раз.' }, 500)
    }
  }
}
