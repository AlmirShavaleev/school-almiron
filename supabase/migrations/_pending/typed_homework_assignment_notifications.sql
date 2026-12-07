-- Typed single assignments and homework-only digests. No data backfill or queue replay.
set local lock_timeout = '3s';
set local statement_timeout = '45s';

create or replace function public.topic_homework_notify_students(
  p_homework_id uuid,
  p_profile_ids uuid[] default null
) returns integer
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_hw record;
  v_course_id uuid;
  v_course_title text;
  v_count integer;
begin
  if public.topic_homework_can_manage(p_homework_id) is distinct from true then
    raise exception 'Нет прав на это ДЗ' using errcode = 'insufficient_privilege';
  end if;

  select h.*, t.title as topic_title, t.kind as work_kind into v_hw
    from topic_homework h join topics t on t.id = h.topic_id
   where h.id = p_homework_id;
  if not found then
    raise exception 'ДЗ не найдено';
  end if;
  if not v_hw.is_published then
    raise exception 'Сначала опубликуйте ДЗ' using errcode = 'check_violation';
  end if;

  v_course_id := public.course_of_topic(v_hw.topic_id);
  select c.title into v_course_title from courses c where c.id = v_course_id;

  -- Pending and in-flight rows both cover this request. A later manual resend is still possible.
  perform pg_advisory_xact_lock(hashtextextended(p_homework_id::text, 8241));

  insert into notification_queue
    (profile_id, channel, event_type, entity_type, entity_id,
     deduplication_key, payload, status, scheduled_for)
  -- distinct on (profile): ученик в двух группах курса получает одну ссылку.
  select distinct on (s.profile_id) s.profile_id,
         'telegram',
         case when v_hw.work_kind = 'lesson' then 'new_homework' else 'work_assigned' end,
         'topic_homework',
         p_homework_id,
         'topic_homework:' || p_homework_id || ':' || s.profile_id || ':' ||
           to_char(clock_timestamp(), 'YYYYMMDDHH24MISSUS'),
         jsonb_build_object(
           'title', public.topic_homework_card_title(v_hw.topic_title, v_hw.title),
           'topic_title', v_hw.topic_title,
           'work_kind', v_hw.work_kind,
           'course_title', v_course_title,
           'due_date', v_hw.due_at,
           'opens_at', case when v_hw.work_kind <> 'lesson' then coalesce(w.opens_at, v_hw.opens_at) end,
           'deadline_at', case when v_hw.work_kind <> 'lesson' then coalesce(w.closes_at, v_hw.closes_at) end,
           'link', '/my-course/' || g.id || '/topic/' || v_hw.topic_id || '?tab=homework'
         ),
         'pending'::notification_queue_status,
         now()
    from group_students gs
    join groups g on g.id = gs.group_id and g.course_id = v_course_id
    join students s on s.id = gs.student_id and s.profile_id is not null
    join telegram_connections tc on tc.profile_id = s.profile_id and tc.is_enabled
      and tc.disconnected_at is null and tc.telegram_chat_id is not null
    left join topic_homework_personal_windows w on w.homework_id = p_homework_id and w.student_id = s.id
   where (p_profile_ids is null or s.profile_id = any (p_profile_ids))
     and not exists (
       select 1 from notification_queue q
        where q.entity_id = p_homework_id
          and q.profile_id = s.profile_id
          and q.status in ('pending', 'processing'))
   order by s.profile_id, g.id
  on conflict (deduplication_key) do nothing;

  get diagnostics v_count = row_count;
  return v_count;
end $function$;

create or replace function public._topic_homework_digest_enqueue(p_homework_ids uuid[], p_at timestamptz)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_n integer;
begin
  insert into topic_homework_digest (profile_id, homework_id, student_id, queued_at)
  select distinct on (s.profile_id, h.id) s.profile_id, h.id, s.id, p_at
    from topic_homework h
    join topics t          on t.id = h.topic_id
    join modules m         on m.id = t.module_id
    join groups g          on g.course_id = m.course_id
    join group_students gs on gs.group_id = g.id
    join students s        on s.id = gs.student_id
   where h.id = any (p_homework_ids)
     and h.is_published
     and t.kind = 'lesson'
     and s.profile_id is not null
     and s.is_active is not false
     and not exists (
       select 1 from topic_homework_attempts a
        where a.homework_id = h.id and a.student_id = s.id and a.status <> 'draft')
   order by s.profile_id, h.id, s.id
  on conflict (profile_id, homework_id) do nothing;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

create or replace function public.topic_homework_digest_flush(p_now timestamptz default now())
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_msk     timestamp := p_now at time zone 'Europe/Moscow';
  v_p       record;
  v_items   jsonb;
  v_courses jsonb;
  v_n       integer;
  v_nc      integer;
  v_k       integer;
  v_link    text;
  v_key     text;
  v_title   text;
  v_message text;
  v_first   jsonb;
  v_sent    integer := 0;
  v_tg      integer := 0;
  v_dropped integer := 0;
  v_count   integer := 0;
begin
  if v_msk::time >= time '22:00' or v_msk::time < time '08:00' then
    return jsonb_build_object('sent', 0, 'items', 0, 'dropped', 0, 'telegram', 0, 'night', true);
  end if;

  for v_p in
    select d.profile_id
      from topic_homework_digest d
     where d.sent_at is null and d.dropped_at is null
     group by d.profile_id
    having public.topic_homework_digest_due_at(min(d.queued_at), max(d.queued_at)) <= p_now
     order by d.profile_id
  loop
    -- Два параллельных прогона не отправят одному ученику две сводки: второй
    -- ждёт замка и ниже уже не находит неотправленных строк.
    perform pg_advisory_xact_lock(hashtextextended('topic_homework_digest:' || v_p.profile_id::text, 0));

    -- Перед отправкой — выбросить то, о чём писать уже не надо.
    with chk as (
      select d.profile_id, d.homework_id,
             case
               when h.id is null or not h.is_published then 'unpublished'
               when t.kind in ('check', 'control') then 'timed'
               when t.kind is distinct from 'lesson' then 'non_homework_type'
               -- Preserve the student's progress-based access from migration 20261013081000.
               when not public.topic_open_with((
                 select public.progress_open_by_student(null, array(
                   select s2.id from public.students s2 where s2.profile_id = v_p.profile_id
                 ))
               ), d.student_id::text || ':' || t.id::text, t.is_open, t.available_from) then 'closed'
               when s.is_active is false or not exists (
                 select 1 from group_students gs join groups g on g.id = gs.group_id
                  where gs.student_id = d.student_id and g.course_id = m.course_id) then 'left'
               when exists (
                 select 1 from topic_homework_attempts a
                  where a.homework_id = d.homework_id and a.student_id = d.student_id
                    and a.status <> 'draft') then 'submitted'
               when exists (
                 select 1 from notification_queue q
                  where q.profile_id = d.profile_id and q.event_type in ('new_homework', 'work_assigned')
                    and q.entity_id = d.homework_id and q.created_at >= d.queued_at) then 'manual'
             end as reason
        from topic_homework_digest d
        left join topic_homework h on h.id = d.homework_id
        left join topics t         on t.id = h.topic_id
        left join modules m        on m.id = t.module_id
        left join students s       on s.id = d.student_id
       where d.profile_id = v_p.profile_id and d.sent_at is null and d.dropped_at is null
    )
    update topic_homework_digest d
       set dropped_at = p_now, drop_reason = chk.reason
      from chk
     where d.profile_id = chk.profile_id and d.homework_id = chk.homework_id
       and chk.reason is not null;
    get diagnostics v_k = row_count;
    v_dropped := v_dropped + v_k;

    with it as (
      select c.id as course_id, c.title as course_title,
             public.topic_homework_card_title(t.title, h.title) as title,
             h.due_at, t.title as topic_title, t.id as topic_id, m.order_index as m_ord, t.order_index as t_ord,
             (select gs.group_id
                from group_students gs join groups gg on gg.id = gs.group_id
               where gs.student_id = d.student_id and gg.course_id = c.id
               order by gs.joined_at nulls last, gs.group_id
               limit 1) as group_id
        from topic_homework_digest d
        join topic_homework h on h.id = d.homework_id
        join topics t         on t.id = h.topic_id
        join modules m        on m.id = t.module_id
        join courses c        on c.id = m.course_id
       where d.profile_id = v_p.profile_id and d.sent_at is null and d.dropped_at is null
    ), cs as (
      select course_id, course_title, (array_agg(group_id order by group_id))[1] as group_id, count(*)::int as n
        from it group by course_id, course_title
    )
    select (select coalesce(jsonb_agg(jsonb_build_object(
                     'course_title', course_title,
                     'title',        title,
                     'topic_title',  topic_title,
                     'topic_id',     topic_id,
                     'due_date',     to_char(due_at, 'YYYY-MM-DD'),
                     'link',         '/my-course/' || group_id || '/topic/' || topic_id || '?tab=homework')
                   order by course_title, course_id, m_ord, t_ord, title), '[]'::jsonb) from it),
           (select count(*)::int from it),
           (select coalesce(jsonb_agg(jsonb_build_object(
                     'course_title', course_title,
                     'link',         '/my-course/' || group_id,
                     'count',        n)
                   order by course_title, course_id), '[]'::jsonb) from cs),
           (select count(*)::int from cs)
      into v_items, v_n, v_courses, v_nc;

    if v_n = 0 then
      continue;
    end if;

    v_first := v_items -> 0;
    v_link := case
      when v_n = 1  then v_first ->> 'link'
      when v_nc = 1 then v_courses -> 0 ->> 'link'
      else '/my-homework'
    end;

    -- Колокольчик: те же три формы, что у карточки в Telegram.
    if v_n = 1 then
      v_title := 'Новое домашнее задание';
      v_message := concat_ws(E'\n',
        'Курс: ' || nullif(btrim(v_first ->> 'course_title'), ''),
        'Тема: ' || nullif(btrim(v_first ->> 'topic_title'), ''),
        case when v_first ->> 'due_date' is not null
             then 'Сдать до ' || public._topic_homework_ru_day((v_first ->> 'due_date')::date, p_now) end);
    elsif v_n < 10 then
      v_title := 'Новые домашние задания: ' || v_n;
      select string_agg(x.course_title || ': ' || x.titles, '; ' order by x.ord)
        into v_message
        from (select e ->> 'course_title' as course_title,
                     string_agg(e ->> 'title', ', ' order by i) as titles,
                     min(i) as ord
                from jsonb_array_elements(v_items) with ordinality as a(e, i)
               group by e ->> 'course_title') x;
    else
      v_title := 'Открыто ' || v_n || ' ' || case
        when v_n % 10 = 1 and v_n % 100 <> 11 then 'новое домашнее задание'
        when v_n % 10 between 2 and 4 and v_n % 100 not between 12 and 14 then 'новых домашних задания'
        else 'новых домашних заданий' end;
      select string_agg(e ->> 'course_title', ', ' order by i) || '. Список — в курсе'
        into v_message
        from jsonb_array_elements(v_courses) with ordinality as a(e, i);
    end if;

    v_key := 'new_homework_digest:' || v_p.profile_id || ':' || to_char(clock_timestamp(), 'YYYYMMDDHH24MISSUS');

    insert into notification_queue
      (profile_id, channel, event_type, entity_type, entity_id,
       deduplication_key, payload, status, scheduled_for)
    select v_p.profile_id, 'telegram', 'new_homework_digest', 'topic_homework_digest', null,
           v_key,
           jsonb_build_object('count', v_n, 'items', v_items, 'courses', v_courses, 'link', v_link),
           'pending'::notification_queue_status, p_now
      from telegram_connections tc
     where tc.profile_id = v_p.profile_id
       and tc.is_enabled
       and tc.disconnected_at is null
       and tc.telegram_chat_id is not null
    on conflict (deduplication_key) do nothing;
    get diagnostics v_k = row_count;
    v_tg := v_tg + v_k;

    insert into notifications (user_id, title, message, type, link, dedup_key)
    values (v_p.profile_id, v_title, coalesce(v_message, ''), 'info', v_link, v_key)
    on conflict (dedup_key) do nothing;

    update topic_homework_digest d
       set sent_at = p_now, queue_key = v_key
     where d.profile_id = v_p.profile_id and d.sent_at is null and d.dropped_at is null;

    v_sent  := v_sent + 1;
    v_count := v_count + v_n;
  end loop;

  return jsonb_build_object('sent', v_sent, 'items', v_count, 'dropped', v_dropped, 'telegram', v_tg, 'night', false);
end $$;
