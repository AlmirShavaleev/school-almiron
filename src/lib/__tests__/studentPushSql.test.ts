import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const migration = readFileSync('supabase/migrations/20261220150341_student_homework_push.sql', 'utf8')

it('queues only opted-in pilot events, checks access again at dispatch and revokes queued jobs', async () => {
  const db = new PGlite()
  const run = async (sql: string) => { await db.exec(sql) }
  const claim = async () => (await db.query('select kind from school_push.claim()')).rows
  const assign = 'insert into topic_homework_digest select profile_id, id, (select id from topic_homework) from students'
  const unlock = 'insert into topic_unlock_events select id, (select id from topics) from students'
  try {
    await run(`
      create role anon; create role authenticated; create schema auth;
      create table profiles(id uuid primary key default gen_random_uuid(), role text);
      create table students(id uuid primary key default gen_random_uuid(), profile_id uuid, is_active bool);
      create table auth.sessions(id uuid default gen_random_uuid(),user_id uuid,not_after timestamptz);
      create table groups(id uuid default gen_random_uuid(),course_id uuid);
      create table group_students(group_id uuid,student_id uuid);
      create table modules(id uuid default gen_random_uuid(), course_id uuid);
      create table topics(id uuid default gen_random_uuid(),module_id uuid,kind text,is_open bool,available_from date);
      create table topic_homework(id uuid primary key default gen_random_uuid(),topic_id uuid,is_published bool, opens_at timestamptz, closes_at timestamptz);
      create table topic_homework_digest(profile_id uuid,student_id uuid,homework_id uuid);
      create table topic_unlock_events(student_id uuid,topic_id uuid);
      create table topic_homework_attempts(id uuid default gen_random_uuid(),student_id uuid,homework_id uuid,status text,attempt_number int);
      create table topic_homework_reviews(id uuid primary key default gen_random_uuid(),attempt_id uuid,reviewer_id uuid,decision text);
      create function subscription_access_ok(uuid,uuid) returns boolean language sql as 'select true';
      create function course_is_progress(uuid) returns boolean language sql as 'select true';
      create function _progress_state(uuid,uuid[]) returns table(topic_id uuid,open bool) language sql as 'select id,is_open from topics';
      create function topic_open_now(bool,date) returns boolean language sql as 'select $1';
      insert into profiles(role) values ('student'),('student'),('teacher');
      insert into students(profile_id,is_active) select id,true from profiles where role='student';
      insert into auth.sessions(user_id) select profile_id from students limit 1;
      insert into groups(course_id) values(gen_random_uuid());
      insert into group_students select g.id,s.id from groups g,students s;
      insert into modules(course_id) select course_id from groups;
      insert into topics(module_id,kind,is_open) select id,'lesson',false from modules;
      insert into topic_homework(topic_id,is_published) select id,true from topics;
      ${migration}
      insert into school_push.audience select user_id from auth.sessions;
    `)
    await expect(run('insert into school_push.audience select id from profiles where role=\'teacher\'')).rejects.toThrow()
    await run('set role authenticated')
    await expect(claim()).rejects.toThrow(/permission denied/)
    await run('reset role')
    await run(assign)
    expect(await claim()).toEqual([])
    await run(`insert into school_push.devices(profile_id,session_id,endpoint,p256dh,auth_key,assigned,reviewed)
      select user_id,id,'https://push.invalid/demo','key','auth',true,true from auth.sessions;`)
    await run(assign)
    expect(await claim()).toEqual([])
    await run(`update topics set is_open=true; ${unlock}; ${assign}`)
    expect(await claim()).toEqual([{ kind: 'assigned' }])
    expect(await claim()).toEqual([])
    await run(`insert into topic_homework_attempts(student_id,homework_id,status,attempt_number)
      select s.id,h.id,'accepted',1 from students s,topic_homework h;`)
    const review = (role: string) => `insert into topic_homework_reviews(attempt_id,reviewer_id,decision)
      select a.id,p.id,'accepted' from topic_homework_attempts a,profiles p where role='${role}'`
    await run(review('student'))
    expect(await claim()).toEqual([])
    await run(`begin; ${review('teacher')}; rollback;`)
    expect(await claim()).toEqual([])
    await run(review('teacher'))
    expect(await claim()).toEqual([{ kind: 'reviewed' }])
    await run(`${review('teacher')}; delete from group_students;`)
    expect(await claim()).toEqual([])
    await run(`insert into group_students select g.id,s.id from groups g,students s;
      ${review('teacher')}; update auth.sessions set not_after=now();`)
    expect(await claim()).toEqual([])
    await run('delete from school_push.audience')
    expect((await db.query('select * from school_push.jobs')).rows).toEqual([])
  } finally { await db.close() }
}, 30000)
