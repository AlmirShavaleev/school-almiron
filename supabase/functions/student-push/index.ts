import { pushMessage } from './preview.ts'
import postgres from 'npm:postgres@3.4.7'
import webpush from 'npm:web-push@3.6.7'
import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, {
  prepare: false, max: 1, idle_timeout: 5, connect_timeout: 6,
})
const origins = new Set(['https://test.almiron.ru', 'https://almiron.ru', 'https://www.almiron.ru'])
// Never let an authenticated browser turn the dispatcher into an arbitrary HTTP client.
const provider = /^https:\/\/(?:web\.push\.apple\.com\/|fcm\.googleapis\.com\/(?:fcm\/send|wp)\/|updates\.push\.services\.mozilla\.com\/wpush\/v[12]\/)[\w.:~%+=-]{12,1800}$/
type Keys = { publicKey: string; privateKey: string }
type Subscription = {endpoint: string; keys: {auth: string; p256dh: string}}

async function vapid(): Promise<Keys> {
  return await sql.begin(async tx => {
    await tx`select pg_advisory_xact_lock(421748106)`
    const [row] = await tx`select decrypted_secret from vault.decrypted_secrets where name='almiron_student_push_vapid'`
    if (row) return JSON.parse(row.decrypted_secret)
    const keys = webpush.generateVAPIDKeys()
    await tx`select vault.create_secret(${JSON.stringify(keys)}, 'almiron_student_push_vapid')`
    return keys
  })
}

function request(sub: Subscription, message: ReturnType<typeof pushMessage>, keys: Keys) {
  if (!provider.test(sub.endpoint)) throw Error('provider')
  return webpush.generateRequestDetails(sub, JSON.stringify(message), {
    TTL: 300, urgency: 'normal', vapidDetails: {subject: 'https://almiron.ru', ...keys},
  })
}

async function dispatchBatch(keys: Keys, admin: boolean) {
  // Enrich only jobs released by the administrator access and session checks.
  const jobs = admin ? await sql`
    select c.*, p.full_name, a.attempt_number,
      public.topic_homework_card_title(t.title, h.title) as task_title
    from school_push.claim_admin() c
    join school_push.admin_jobs j on j.id=c.job and j.device_id=c.device
    join public.topic_homework_attempts a on a.id=j.attempt_id
    join public.topic_homework h on h.id=a.homework_id
    join public.topics t on t.id=h.topic_id
    left join public.students s on s.id=a.student_id
    left join public.profiles p on p.id=s.profile_id` : await sql`select * from school_push.claim()`
  const queue = admin ? sql`school_push.admin_jobs` : sql`school_push.jobs`
  await Promise.all(jobs.map(async j => {
    let status = 0
    try {
      const message = pushMessage(j.kind, j.job, admin ? {
        full_name: j.full_name, task_title: j.task_title, attempt_number: j.attempt_number,
      } : undefined)
      const details = request({endpoint:j.endpoint, keys:{auth:j.auth_key,p256dh:j.p256dh}}, message, keys)
      const res = await fetch(details.endpoint, {
        method: 'POST', headers: details.headers, body: new Uint8Array(details.body),
        redirect: 'error', signal: AbortSignal.timeout(7000),
      })
      status = res.status
      await res.body?.cancel()
    } catch { /* Do not log endpoints, credentials or message contents. */ }
    if (status === 404 || status === 410) {
      await sql`delete from school_push.devices where id=${j.device} and endpoint=${j.endpoint}`
      return
    }
    const delivered = status >= 200 && status < 300
    const retry = !delivered && j.attempt < 4 && (!status || status === 429 || status >= 500)
    await sql`update ${queue} set
      next_at=case when ${retry} then now()+interval '2 minutes' * attempts end,
      outcome=${delivered ? 'accepted' : 'error_' + status}
      where id=${j.job} and attempts=${j.attempt}`
  }))
  return jobs.length
}

// Keep the eight-request concurrency bound. Drain a class in one cron tick
// when providers respond quickly, leaving time for the last batch to finish.
async function dispatch(keys: Keys, admin: boolean) {
  const deadline = Date.now() + 25000
  let processed = 0
  for (let batch = 0; batch < 12 && Date.now() < deadline; batch++) {
    const count = await dispatchBatch(keys, admin)
    processed += count
    if (count === 0) break
  }
  return { processed }
}

// The gateway accepts Vault-authenticated cron calls. Browser calls must be
// validated by Auth before reading the session claim from the same access token.
async function identity(req: Request, admin: boolean) {
  const authorization = req.headers.get('authorization') ?? ''
  if (!/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/i.test(authorization)) return null
  const res = await fetch(Deno.env.get('SUPABASE_URL') + '/auth/v1/user', {
    headers: {authorization, apikey: Deno.env.get('SUPABASE_ANON_KEY')!},
    signal: AbortSignal.timeout(5000),
  })
  if (!res.ok) return null
  const {id} = await res.json()
  const session = JSON.parse(Buffer.from(authorization.split('.')[1], 'base64url').toString()).session_id
  if (!id || !session) return null
  const [eligible] = admin ? await sql`
    select 1 from school_push.admin_recipient r
      join public.profiles p on p.id=r.profile_id and p.role='admin'
      join auth.sessions se on se.user_id=p.id and se.id=${session}
    where r.profile_id=${id} and (se.not_after is null or se.not_after>now())` : await sql`
    select 1 from school_push.audience au
      join public.profiles p on p.id=au.profile_id and p.role='student'
      join public.students s on s.profile_id=p.id and s.is_active
      join auth.sessions se on se.user_id=p.id and se.id=${session}
    where au.profile_id=${id} and (se.not_after is null or se.not_after>now())`
  return eligible ? {id,session} : null
}

Deno.serve(async req => {
  const origin = req.headers.get('origin') ?? ''
  const headers = {
    'Access-Control-Allow-Origin': origins.has(origin) ? origin : 'null',
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Cache-Control': 'no-store', Vary: 'Origin',
  }
  const reply = (data: object, status = 200) => Response.json(data, {status,headers})
  const denied = () => reply({ok:false}, 403)
  if (origin && !origins.has(origin)) return denied()
  if (req.method === 'OPTIONS') return new Response(null, {headers})
  if (req.method !== 'POST' || Number(req.headers.get('content-length')) > 6000) return denied()
  try {
    const body = await req.json().catch(() => null)
    if (!body) return denied()
    if (body.action === 'dispatch' || body.action === 'dispatch-admin' || body.action === 'probe') {
      const key = req.headers.get('x-student-push') ?? ''
      if (origin || !/^[0-9a-f]{64}$/.test(key)) return denied()
      const [row] = await sql`select decrypted_secret from vault.decrypted_secrets where name='almiron_student_push_dispatch'`
      if (!row || !timingSafeEqual(Buffer.from(key), Buffer.from(row.decrypted_secret))) return denied()
      const keys = await vapid()
      if (body.action === 'probe') {
        // Exercise encryption locally. No provider request, no reads of the job queue.
        const sub = {endpoint:'https://web.push.apple.com/probe_only_never_send',
          keys:{p256dh:webpush.generateVAPIDKeys().publicKey,auth:Buffer.alloc(16).toString('base64url')}}
        const sample = request(sub, pushMessage('assigned', 'probe'), keys)
        return reply({signed: !!sample.headers.Authorization, encrypted: !!sample.body.length})
      }
      return reply(await dispatch(keys, body.action === 'dispatch-admin'))
    }

    const admin = body.scope === 'admin'
    const user = await identity(req, admin)
    if (admin && body.action === 'access') return reply({ allowed: !!user })
    if (!user) return denied()
    const {id,session} = user
    const {action,endpoint,keys} = body
    const first = admin ? body.submitted : body.assigned
    const second = admin ? body.resubmitted : body.reviewed
    if (action === 'config') {
      const [prefs] = typeof endpoint === 'string' ? await sql`
        select assigned,reviewed,submitted,resubmitted from school_push.devices
        where profile_id=${id} and session_id=${session} and endpoint=${endpoint}
          and (submitted or resubmitted)=${admin}` : []
      const preferences = prefs && (admin
        ? { submitted:prefs.submitted, resubmitted:prefs.resubmitted }
        : { assigned:prefs.assigned, reviewed:prefs.reviewed })
      return reply({publicKey:(await vapid()).publicKey,prefs:preferences ?? null})
    }
    if (typeof endpoint !== 'string' || !provider.test(endpoint)) return denied()
    if (action === 'unsubscribe') {
      await sql`delete from school_push.devices where profile_id=${id} and endpoint=${endpoint} and (submitted or resubmitted)=${admin}`
      return reply({ok:true})
    }
    if (action !== 'subscribe' || typeof first !== 'boolean' || typeof second !== 'boolean' ||
        !(first || second) || typeof keys?.auth !== 'string' || typeof keys?.p256dh !== 'string' ||
        !/^[\w-]{22}$/.test(keys.auth) || !/^B[\w-]{86}$/.test(keys.p256dh)) return denied()
    const rows = await sql`
      insert into school_push.devices(profile_id,session_id,endpoint,p256dh,auth_key,assigned,reviewed,submitted,resubmitted)
      values (${id},${session},${endpoint},${keys.p256dh},${keys.auth},
              ${!admin && first},${!admin && second},${admin && first},${admin && second})
      on conflict (endpoint) do update set
        session_id=excluded.session_id,p256dh=excluded.p256dh,auth_key=excluded.auth_key,
        assigned=excluded.assigned,reviewed=excluded.reviewed,
        submitted=excluded.submitted,resubmitted=excluded.resubmitted,updated_at=now()
      where devices.profile_id=excluded.profile_id returning id`
    return rows.length ? reply({ok:true}) : denied()
  } catch {
    return reply({ok:false}, 503)
  }
})
