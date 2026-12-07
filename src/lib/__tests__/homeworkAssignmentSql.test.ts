import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { MIGRATIONS } from '@/test/sql/migrationChain'

const source = (file: string) => readFileSync(join(MIGRATIONS, file), 'utf8')
const digestMigration = '20260929085322_avtovydacha_dz_svodka.sql'
const assignmentMigration = '_pending/typed_homework_assignment_notifications.sql'

function sqlFunction(file: string, name: string) {
  const definition = source(file).match(new RegExp(
    `create (?:or replace )?function public\\.${name}\\([\\s\\S]*?(\\$\\w*\\$)[\\s\\S]*?\\1;`, 'i',
  ))
  if (!definition) throw Error(`Missing function ${name}`)
  return definition[0]
}

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const [pupil, classmate, disconnected, course, group, anotherGroup, module, control, check, homework, legacy, scheduled] =
  Array.from({ length: 12 }, (_, i) => id(i + 1))

async function fixture() {
  const db = new PGlite()
  await db.exec(`
    create role anon; create role authenticated;
    create type notification_queue_status as enum ('pending','processing','sent','failed','cancelled');
    create table courses (id uuid primary key, title text, is_template boolean default false);
    create table modules (id uuid primary key, course_id uuid, order_index integer default 0);
    create table topics (id uuid primary key, module_id uuid, title text, kind text, order_index integer default 0,
      is_open boolean default true, available_from date);
    create table topic_homework (id uuid primary key, topic_id uuid, title text, due_at date, closes_at timestamptz, opens_at timestamptz,
      is_published boolean default false, published_at timestamptz, published_via text);
    create table topic_homework_files (homework_id uuid);
    create table topic_homework_attempts (homework_id uuid, student_id uuid, status text);
    create table topic_homework_personal_windows (homework_id uuid, student_id uuid, closes_at timestamptz, opens_at timestamptz);
    create table groups (id uuid primary key, course_id uuid);
    create table students (id uuid primary key, profile_id uuid, is_active boolean default true);
    create table group_students (group_id uuid, student_id uuid, joined_at timestamptz);
    create table telegram_connections (profile_id uuid primary key, telegram_chat_id bigint, is_enabled boolean default true, disconnected_at timestamptz);
    create table notification_queue (
      id uuid primary key default gen_random_uuid(), profile_id uuid, channel text, event_type text, entity_type text,
      entity_id uuid, deduplication_key text unique, payload jsonb, status notification_queue_status, scheduled_for timestamptz,
      created_at timestamptz default now(), processing_at timestamptz, sent_at timestamptz, attempts integer default 0);
    create table notifications (user_id uuid, title text, message text, type text, link text, dedup_key text unique);
    create table notification_dispatch_errors (source text, entity_id uuid, sqlstate text, message text);
    create table topic_homework_digest (profile_id uuid, homework_id uuid, student_id uuid, queued_at timestamptz,
      sent_at timestamptz, dropped_at timestamptz, drop_reason text, queue_key text, primary key(profile_id, homework_id));
    create function topic_homework_can_manage(uuid) returns boolean language sql stable as
      $$ select current_setting('test.can_manage', true) = 'on' $$;
    create function course_of_topic(uuid) returns uuid language sql stable as
      $$ select m.course_id from topics t join modules m on m.id=t.module_id where t.id=$1 $$;
    create table test_topic_progress (student_id uuid, topic_id uuid, is_open boolean);
    create function progress_open_by_student(uuid[],uuid[]) returns jsonb language sql stable as $$
      select jsonb_object_agg(student_id::text || ':' || topic_id::text, is_open)
      from test_topic_progress where student_id=any($2) $$;
    create function topic_open_now(boolean,date) returns boolean language sql stable as $$ select $1 $$;
    insert into courses(id,title) values ('${course}','Физика ЕГЭ 10А');
    insert into modules(id,course_id) values ('${module}','${course}');
    insert into groups values ('${group}','${course}'), ('${anotherGroup}','${course}');
    insert into students(id,profile_id) values ('${pupil}','${pupil}'), ('${classmate}','${classmate}'), ('${disconnected}','${disconnected}');
    insert into group_students values ('${group}','${pupil}',now()), ('${anotherGroup}','${pupil}',now()),
      ('${group}','${classmate}',now()), ('${group}','${disconnected}',now());
    insert into telegram_connections(profile_id,telegram_chat_id) values ('${pupil}',1), ('${classmate}',2);
    insert into topics(id,module_id,title,kind) values
      ('${control}','${module}','Контрольная работа "Законы сохранения"','control'),
      ('${check}','${module}','Закон сохранения энергии','check'),
      ('${homework}','${module}','Мёртвая петля','lesson'),
      ('${legacy}','${module}','Ранее назначенная работа','control'),
      ('${scheduled}','${module}','Маятник','lesson');
    insert into topic_homework(id,topic_id,title,due_at,closes_at,is_published) values
      ('${control}','${control}','Домашнее задание',null,'2026-12-07 14:00+03',true),
      ('${check}','${check}','Домашнее задание',null,null,true),
      ('${homework}','${homework}','Домашнее задание','2026-12-13',null,true),
      ('${legacy}','${legacy}','Домашнее задание',null,null,true),
      ('${scheduled}','${scheduled}','Домашнее задание',null,null,false);
    insert into topic_homework_files values ('${scheduled}');
    update topic_homework set opens_at='2026-12-07 13:10+03' where id='${control}';
    insert into topic_homework_personal_windows values ('${control}','${classmate}','2026-12-07 16:20+03','2026-12-07 15:30+03');
    insert into notification_queue(profile_id,channel,event_type,entity_type,entity_id,deduplication_key,payload,status,sent_at,scheduled_for)
      values ('${pupil}','telegram','new_homework','topic_homework','${legacy}','legacy',
        '{"title":"Ранее назначенная работа"}','sent','2026-12-07 11:36+03',now());
  `)
  await db.exec(sqlFunction('20260803170433_notification_card_titles_and_iso_due_date.sql', 'topic_homework_card_title'))
  await db.exec(sqlFunction('20261013081000_288_1_open_states.sql', 'topic_open_with'))
  for (const name of ['topic_homework_digest_due_at', '_topic_homework_ru_day', '_topic_homework_autopublish']) {
    await db.exec(sqlFunction(digestMigration, name))
  }
  await db.exec(sqlFunction('20260802235305_renumber_channel_filter_section_52_to_53.sql', 'claim_notification_queue'))
  await db.exec(source(assignmentMigration))
  return db
}

it('назначает контрольную, самостоятельную и ДЗ по типу БД с точными адресатами; очередь не повторяет отправленные', async () => {
  const db = await fixture()
  try {
    const send = (work: string, ids: string[] | null) => db.query('select topic_homework_notify_students($1,$2) as n', [work, ids])
    await expect(send(control, [pupil])).rejects.toThrow(/Нет прав/)
    await db.exec("set test.can_manage = 'on'")
    expect((await send(control, [pupil])).rows).toEqual([{ n: 1 }])
    expect((await send(control, [pupil])).rows).toEqual([{ n: 0 }])
    await db.query("update notification_queue set status='processing',processing_at=now() where profile_id=$1 and entity_id=$2", [pupil, control])
    expect((await send(control, null)).rows).toEqual([{ n: 1 }])
    expect((await send(check, null)).rows).toEqual([{ n: 2 }])
    expect((await send(homework, [classmate])).rows).toEqual([{ n: 1 }])
    const { rows } = await db.query('select profile_id,event_type,payload from notification_queue where entity_id=$1 order by profile_id', [control])
    expect(rows).toMatchObject([
      { profile_id: pupil, event_type: 'work_assigned', payload: {
        work_kind: 'control', topic_title: 'Контрольная работа "Законы сохранения"', due_date: null,
        opens_at: '2026-12-07T10:10:00+00:00', deadline_at: '2026-12-07T11:00:00+00:00',
        link: `/my-course/${group}/topic/${control}?tab=homework`,
      } },
      { profile_id: classmate, event_type: 'work_assigned', payload: {
        work_kind: 'control', opens_at: '2026-12-07T12:30:00+00:00', deadline_at: '2026-12-07T13:20:00+00:00',
      } },
    ])
    expect((await db.query('select event_type,payload from notification_queue where entity_id=$1', [check])).rows)
      .toMatchObject(Array.from({ length: 2 }, () => ({ event_type: 'work_assigned', payload: { work_kind: 'check', deadline_at: null } })))
    expect((await db.query('select event_type,payload from notification_queue where entity_id=$1', [homework])).rows)
      .toMatchObject([{ event_type: 'new_homework', payload: { work_kind: 'lesson', due_date: '2026-12-13', deadline_at: null } }])
    expect((await db.query('select count(*)::int n from claim_notification_queue(20)')).rows).toEqual([{ n: 4 }])
    expect((await db.query('select count(*)::int n from claim_notification_queue(20)')).rows).toEqual([{ n: 0 }])
    expect((await db.query("select status, payload from notification_queue where deduplication_key='legacy'")).rows)
      .toEqual([{ status: 'sent', payload: { title: 'Ранее назначенная работа' } }])
  } finally { await db.close() }
}, 15_000)

it('сводка и колокольчик получают только настоящие ДЗ даже при смешанной публикации', async () => {
  const db = await fixture()
  try {
    await db.query("select _topic_homework_autopublish(array[$1]::uuid[], 'topic')", [scheduled])
    await db.query('update topics set is_open=false where id=$1', [scheduled])
    await db.query('insert into test_topic_progress values ($1,$3,true),($2,$3,true)', [pupil, disconnected, scheduled])
    expect((await db.query("select _topic_homework_digest_enqueue($1,now()) as n", [[control, check]])).rows)
      .toEqual([{ n: 0 }])
    await db.exec("update topic_homework_digest set queued_at='2026-12-07 11:00+03'")
    await db.query("insert into topic_homework_digest(profile_id,homework_id,student_id,queued_at) values ($1,$2,$1,'2026-12-07 11:00+03')", [pupil, control])
    const flush = () => db.query<{ result: { items: number; dropped: number } }>(
      "select topic_homework_digest_flush('2026-12-07 12:00+03') as result")
    expect((await flush()).rows[0].result).toMatchObject({ items: 2, dropped: 2, telegram: 1 })
    expect((await flush()).rows[0].result.items).toBe(0)
    expect((await db.query('select drop_reason from topic_homework_digest where profile_id=$1 and homework_id=$2', [classmate, scheduled])).rows)
      .toEqual([{ drop_reason: 'closed' }])
    expect((await db.query("select payload from notification_queue where event_type='new_homework_digest'")).rows)
      .toMatchObject([{
        payload: { count: 1, items: [{ topic_title: 'Маятник', due_date: null }] },
      }])
    expect((await db.query('select title,message from notifications where user_id=$1', [disconnected])).rows)
      .toEqual([{ title: 'Новое домашнее задание', message: 'Курс: Физика ЕГЭ 10А\nТема: Маятник' }])
  } finally { await db.close() }
}, 15_000)
