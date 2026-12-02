-- Review and apply before deploying the Edge Function and frontend.
begin;
-- Only this reviewer-checked entry point may create jobs for browser callers.
-- Old bulk clients otherwise pre-create every row before they see a billing error.
revoke execute on function public.topic_homework_ai_request_check(uuid) from public, anon, authenticated;

create or replace function public.topic_homework_ai_request_once(p_attempt_id uuid, p_previous_job_id uuid)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare
  latest uuid;
begin
  if auth.uid() is null or not coalesce(public.topic_homework_attempt_can_review(p_attempt_id), false) then
    raise exception 'Нет прав на проверку этой работы' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_attempt_id::text, 0));
  select id into latest from public.topic_homework_ai_jobs
    where attempt_id = p_attempt_id order by created_at desc, id desc limit 1;
  if latest is not null and latest is distinct from p_previous_job_id then
    return latest;
  end if;
  return public.topic_homework_ai_request_check(p_attempt_id);
end $$;
revoke all on function public.topic_homework_ai_request_once(uuid,uuid) from public, anon;
grant execute on function public.topic_homework_ai_request_once(uuid,uuid) to authenticated;
commit;
