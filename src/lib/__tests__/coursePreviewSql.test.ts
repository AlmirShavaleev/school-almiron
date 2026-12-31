import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { expect, it } from 'vitest'

const migration = (file: string) => readFileSync('supabase/migrations/' + file + '.sql', 'utf8')
const id = (n: number) => "'00000000-0000-4000-8000-" + String(n).padStart(12, '0') + "'"

it('course preview checks real role, ownership, topic and assignment under RLS in a read-only transaction', async () => {
  const db = new PGlite()
  const run = async (sql: string) => { await db.exec(sql) }
  const value = async (expr: string) => (await db.query<{ v: unknown }>('select ' + expr + ' as v')).rows[0].v
  const allowed = (topic = 12) => `can_preview_course(${id(10)},${id(topic)})`
  const check = (task = 13, answer = '42') =>
    `course_preview_autocheck(${id(10)},${id(12)},${id(task)},'${answer}')`
  const score = (assignment = 14) =>
    `(select points from course_preview_test(${id(10)},${id(12)},${id(assignment)}, jsonb_build_object(${id(15)},'42')) where item_id=${id(15)})`
  const deny = async (expr: string) => {
    await run('savepoint denied')
    await expect(value(expr)).rejects.toMatchObject({ code: '42501' })
    await run('rollback to denied')
  }
  try {
    // Fixtures for auth and the two pre-existing staff projections. Use the
    // project's actual teacher predicate and numeric answer checker.
    await run(`
      create schema auth; create role authenticated; create role anon;
      create function auth.uid() returns uuid language sql stable as $$ select current_setting('test.uid')::uuid $$;
      create table profiles(id uuid, role text);
      create table teachers(id uuid, profile_id uuid);
      create table groups(course_id uuid, teacher_id uuid);
      create table courses(id uuid, owner_id uuid);
      create table modules(id uuid, course_id uuid);
      create table topics(id uuid, module_id uuid, is_open boolean);
      create table topic_test_assignments(id uuid, topic_id uuid);
      insert into profiles values (${id(1)},'admin'), (${id(2)},'teacher'), (${id(3)},'teacher'),
        (${id(4)},'student'), (${id(5)},'curator'), (${id(6)},'owner'), (${id(7)},'teacher');
      insert into courses values (${id(10)},${id(2)}), (${id(20)},${id(3)});
      insert into teachers values (${id(8)},${id(7)});
      insert into groups values (${id(10)},${id(8)});
      insert into modules values (${id(11)},${id(10)}), (${id(21)},${id(20)});
      insert into topics values (${id(12)},${id(11)},false), (${id(22)},${id(21)},false);
      insert into topic_test_assignments values (${id(14)},${id(12)}), (${id(24)},${id(22)});
      create function get_my_role() returns text language sql stable as $$ select role from profiles where id=auth.uid() $$;
      create function course_is_admin() returns boolean language sql stable as $$ select get_my_role() in ('admin','owner') $$;
      create function topic_autocheck_state(uuid) returns jsonb language sql stable as $$
        select jsonb_build_object('tasks',jsonb_build_array(jsonb_build_object('id',${id(13)},'answer_type','number','answer_value',42)))
      $$;
      create function topic_test_assignment_items(uuid) returns table(id uuid,answer_text text,partial_type text,max_points smallint)
        language sql stable as $$ values
          (${id(15)}::uuid,'42'::text,null::text,2::smallint),
          (${id(16)}::uuid,'North',null,3::smallint),
          (${id(17)}::uuid,'1234','matching',2::smallint),
          (${id(18)}::uuid,'13','multi_choice',1::smallint)
        $$;
      grant usage on schema auth to authenticated;
      grant select on all tables in schema public to authenticated;
    `)
    await run(migration('20261006202206_normalize_answer_unicode_minus'))
    const partial = migration('_legacy/021_physics_partial_autograding')
    await run(partial.slice(partial.indexOf('create or replace function public.normalize_answer_digits')).split('-- NOTE:')[0])
    const bank = migration('20260726130727_topic_tests')
    await run(bank.slice(bank.indexOf('create or replace function public.topic_test_score_item'),
      bank.indexOf('create or replace function public.topic_test_can_manage')))
    await run('revoke execute on function public.topic_test_score_item(text,text,text,integer) from public, authenticated')
    await run(migration('20260805215100_curator_read_only_course_contour').split('COMMENT ON FUNCTION')[0])
    await run(migration('20261005213414_trenirovochnye_uroki_sravnenie_otveta').split('create or replace function public.topic_autocheck_task_topic')[0])
    await run(`
      alter table topics enable row level security;
      create policy read_topic on topics for select using (is_open or course_is_teacher_staff((select course_id from modules where id=module_id)));
    `)
    await run(migration('20261229120000_course_preview'))
    await run('begin read only; set local role authenticated')
    for (const role of [1, 2, 6, 7, 3, 4, 5]) {
      await run(`set local test.uid = ${id(role)}`)
      const ok = [1, 2, 6, 7].includes(role)
      expect(await value(`can_preview_course(${id(10)})`)).toBe(ok)
      expect(await value(allowed())).toBe(ok)
      expect(await value(allowed(22))).toBe(false)
      if (ok) {
        expect(await value(check())).toBe(true)
        expect(await value(check(13, '41'))).toBe(false)
        expect(await value(score())).toBe(2)
        await deny(check(99))
        await deny(score(24))
      } else {
        await deny(check())
        await deny(score())
        expect(await value(`(select count(*)::int from topics where id=${id(12)})`)).toBe(0)
      }
    }
    await run(`set local test.uid = ${id(2)}`)
    await deny("topic_test_score_item('42','42',null,2)")
    for (const raw of ['42', ' north ', '1234', '1235', '31', '1', '99', ' ']) {
      const actual = await value(`(select jsonb_object_agg(item_id, points)
        from course_preview_test(${id(10)},${id(12)},${id(14)},
          (select jsonb_object_agg(id, '${raw}'::text) from topic_test_assignment_items(${id(14)}))))`)
      await run('reset role')
      const expected = await value(`(select jsonb_object_agg(id,
        case when btrim('${raw}')='' then 0 else topic_test_score_item('${raw}',answer_text,partial_type,max_points) end)
        from topic_test_assignment_items(${id(14)}))`)
      expect(actual).toEqual(expected)
      await run('set local role authenticated')
    }
    await run('reset role; set local role anon')
    await deny(allowed())
    await run('rollback')
  } finally {
    await db.close()
  }
}, 60000)
