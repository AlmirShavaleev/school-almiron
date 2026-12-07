-- Publish notifications through the existing in-app bell and Telegram outbox.
set local lock_timeout = '3s';
set local statement_timeout = '45s';

-- Compare the persisted assignment fields, independent of revision, notification preferences and student progress.
create function public._work_plan_notice_content(p_plan uuid)
returns jsonb language sql stable set search_path = public, pg_temp as $$
  select jsonb_build_array(p.title, p.starts_on, p.ends_on, p.daily_minutes, p.note,
    array(select id from unnest(p.course_ids) id order by id),
    array(select d from unnest(p.rest_days) d order by d),
    (select jsonb_agg(jsonb_build_array(i.id, i.topic_id, i.homework_id, i.scheduled_on, i.due_on,
             i.position, i.minutes, i.criterion, i.target_tasks, i.required, i.note, i.access_mode, i.repeat,
             array(select t.task_id from public.student_work_plan_item_tasks t
                    where t.item_id = i.id and t.task_id is not null order by t.task_id)) order by i.id)
       from public.student_work_plan_items i where i.plan_id = p.id and not i.archived))
    from public.student_work_plans p where p.id = p_plan
$$;
revoke all on function public._work_plan_notice_content(uuid) from public, anon, authenticated;

create or replace function public._work_plan_notice(
  p_plan uuid, p_event text, p_key text, p_title text, p_message text
)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_plan public.student_work_plans;
  v_now timestamptz := now();
  v_local timestamp := v_now at time zone 'Europe/Moscow';
  v_send_at timestamptz;
  v_payload jsonb;
  v_course_titles text;
  v_task_count integer;
  v_item_count integer;
  v_unquantified boolean;
begin
  if p_event not in ('published', 'updated', 'deadline', 'completed') then return; end if;

  if p_event = 'completed' then
    -- Record the event in the same transaction as both notification inserts.
    update public.student_work_plans
       set completion_notified_at = v_now
     where id = p_plan and notify and status in ('published', 'completed') and completion_notified_at is null
    returning * into v_plan;
  else
    select * into v_plan from public.student_work_plans
     where id = p_plan and notify and status = 'published';
  end if;
  if not found then return; end if;

  v_payload := jsonb_build_object('kind', p_event, 'title', p_title);
  if p_event = 'published' then
    select left(string_agg(c.title, ' · ' order by c.title, c.id), 800) into v_course_titles
      from public.courses c where c.id = any(v_plan.course_ids);
    select sum(i.target_tasks)::integer, count(*)::integer,
           bool_or(i.criterion = 'homework' and i.target_tasks is null)
      into v_task_count, v_item_count, v_unquantified
      from public.student_work_plan_items i where i.plan_id = p_plan and not i.archived;
    v_payload := v_payload || jsonb_build_object('plan_title', v_plan.title, 'course_titles', v_course_titles,
      'starts_on', v_plan.starts_on, 'ends_on', v_plan.ends_on, 'due_on', v_plan.effective_until,
      'task_count', v_task_count, 'item_count', v_item_count, 'has_unquantified_homework', v_unquantified);
    p_message := concat_ws(' · ', v_plan.title, nullif(v_course_titles, ''),
      'Срок до ' || to_char(v_plan.effective_until, 'DD.MM.YYYY'));
  end if;

  v_send_at := case
    when v_local::time >= time '22:00' then (v_local::date + 1 + time '08:00') at time zone 'Europe/Moscow'
    when v_local::time < time '08:00' then (v_local::date + time '08:00') at time zone 'Europe/Moscow'
    else v_now end;

  with student as (
    select s.profile_id, pr.full_name
      from public.students s join public.profiles pr on pr.id = s.profile_id
     where s.id = v_plan.student_id and s.is_active
  ), recipients as (
    select s.profile_id, '/my-work-plan/' || p_plan as link, p_message as message,
           'work-plan:' || p_plan || ':' || p_key as dedup_key
      from student s
    union all
    select pr.id, '/student-work-plans/' || p_plan,
           coalesce(nullif(trim(s.full_name), ''), 'Ученик') || ' · ' || p_message,
           'work-plan:' || p_plan || ':' || p_key || ':staff'
      from public.profiles pr cross join student s
     where p_event = 'completed' and pr.id = v_plan.created_by and pr.id <> s.profile_id
       and (pr.role::text in ('admin', 'owner') or (
         pr.role::text in ('teacher', 'curator')
         and cardinality(v_plan.course_ids) > 0
         and not exists (
           select 1 from unnest(v_plan.course_ids) c(id)
           where not exists (
             select 1 from public._topic_homework_course_staff(c.id) staff where staff.profile_id = pr.id
           )
         )
         and exists (
           select 1 from unnest(v_plan.course_ids) c(id)
           where public._work_plan_group(v_plan.student_id, c.id) is not null
         )
       ))
  ), allowed as materialized (
    select r.*, n.telegram
      from recipients r left join public.notification_prefs n on n.user_id = r.profile_id
     where n.homework is distinct from false
       and (p_event <> 'deadline' or n.remind_hw_due_tomorrow is distinct from false)
  ), bell as (
    insert into public.notifications (user_id, title, message, type, link, dedup_key)
    select profile_id, p_title, message, 'info', link, dedup_key from allowed
    on conflict (dedup_key) do nothing
  )
  insert into public.notification_queue
    (profile_id, channel, event_type, entity_type, entity_id, deduplication_key, payload, status, scheduled_for)
  select r.profile_id, 'telegram', 'student_work_plan', 'student_work_plan', p_plan, r.dedup_key,
         v_payload || jsonb_build_object('message', r.message, 'link', r.link),
         'pending', v_send_at
    from allowed r
   where r.telegram is distinct from false
     and exists (select 1 from public.telegram_connections t where t.profile_id = r.profile_id
                 and t.is_enabled and t.disconnected_at is null and t.telegram_chat_id is not null)
  on conflict (deduplication_key) do nothing;
end
$$;

create or replace function public.student_work_plan_save(
  p_plan jsonb, p_items jsonb, p_request_id uuid, p_expected_revision integer default null
)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id uuid := coalesce((p_plan ->> 'id')::uuid, p_request_id);
  v_student uuid := (p_plan ->> 'student_id')::uuid;
  v_courses uuid[] := array(select distinct x::uuid from jsonb_array_elements_text(coalesce(p_plan -> 'course_ids', '[]')) x);
  v_rest date[] := array(select distinct x::date from jsonb_array_elements_text(coalesce(p_plan -> 'rest_days', '[]')) x);
  v_title text := trim(coalesce(p_plan ->> 'title', ''));
  v_starts date := (p_plan ->> 'starts_on')::date;
  v_ends date := (p_plan ->> 'ends_on')::date;
  v_status text := coalesce(p_plan ->> 'status', 'draft');
  v_minutes integer := (p_plan ->> 'daily_minutes')::int;
  v_notify boolean := (p_plan ->> 'notify')::boolean;
  v_before jsonb;
  v_previous public.student_work_plans;
  v_saved public.student_work_plans;
  v_item public.student_work_plan_items;
  v_entry record;
  v_topic record;
  v_homework uuid;
  v_goal integer;
  v_task_ids uuid[];
  v_item_ids uuid[];
  v_now timestamptz := now();
begin
  if p_request_id is null or v_id is null or not public._work_plan_can_staff(v_student, auth.uid(), v_courses)
     or not exists (select 1 from public.profiles p where p.id = auth.uid()
                    and p.role::text in ('teacher','curator','admin','owner')) then
    raise exception 'Нет доступа к ученику или курсу' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_id::text, 1126));
  select * into v_previous from public.student_work_plans p where p.id = v_id;
  if found then
    if v_previous.student_id is distinct from v_student
       or not public._work_plan_can_staff(v_previous.student_id, v_previous.created_by, v_previous.course_ids) then
      raise exception 'Нет доступа к плану' using errcode = '42501';
    end if;
    if v_previous.last_request_id = p_request_id then
      return jsonb_build_object('id', v_id, 'revision', v_previous.revision);
    end if;
    if p_expected_revision is distinct from v_previous.revision then
      raise exception 'План уже изменился. Обновите его перед сохранением.' using errcode = '40001';
    end if;
  elsif p_expected_revision is not null then
    raise exception 'План не найден' using errcode = '22023';
  end if;

  v_notify := coalesce(v_notify, case when v_previous.status in ('draft', 'published') then v_previous.notify
                                      else v_status in ('draft', 'published') end);
  if v_status = 'published' and v_notify and v_previous.published_at is not null then
    v_before := public._work_plan_notice_content(v_id);
  end if;

  if v_status in ('completed','cancelled') then
    if v_previous.status is null or v_previous.status <> 'published' then
      raise exception 'Завершить или отменить можно опубликованный план' using errcode = '22023';
    end if;
    update public.student_work_plans
       set status = v_status, revision = revision + 1, last_request_id = p_request_id, updated_at = v_now
     where id = v_id returning * into v_saved;
    if v_status = 'completed' then
      perform public._work_plan_freeze_progress(array[v_id]);
      perform public._work_plan_notice(v_id, 'completed', 'completed', 'План работы завершён', v_saved.title);
    end if;
    return jsonb_build_object('id', v_id, 'revision', v_saved.revision);
  end if;

  if v_status not in ('draft','published','template') or (v_student is null) <> (v_status = 'template')
     or v_previous.status in ('completed','cancelled')
     or (v_previous.status = 'published' and v_status <> 'published') then
    raise exception 'Недопустимое изменение статуса плана' using errcode = '22023';
  end if;
  if v_starts is null or v_ends is null or v_ends - v_starts not between 0 and 365
     or length(v_title) not between 1 and 150 or v_minutes is null or v_minutes not between 1 and 720
     or cardinality(v_courses) > 20
     or exists (select 1 from unnest(v_rest) d where d not between v_starts and v_ends)
     or p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 365 then
    raise exception 'Проверьте название, даты, нагрузку и задания плана' using errcode = '22023';
  end if;
  if v_status = 'published' and (
    jsonb_array_length(p_items) = 0 or cardinality(v_courses) = 0
    or not exists (select 1 from public.students s where s.id = v_student and s.profile_id is not null)
  ) then
    raise exception 'Для публикации нужны задания и активный аккаунт ученика' using errcode = '22023';
  end if;
  if exists (
    select 1 from unnest(v_courses) c(id)
    where v_student is not null and public._work_plan_group(v_student, c.id) is null
  ) then
    raise exception 'У ученика нет действующего доступа к одному из выбранных курсов' using errcode = '42501';
  end if;

  v_item_ids := array(select (x ->> 'id')::uuid from jsonb_array_elements(p_items) x);
  if array_position(v_item_ids, null) is not null or
     cardinality(v_item_ids) <> (select count(distinct x)::int from unnest(v_item_ids) x) then
    raise exception 'Пункты плана должны иметь разные идентификаторы' using errcode = '22023';
  end if;

  if v_previous.id is null then
    insert into public.student_work_plans
      (id, student_id, created_by, title, starts_on, ends_on, effective_until, daily_minutes, rest_days, course_ids,
       note, status, published_at, notify, last_request_id)
    values (v_id, v_student, auth.uid(), v_title, v_starts, v_ends, v_ends, v_minutes, v_rest, v_courses,
      coalesce(p_plan ->> 'note', ''), v_status, case when v_status = 'published' then v_now end, v_notify, p_request_id)
    returning * into v_saved;
  else
    update public.student_work_plans
       set title = v_title, starts_on = v_starts, ends_on = v_ends, daily_minutes = v_minutes, rest_days = v_rest,
           course_ids = v_courses, note = coalesce(p_plan ->> 'note', ''), status = v_status, notify = v_notify,
           published_at = coalesce(published_at, case when v_status = 'published' then v_now end),
           revision = revision + 1, last_request_id = p_request_id, updated_at = v_now
     where id = v_id returning * into v_saved;
  end if;

  update public.student_work_plan_items
     set archived = true where plan_id = v_id and not archived and not (id = any(v_item_ids));

  for v_entry in
    select * from jsonb_to_recordset(p_items) as x(
      id uuid, topic_id uuid, scheduled_on date, due_on date, position int, minutes int, criterion text,
      target_tasks int, task_ids uuid[], required boolean, note text, access_mode text, repeat boolean
    )
  loop
    select * into v_item from public.student_work_plan_items i where i.id = v_entry.id;
    if v_item.id is not null and (v_item.plan_id <> v_id or v_item.archived) then
      raise exception 'Пункт не относится к этому плану' using errcode = '42501';
    end if;
    if v_entry.scheduled_on is null or not (v_entry.scheduled_on between v_starts and v_ends)
       or v_entry.scheduled_on = any(v_rest)
       or coalesce(v_entry.due_on, v_entry.scheduled_on) < v_entry.scheduled_on
       or v_entry.position is null or v_entry.position < 0
       or v_entry.minutes is null or v_entry.minutes not between 1 and 720 then
      raise exception 'Дата задания должна быть учебным днём в пределах плана' using errcode = '22023';
    end if;
    if v_entry.topic_id is null and v_item.id is not null and v_item.topic_id is null then
      update public.student_work_plan_items set scheduled_on = v_entry.scheduled_on,
        due_on = coalesce(v_entry.due_on, v_entry.scheduled_on), position = v_entry.position,
        minutes = v_entry.minutes, note = coalesce(v_entry.note,'') where id = v_item.id;
      continue;
    end if;
    if v_item.id is not null and v_item.topic_id is distinct from v_entry.topic_id then
      raise exception 'Чтобы заменить тему, добавьте новый пункт' using errcode = '22023';
    end if;
    if v_item.id is not null and v_item.credit_after is not null and not coalesce(v_entry.repeat,false)
       and (exists (select 1 from public.student_work_plan_repeat_answers a where a.item_id = v_item.id)
            or exists (select 1 from public.student_work_plan_homework_attempts a where a.item_id = v_item.id)) then
      raise exception 'Ученик уже начал повторение. Чтобы изменить его, добавьте новый пункт.' using errcode = '22023';
    end if;
    select t.id, t.title, t.kind, m.course_id, h.id as homework_id, coalesce(h.autocheck,false) as autocheck
      into v_topic from public.topics t join public.modules m on m.id = t.module_id
      left join public.topic_homework h on h.topic_id = t.id and h.is_published where t.id = v_entry.topic_id;
    if v_topic.id is null or not coalesce(v_topic.course_id = any(v_courses), false) then
      raise exception 'Тема должна принадлежать одному из выбранных курсов' using errcode = '42501';
    end if;
    if coalesce(v_entry.access_mode, 'keep') <> 'keep' and not public.course_is_progress(v_topic.course_id) then
      raise exception 'Индивидуальное открытие из плана доступно в режиме «По прохождению»' using errcode = '22023';
    end if;
    v_homework := null;
    v_goal := null;
    v_task_ids := case when v_entry.criterion = 'specific_tasks' then coalesce(v_entry.task_ids, '{}') else '{}' end;
    if v_entry.criterion = 'homework' then
      v_homework := v_topic.homework_id;
      if v_homework is null or (coalesce(v_entry.repeat, false) and v_topic.kind in ('check','control')) then
        raise exception 'Выберите опубликованное ДЗ. Проверочные с общим окном нельзя назначать на повторение.' using errcode = '22023';
      end if;
      if v_topic.autocheck then
        select count(*)::int into v_goal from public.topic_autocheck_tasks t where t.topic_id = v_topic.id;
      end if;
    elsif v_entry.criterion in ('task_count','specific_tasks') then
      select count(*)::int into v_goal from public.topic_autocheck_tasks t
       where t.topic_id = v_topic.id and (v_entry.criterion = 'task_count' or t.id = any(v_task_ids));
      if v_entry.criterion = 'specific_tasks' and v_goal <> cardinality(v_task_ids)
         or v_entry.criterion = 'task_count' and (v_entry.target_tasks is null or v_entry.target_tasks > v_goal) then
        raise exception 'Выберите доступные задачи этой темы и проверьте их количество' using errcode = '22023';
      end if;
      if v_entry.criterion = 'task_count' then v_goal := v_entry.target_tasks; end if;
    elsif v_entry.criterion = 'theory' and
          (coalesce(v_entry.repeat,false) or not exists (select 1 from public._work_plan_theory_videos(v_topic.id))) then
      raise exception 'Для этого критерия нужны учебные видео с учётом просмотра' using errcode = '22023';
    end if;
    if v_goal is not null and v_goal not between 1 and 500 then
      raise exception 'Задание должно содержать от 1 до 500 задач' using errcode = '22023';
    end if;

    insert into public.student_work_plan_items
      (id, plan_id, topic_id, homework_id, course_id, topic_title, scheduled_on, due_on, position, minutes,
       criterion, target_tasks, required, note, access_mode, repeat, credit_after)
    values (v_entry.id, v_id, v_topic.id, v_homework, v_topic.course_id, v_topic.title,
      v_entry.scheduled_on, coalesce(v_entry.due_on, v_entry.scheduled_on), v_entry.position, v_entry.minutes,
      v_entry.criterion, v_goal, coalesce(v_entry.required, true), coalesce(v_entry.note, ''),
      coalesce(v_entry.access_mode, 'keep'), coalesce(v_entry.repeat, false),
      case when v_status = 'published' and v_entry.repeat then coalesce(v_item.credit_after, v_now) end)
    on conflict (id) do update set
      homework_id = excluded.homework_id, topic_title = excluded.topic_title, scheduled_on = excluded.scheduled_on,
      due_on = excluded.due_on, position = excluded.position, minutes = excluded.minutes, criterion = excluded.criterion,
      target_tasks = excluded.target_tasks, required = excluded.required, note = excluded.note,
      access_mode = excluded.access_mode, repeat = excluded.repeat, credit_after = excluded.credit_after
      where student_work_plan_items.plan_id = excluded.plan_id and not student_work_plan_items.archived;
    if not found then
      raise exception 'Пункт не относится к этому плану' using errcode = '42501';
    end if;

    delete from public.student_work_plan_item_tasks s where s.item_id = v_entry.id and not (s.task_id = any(v_task_ids));
    insert into public.student_work_plan_item_tasks (item_id, task_id, code)
      select v_entry.id, t.id, t.code from public.topic_autocheck_tasks t
       where t.id = any(v_task_ids) order by t.position, t.id
      on conflict (item_id, task_id) do nothing;
  end loop;

  update public.student_work_plans p
     set effective_until = greatest(v_ends, (
       select max(i.due_on) from public.student_work_plan_items i where i.plan_id = v_id and not i.archived
     ))
   where p.id = v_id;

  if v_status = 'published' and v_notify then
    if v_previous.published_at is null then
      perform public._work_plan_notice(v_id, 'published', 'published', 'Тебе назначен новый план работы!', v_title);
    elsif v_before is distinct from public._work_plan_notice_content(v_id) then
      perform public._work_plan_notice(v_id, 'updated', 'updated:' || v_saved.revision, 'План работы обновлён', v_title);
    end if;
  end if;

  return jsonb_build_object('id', v_id, 'revision', v_saved.revision);
end
$$;

create or replace function public.student_work_plan_copy(
  p_plan_id uuid, p_starts_on date, p_request_id uuid, p_student_ids uuid[] default '{}',
  p_group_id uuid default null, p_template boolean default false, p_publish boolean default false, p_notify boolean default true
)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_source public.student_work_plans;
  v_students uuid[];
  v_student uuid;
  v_shift integer;
  v_id uuid;
  v_items jsonb;
  v_ok uuid[] := '{}';
  v_failed jsonb := '[]';
begin
  select * into v_source from public.student_work_plans p where p.id = p_plan_id;
  if v_source.id is null or not public._work_plan_can_staff(v_source.student_id, v_source.created_by, v_source.course_ids) then
    raise exception 'Нет доступа к плану' using errcode = '42501';
  end if;
  if p_starts_on is null or p_request_id is null then
    raise exception 'Укажите дату начала копии' using errcode = '22023';
  end if;
  if p_group_id is not null and not exists (
    select 1 from public.groups g where g.id = p_group_id and g.is_active and g.course_id = any(v_source.course_ids)
  ) then raise exception 'Группа не относится к курсам плана' using errcode = '42501'; end if;
  v_students := case when p_template then array[null::uuid]
    else array(
      select s.id from unnest(coalesce(p_student_ids, '{}')) s(id) where s.id is not null
      union
      select gs.student_id from public.group_students gs where gs.group_id = p_group_id
    ) end;
  if cardinality(v_students) not between 1 and 100 then
    raise exception 'Выберите от 1 до 100 учеников' using errcode = '22023';
  end if;
  v_shift := p_starts_on - v_source.starts_on;
  foreach v_student in array v_students loop
    v_id := md5(p_plan_id::text || ':' || p_request_id || ':' || coalesce(v_student::text, 'template'))::uuid;
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', md5(v_id::text || ':' || i.id)::uuid, 'topic_id', i.topic_id,
      'scheduled_on', i.scheduled_on + v_shift, 'due_on', i.due_on + v_shift, 'position', i.position,
      'minutes', i.minutes, 'criterion', i.criterion, 'target_tasks', i.target_tasks,
      'task_ids', coalesce((select jsonb_agg(t.task_id order by t.id) from public.student_work_plan_item_tasks t
                            where t.item_id = i.id and t.task_id is not null), '[]'::jsonb),
      'required', i.required, 'note', i.note, 'access_mode', i.access_mode, 'repeat', i.repeat
    ) order by i.scheduled_on, i.position), '[]') into v_items
    from public.student_work_plan_items i where i.plan_id = p_plan_id and not i.archived and i.topic_id is not null;
    begin
      perform public.student_work_plan_save(jsonb_build_object(
        'id', v_id, 'student_id', v_student, 'title', v_source.title, 'note', v_source.note,
        'starts_on', p_starts_on, 'ends_on', v_source.ends_on + v_shift, 'daily_minutes', v_source.daily_minutes,
        'course_ids', v_source.course_ids,
        'rest_days', array(select x.day + v_shift from unnest(v_source.rest_days) x(day)),
        'status', case when p_template then 'template' when p_publish then 'published' else 'draft' end,
        'notify', coalesce(p_notify, true) and not p_template
      ), v_items, p_request_id);
      v_ok := array_append(v_ok, v_id);
    exception when insufficient_privilege or invalid_parameter_value or check_violation then
      v_failed := v_failed || jsonb_build_array(jsonb_build_object('student_id', v_student, 'message', sqlerrm));
    end;
  end loop;
  return jsonb_build_object('created', v_ok, 'failed', v_failed);
end
$$;
