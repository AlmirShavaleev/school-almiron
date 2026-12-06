import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { expect, it } from 'vitest'

it('commits AI findings once, rolls back a failed write and rejects an expired claim', async () => {
  const db = new PGlite()
  const job = '10000000-0000-4000-8000-000000000001'
  const file = '10000000-0000-4000-8000-000000000002'
  const started = '2026-12-03T12:00:00Z'
  const migration = (name: string) => readFileSync(resolve(__dirname, '../../../supabase/migrations', name), 'utf8')
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role;
      create schema auth;
      create function auth.uid() returns uuid language sql as 'select null::uuid';
      create table public.profiles(id uuid primary key);
      create table public.topic_homework_attempts(id uuid primary key, status text);
      create table public.topic_homework_attempt_files(id uuid primary key);
    `)
    const jobMigration = migration('20260730225053_topic_homework_ai_check_jobs.sql')
    const policyStart = jobMigration.indexOf('alter table public.topic_homework_ai_jobs enable')
    await db.exec(jobMigration.slice(0, policyStart))
    await db.exec(`
      alter table public.topic_homework_ai_jobs add tasks jsonb, add dropped_findings integer,
        add reference_state text, add reference_chars integer, add worksheet_state text, add worksheet_chars integer,
        add points_total numeric, add points_max numeric, add grade_table jsonb, add grading text;
      alter table public.topic_homework_ai_findings add task text;
      insert into public.topic_homework_attempts values ('${job}', 'submitted');
      insert into public.topic_homework_attempt_files values ('${file}');
      insert into public.topic_homework_ai_jobs(id, attempt_id, status, started_at)
        values ('${job}', '${job}', 'processing', '${started}');
    `)
    await db.exec(migration('20261204160723_homework_ai_recovery.sql'))
    await db.exec(migration('20261206153552_homework_ai_integrity_assessment.sql'))

    const finding = { file_id: file, page: 1, position: 0, rect_x: 0, rect_y: 0, rect_w: 0.1, rect_h: 0.1, category: 'calc', text: 'Check' }
    const integrityAssessment = {
      level: 'visible_ai_signals',
      evidence: [{ kind: 'chat_interface', fileName: 'solution.pdf', page: 2, quote: 'ChatGPT' }],
    }
    const result = {
      grading: 'criteria', points_total: 1.5, points_max: 2,
      summary: 'Разбор задачи', integrity_assessment: integrityAssessment,
    }
    const finish = (claim: string, page: number) => db.query<{ saved: boolean }>(
      'select public.topic_homework_ai_finish($1,$2,$3,$4) as saved',
      [job, claim, JSON.stringify(result), JSON.stringify([{ ...finding, page }])],
    )
    expect((await finish('2026-12-03T11:59:59Z', 1)).rows).toEqual([{ saved: false }])
    await expect(finish(started, 0)).rejects.toThrow(/check constraint/)
    expect((await db.query('select status, integrity_assessment from topic_homework_ai_jobs')).rows)
      .toEqual([{ status: 'processing', integrity_assessment: null }])
    expect((await finish(started, 1)).rows).toEqual([{ saved: true }])
    expect((await finish(started, 1)).rows).toEqual([{ saved: false }])
    expect((await db.query('select status, points_total::text from topic_homework_ai_jobs')).rows)
      .toEqual([{ status: 'done', points_total: '1.5' }])
    expect((await db.query('select count(*)::int as n from topic_homework_ai_findings')).rows).toEqual([{ n: 1 }])
    expect((await db.query(`select has_function_privilege('authenticated', 'topic_homework_ai_finish(uuid,timestamptz,jsonb,jsonb)', 'EXECUTE') as allowed`)).rows)
      .toEqual([{ allowed: false }])

    await db.exec(`
      create function public.topic_homework_attempt_can_review(uuid) returns boolean
      language sql stable as $$ select current_setting('test.can_review', true) = 'yes' $$;
    `)
    await db.exec(jobMigration.slice(policyStart, jobMigration.indexOf('-- ── Постановка задачи', policyStart)))
    await db.exec("set role authenticated; set test.can_review = 'no'")
    const savedAssessment = () => db.query('select summary, integrity_assessment from topic_homework_ai_jobs')
    expect((await savedAssessment()).rows).toEqual([])
    await db.exec("set test.can_review = 'yes'")
    expect((await savedAssessment()).rows).toEqual([{ summary: result.summary, integrity_assessment: integrityAssessment }])
  } finally {
    await db.close()
  }
}, 15_000)
