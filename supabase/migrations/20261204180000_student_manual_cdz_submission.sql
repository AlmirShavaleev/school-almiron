-- Персональный режим ручной сдачи ЦДЗ.
-- Для выбранного ученика скрываем онлайн-загрузку и запрещаем попытки на уровне БД.
-- Автопроверка задач урока (topic_autocheck_*) остаётся без изменений.

create table public.student_homework_submission_restrictions (
  profile_id uuid primary key references public.profiles(id) on delete cascade,
  message text not null check (length(message) between 1 and 1000),
  reason text,
  created_at timestamptz not null default now()
);

comment on table public.student_homework_submission_restrictions is
  'Персональные ограничения онлайн-сдачи ЦДЗ. Наличие строки означает ручную сдачу у преподавателя.';

alter table public.student_homework_submission_restrictions enable row level security;

grant select, insert, update, delete
  on public.student_homework_submission_restrictions to authenticated;

create policy student_homework_submission_restrictions_select
  on public.student_homework_submission_restrictions
  for select to authenticated
  using (profile_id = auth.uid() or public.is_admin_or_owner());

create policy student_homework_submission_restrictions_manage
  on public.student_homework_submission_restrictions
  for all to authenticated
  using (public.is_admin_or_owner())
  with check (public.is_admin_or_owner());

create or replace function public.auth_requires_manual_topic_homework()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $function$
  select auth.uid() is not null
     and exists (
       select 1
         from public.student_homework_submission_restrictions r
        where r.profile_id = auth.uid()
     );
$function$;

revoke all on function public.auth_requires_manual_topic_homework() from public, anon;
grant execute on function public.auth_requires_manual_topic_homework() to authenticated;

-- Ученик не может создать, изменить, удалить или отправить попытку в обход интерфейса.
drop policy if exists topic_homework_attempts_student_insert on public.topic_homework_attempts;
create policy topic_homework_attempts_student_insert
  on public.topic_homework_attempts
  for insert to authenticated
  with check (
    student_id = public.auth_student_id()
    and public.topic_homework_student_can_see(homework_id)
    and not public.auth_requires_manual_topic_homework()
  );

drop policy if exists topic_homework_attempts_student_update on public.topic_homework_attempts;
create policy topic_homework_attempts_student_update
  on public.topic_homework_attempts
  for update to authenticated
  using (
    student_id = public.auth_student_id()
    and status = 'draft'
    and not public.auth_requires_manual_topic_homework()
  )
  with check (
    student_id = public.auth_student_id()
    and status in ('draft', 'submitted')
    and not public.auth_requires_manual_topic_homework()
  );

drop policy if exists topic_homework_attempts_student_delete on public.topic_homework_attempts;
create policy topic_homework_attempts_student_delete
  on public.topic_homework_attempts
  for delete to authenticated
  using (
    student_id = public.auth_student_id()
    and status = 'draft'
    and not public.auth_requires_manual_topic_homework()
  );

drop policy if exists topic_homework_attempt_files_student_insert on public.topic_homework_attempt_files;
create policy topic_homework_attempt_files_student_insert
  on public.topic_homework_attempt_files
  for insert to authenticated
  with check (
    public.topic_homework_attempt_is_own_draft(attempt_id)
    and not public.auth_requires_manual_topic_homework()
  );

drop policy if exists topic_homework_attempt_files_student_update on public.topic_homework_attempt_files;
create policy topic_homework_attempt_files_student_update
  on public.topic_homework_attempt_files
  for update to authenticated
  using (
    public.topic_homework_attempt_is_own_draft(attempt_id)
    and not public.auth_requires_manual_topic_homework()
  )
  with check (
    public.topic_homework_attempt_is_own_draft(attempt_id)
    and not public.auth_requires_manual_topic_homework()
  );

drop policy if exists topic_homework_attempt_files_student_delete on public.topic_homework_attempt_files;
create policy topic_homework_attempt_files_student_delete
  on public.topic_homework_attempt_files
  for delete to authenticated
  using (
    public.topic_homework_attempt_is_own_draft(attempt_id)
    and not public.auth_requires_manual_topic_homework()
  );

-- Запрет на прямую загрузку файлов в Storage, минуя таблицы попыток.
drop policy if exists topic_homework_attempt_files_insert on storage.objects;
create policy topic_homework_attempt_files_insert
  on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'topic-homework-attempts'
    and public.topic_homework_attempt_is_own_draft(((storage.foldername(name))[1])::uuid)
    and not public.auth_requires_manual_topic_homework()
  );

drop policy if exists topic_homework_attempt_files_update on storage.objects;
create policy topic_homework_attempt_files_update
  on storage.objects
  for update to authenticated
  using (
    bucket_id = 'topic-homework-attempts'
    and public.topic_homework_attempt_is_own_draft(((storage.foldername(name))[1])::uuid)
    and not public.auth_requires_manual_topic_homework()
  )
  with check (
    bucket_id = 'topic-homework-attempts'
    and public.topic_homework_attempt_is_own_draft(((storage.foldername(name))[1])::uuid)
    and not public.auth_requires_manual_topic_homework()
  );

drop policy if exists topic_homework_attempt_files_delete on storage.objects;
create policy topic_homework_attempt_files_delete
  on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'topic-homework-attempts'
    and public.topic_homework_attempt_is_own_draft(((storage.foldername(name))[1])::uuid)
    and not public.auth_requires_manual_topic_homework()
  );

-- Дополнительные правила для фото-задач тоже не должны обходить запрет.
drop policy if exists topic_homework_task_photo_delete on storage.objects;
create policy topic_homework_task_photo_delete
  on storage.objects
  for delete to authenticated
  using (
    bucket_id <> 'topic-homework-attempts'
    or (
      not public.auth_requires_manual_topic_homework()
      and not exists (
        select 1
          from public.topic_homework_attempt_files f
         where f.storage_path = objects.name
           and f.photo_task_number is not null
      )
    )
  );

drop policy if exists topic_homework_task_photo_update on storage.objects;
create policy topic_homework_task_photo_update
  on storage.objects
  for update to authenticated
  using (
    bucket_id <> 'topic-homework-attempts'
    or (
      not public.auth_requires_manual_topic_homework()
      and not exists (
        select 1
          from public.topic_homework_attempt_files f
         where f.storage_path = objects.name
           and f.photo_task_number is not null
      )
    )
  )
  with check (
    bucket_id <> 'topic-homework-attempts'
    or (
      not public.auth_requires_manual_topic_homework()
      and not exists (
        select 1
          from public.topic_homework_attempt_files f
         where f.storage_path = objects.name
           and f.photo_task_number is not null
      )
    )
  );

-- RPC остаются последним рубежом, даже если кто-то вызовет их напрямую.
create or replace function public.topic_homework_start_attempt(p_homework_id uuid)
returns uuid
language plpgsql
set search_path = public, pg_temp
as $function$
declare
  v_student uuid := public.auth_student_id();
  v_id uuid;
begin
  if public.auth_requires_manual_topic_homework() then
    raise exception 'MANUAL_HOMEWORK_SUBMISSION_REQUIRED' using errcode = '42501';
  end if;

  if v_student is null then
    raise exception 'Только ученик может создать попытку' using errcode = 'insufficient_privilege';
  end if;

  select a.id into v_id
    from public.topic_homework_attempts a
   where a.homework_id = p_homework_id
     and a.student_id = v_student
     and a.status in ('draft', 'submitted')
   limit 1;
  if v_id is not null then
    return v_id;
  end if;

  insert into public.topic_homework_attempts (homework_id, student_id, attempt_number)
  values (p_homework_id, v_student, 1)
  returning id into v_id;

  return v_id;
end
$function$;

create or replace function public.topic_homework_submit_attempt(p_attempt_id uuid)
returns void
language plpgsql
set search_path = public, pg_temp
as $function$
begin
  if public.auth_requires_manual_topic_homework() then
    raise exception 'MANUAL_HOMEWORK_SUBMISSION_REQUIRED' using errcode = '42501';
  end if;

  update public.topic_homework_attempts
     set status = 'submitted', submitted_at = now()
   where id = p_attempt_id
     and status = 'draft';

  if not found then
    raise exception 'Попытка не найдена, уже сдана или нет прав';
  end if;

  begin
    perform public.notify_homework_submitted(p_attempt_id);
  exception when others then
    raise warning 'Уведомление о сдаче % не создано: % — %', p_attempt_id, sqlstate, sqlerrm;
  end;
end
$function$;

create or replace function public.topic_homework_submit_incomplete_photos(p_attempt_id uuid)
returns void
language plpgsql
set search_path = ''
as $function$
begin
  if public.auth_requires_manual_topic_homework() then
    raise exception 'MANUAL_HOMEWORK_SUBMISSION_REQUIRED' using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.topic_homework_attempts a
    where a.id = p_attempt_id and a.student_id = public.auth_student_id()
      and a.status = 'draft' and cardinality(a.photo_task_numbers) > 0
  ) then
    raise exception 'Черновик работы с фото не найден.';
  end if;

  perform set_config('app.topic_homework_incomplete_photos', p_attempt_id::text, true);
  perform public.topic_homework_submit_attempt(p_attempt_id);
  perform set_config('app.topic_homework_incomplete_photos', '', true);
end
$function$;

create or replace function public.student_work_plan_repeat_homework_start(p_item_id uuid, p_homework_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_student uuid := public.auth_student_id();
  v_topic uuid;
  v_attempt uuid;
  v_id uuid := gen_random_uuid();
begin
  if public.auth_requires_manual_topic_homework() then
    raise exception 'MANUAL_HOMEWORK_SUBMISSION_REQUIRED' using errcode = '42501';
  end if;

  select h.topic_id into v_topic
    from public.student_work_plan_items i
    join public.topic_homework h on h.id = i.homework_id
   where i.id = p_item_id
     and h.id = p_homework_id
     and i.criterion = 'homework'
     and not h.autocheck
     and h.is_published;

  if v_student is null or v_topic is null
     or not public._work_plan_item_access(p_item_id, v_topic, true)
     or public.topic_homework_is_timed(p_homework_id) then
    raise exception 'Повторение недоступно' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_student::text || ':' || p_homework_id::text, 1126));

  select a.id into v_attempt
    from public.student_work_plan_homework_attempts x
    join public.topic_homework_attempts a on a.id = x.attempt_id
   where x.item_id = p_item_id
     and a.status in ('draft', 'submitted', 'accepted')
   order by a.attempt_number desc
   limit 1;

  if v_attempt is not null then return v_attempt; end if;

  if exists (
    select 1 from public.topic_homework_attempts a
     where a.homework_id = p_homework_id
       and a.student_id = v_student
       and a.status in ('draft', 'submitted')
  ) then
    raise exception 'Сначала завершите текущую попытку по этому ДЗ' using errcode = 'check_violation';
  end if;

  perform set_config('app.work_plan_repeat_attempt', v_id::text || ':' || p_item_id::text, true);
  insert into public.topic_homework_attempts (id, homework_id, student_id, attempt_number)
  values (v_id, p_homework_id, v_student, 1);
  perform set_config('app.work_plan_repeat_attempt', '', true);

  insert into public.student_work_plan_homework_attempts (attempt_id, item_id)
  values (v_id, p_item_id);

  return v_id;
end
$function$;

-- Гильфанов Амир Айратович: только ручная сдача ЦДЗ преподавателю.
insert into public.student_homework_submission_restrictions (profile_id, message, reason)
select
  p.id,
  'Выполненные задания необходимо передавать преподавателю лично для проверки. Сдача работ через Альмирон для вашего аккаунта временно недоступна.',
  'Индивидуальный режим ручной сдачи ЦДЗ'
from public.profiles p
where p.id = '33161fe9-02fe-40ab-99c2-6b8f50f53345'::uuid
  and p.role = 'student'
on conflict (profile_id) do update
  set message = excluded.message,
      reason = excluded.reason;
