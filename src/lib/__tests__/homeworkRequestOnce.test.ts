import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { expect, it } from 'vitest'

it('replays the same request, permits an explicit retry, and respects reviewer permissions', async () => {
  const db = new PGlite()
  const attempt = '00000000-0000-4000-8000-000000000001'
  const other = '00000000-0000-4000-8000-000000000002'
  try {
    await db.exec(`
      create role authenticated; create role anon;
      create schema auth;
      create function auth.uid() returns uuid language sql as $$select '${attempt}'::uuid$$;
      create table topic_homework_ai_jobs (id uuid default gen_random_uuid(), attempt_id uuid, created_at timestamptz default clock_timestamp());
      alter table topic_homework_ai_jobs enable row level security;
      create function topic_homework_attempt_can_review(uuid) returns boolean language sql as $$select $1 = '${attempt}'::uuid$$;
      create policy own_jobs on topic_homework_ai_jobs for select to authenticated using (topic_homework_attempt_can_review(attempt_id));
      grant select on topic_homework_ai_jobs to authenticated;
      create function topic_homework_ai_request_check(uuid) returns uuid language sql security definer
        as $$insert into topic_homework_ai_jobs(attempt_id) values ($1) returning id$$;
    `)
    await db.exec(readFileSync(resolve('docs/PENDING_homework_ai_request_once.sql'), 'utf8'))
    const request = async (id: string, previous: string | null = null) =>
      (await db.query<{ job: string }>('select topic_homework_ai_request_once($1,$2) job', [id, previous])).rows[0].job
    await db.exec('set role authenticated')
    await expect(db.query('select topic_homework_ai_request_check($1)', [attempt])).rejects.toThrow(/permission denied/)
    const first = await request(attempt)
    expect(await request(attempt)).toBe(first)
    const retry = await request(attempt, first)
    expect(retry).not.toBe(first)
    expect(await request(attempt, first)).toBe(retry)
    await expect(request(other)).rejects.toThrow('Нет прав')
    await db.exec('set role anon')
    await expect(request(attempt)).rejects.toThrow(/permission denied/)
  } finally {
    await db.close()
  }
}, 30000)
