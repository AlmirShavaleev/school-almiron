import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const migration = readFileSync('supabase/migrations/20261220154933_admin_submission_push.sql', 'utf8')

it('only queues fresh manual submissions for the selected administrator', async () => {
  const db = new PGlite()
  const run = async (q: string) => { await db.exec(q) }
  const claim = async () => (await db.query('select endpoint,kind from school_push.claim_admin()')).rows
  const send = (n: number) => `insert into topic_homework_attempts(student_id,homework_id,attempt_number,status)
    select '10000000-0000-4000-8000-000000000001',id,${n},'submitted' from topic_homework`
  try {
    await run(`
      create schema school_push; create schema auth; create role authenticated; create role anon;
      create table profiles(id uuid primary key default gen_random_uuid(),role text);
      create table auth.sessions(id uuid primary key default gen_random_uuid(),user_id uuid,not_after timestamptz);
      create table school_push.devices(id uuid primary key default gen_random_uuid(),profile_id uuid,session_id uuid,
        endpoint text,p256dh text,auth_key text,assigned boolean,reviewed boolean,
        constraint devices_check check(assigned or reviewed));
      create table topic_homework(id uuid primary key default gen_random_uuid(),topic_id uuid default gen_random_uuid(),
        is_published boolean default true,autocheck boolean default false);
      create table topic_homework_attempts(id uuid primary key default gen_random_uuid(),student_id uuid,homework_id uuid,
        attempt_number int,status text);
      create function course_of_topic(uuid) returns uuid language sql as 'select $1';
      insert into profiles(role) values ('admin'),('admin'),('student');
      insert into auth.sessions(user_id) select id from profiles;
      insert into topic_homework default values;
      insert into school_push.devices(profile_id,session_id,endpoint,assigned,reviewed)
        select p.id,s.id,'student',true,true from profiles p join auth.sessions s on s.user_id=p.id where p.role='student';
      ${send(1)};
      ${migration}
      insert into school_push.admin_recipient select id from profiles where role='admin' limit 1;
      insert into school_push.devices(profile_id,session_id,endpoint,assigned,reviewed,submitted,resubmitted)
        select p.id,s.id,case when r.profile_id is null then 'other' else 'chosen' end,false,false,true,true
        from profiles p join auth.sessions s on s.user_id=p.id left join school_push.admin_recipient r on r.profile_id=p.id
        where p.role='admin';
    `)
    expect(await claim()).toEqual([])
    await expect(run("update school_push.devices set assigned=true where endpoint='chosen'")).rejects.toThrow()
    await expect(run("insert into school_push.admin_recipient select profile_id from school_push.devices where endpoint='other'")).rejects.toThrow()
    await run('set role authenticated')
    await expect(claim()).rejects.toThrow()
    await run('reset role')
    await run("update topic_homework_attempts set status='draft'; update topic_homework_attempts set status='submitted'")
    expect(await claim()).toEqual([{endpoint:'chosen',kind:'submitted'}])
    await run("update topic_homework_attempts set status='submitted'")
    expect(await claim()).toEqual([])
    await run(`begin; ${send(2)}; rollback`)
    expect(await claim()).toEqual([])
    await run(send(2))
    expect(await claim()).toEqual([{endpoint:'chosen',kind:'resubmitted'}])
    await run(`update topic_homework set autocheck=true; ${send(3)}; update topic_homework set autocheck=false`)
    expect(await claim()).toEqual([])
    await run(`${send(4)}; update topic_homework_attempts set status='accepted'`)
    expect(await claim()).toEqual([])
    await run(`${send(5)}; update school_push.devices set resubmitted=false where endpoint='chosen'`)
    expect(await claim()).toEqual([])
    await run(`update school_push.devices set resubmitted=true where endpoint='chosen';
      ${send(6)}; update profiles set role='teacher' where id in (select profile_id from school_push.admin_recipient)`)
    expect(await claim()).toEqual([])
    await run(`update profiles set role='admin' where role='teacher'; ${send(7)}; update auth.sessions set not_after=now()`)
    expect(await claim()).toEqual([])
    await run(`update auth.sessions set not_after=null; ${send(8)}; delete from school_push.admin_recipient`)
    expect(await claim()).toEqual([])
  } finally { await db.close() }
}, 30000)
