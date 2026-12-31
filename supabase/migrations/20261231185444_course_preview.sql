-- Previewing a template or its class uses the caller's existing RLS policies.
-- No role switch, group membership, student id, or change to student policies.
create or replace function public.can_preview_course(p_course_id uuid, p_topic_id uuid default null)
returns boolean
language sql stable security invoker set search_path = public, pg_temp
as $$
  select auth.uid() is not null
     and coalesce(public.get_my_role()::text, '') in ('teacher', 'admin', 'owner')
     and public.course_is_teacher_staff(p_course_id) is true
     and exists (select 1 from public.courses c where c.id = p_course_id)
     and (p_topic_id is null or exists (
       select 1 from public.topics t join public.modules m on m.id = t.module_id
        where t.id = p_topic_id and m.course_id = p_course_id
     ));
$$;

-- Use only staff projections already available to this caller. Never accept
-- reference answers, scoring rules or a student identity from the browser.
create or replace function public.course_preview_autocheck(
  p_course_id uuid, p_topic_id uuid, p_task_id uuid, p_answer text
) returns boolean
language plpgsql stable security invoker set search_path = public, pg_temp
as $$
declare
  task jsonb;
  raw text := btrim(coalesce(p_answer, ''));
  verdict boolean;
begin
  if p_topic_id is null or public.can_preview_course(p_course_id, p_topic_id) is not true then
    raise exception 'ACCESS_DENIED' using errcode = '42501';
  end if;
  select value into task from jsonb_array_elements(public.topic_autocheck_state(p_topic_id)->'tasks')
    where value->>'id' = p_task_id::text;
  if task is null then
    raise exception 'ACCESS_DENIED' using errcode = '42501';
  end if;
  if raw = '' or length(raw) > 200 then
    raise exception 'AUTOCHECK_FORMAT: введите ответ' using errcode = '22023';
  end if;
  verdict := public.autocheck_answer_correct(task->>'answer_type', (task->>'answer_value')::numeric,
    (task->>'answer_tol')::numeric, task->>'answer_text', (task->>'digits_any_order')::boolean, raw);
  if verdict is null then
    raise exception 'AUTOCHECK_FORMAT: проверьте формат ответа' using errcode = '22023';
  end if;
  return verdict;
end;
$$;

create or replace function public.course_preview_test(
  p_course_id uuid, p_topic_id uuid, p_assignment_id uuid, p_answers jsonb
) returns table(item_id uuid, points integer)
language plpgsql stable security invoker set search_path = public, pg_temp
as $$
begin
  if p_topic_id is null or public.can_preview_course(p_course_id, p_topic_id) is not true
     or not exists (select 1 from public.topic_test_assignments a
                    where a.id = p_assignment_id and a.topic_id = p_topic_id) then
    raise exception 'ACCESS_DENIED' using errcode = '42501';
  end if;
  return query
    -- topic_test_score_item is private to the submission path. Keep its
    -- dispatch rules in sync via the parity test, without granting EXECUTE.
    select i.id, case
      when btrim(a.raw) = '' then 0
      when i.partial_type in ('matching', 'multi_choice') then
        least(public.score_auto_answer(a.raw, i.answer_text, i.partial_type), i.max_points)
      when public.normalize_answer_digits(i.answer_text) <> '' then
        case when public.score_auto_answer(a.raw, i.answer_text, null) = 1 then i.max_points else 0 end
      when public.normalize_variant_answer(a.raw) = public.normalize_variant_answer(i.answer_text)
        then i.max_points::integer
      else 0
    end
    from public.topic_test_assignment_items(p_assignment_id) i
    cross join lateral (select coalesce(p_answers->>i.id::text, '') as raw) a;
end;
$$;

revoke all on function public.can_preview_course(uuid,uuid),
  public.course_preview_autocheck(uuid,uuid,uuid,text),
  public.course_preview_test(uuid,uuid,uuid,jsonb) from public, anon;
grant execute on function public.can_preview_course(uuid,uuid),
  public.course_preview_autocheck(uuid,uuid,uuid,text),
  public.course_preview_test(uuid,uuid,uuid,jsonb) to authenticated;
