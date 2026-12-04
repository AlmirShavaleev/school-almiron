-- Serialise creation for the same attempt. Keep the existing permissions and
-- return the same active job to concurrent callers.
create or replace function public.topic_homework_ai_request_check(p_attempt_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_job_id uuid;
  v_status text;
begin
  if not public.topic_homework_attempt_can_review(p_attempt_id) then
    raise exception 'Нет прав на проверку этой работы';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_attempt_id::text, 0));
  perform public.topic_homework_ai_expire_stale_jobs(array[p_attempt_id]);

  select id into v_job_id from public.topic_homework_ai_jobs
   where attempt_id = p_attempt_id and status in ('pending', 'processing');
  if v_job_id is not null then return v_job_id; end if;

  select status into v_status from public.topic_homework_attempts where id = p_attempt_id;
  if v_status is null then raise exception 'Работа не найдена'; end if;
  if v_status = 'draft' then raise exception 'Работа ещё не сдана — проверять нечего'; end if;

  insert into public.topic_homework_ai_jobs (attempt_id, requested_by)
  values (p_attempt_id, auth.uid())
  returning id into v_job_id;
  return v_job_id;
end;
$$;
revoke execute on function public.topic_homework_ai_request_check(uuid) from public, anon;
grant execute on function public.topic_homework_ai_request_check(uuid) to authenticated;

-- Commit the review and its findings together. The claim timestamp fences off
-- workers whose job was already recovered or completed.
create function public.topic_homework_ai_finish(
  p_job_id uuid, p_started_at timestamptz, p_result jsonb, p_findings jsonb
) returns boolean
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_result public.topic_homework_ai_jobs;
begin
  v_result := jsonb_populate_record(null::public.topic_homework_ai_jobs, p_result);
  update public.topic_homework_ai_jobs
     set status = 'done', completed_at = now(), provider = v_result.provider, model = v_result.model,
         readable = v_result.readable, suggested_score = v_result.suggested_score, confidence = v_result.confidence,
         summary = v_result.summary, tasks = v_result.tasks, dropped_findings = v_result.dropped_findings,
         reference_state = v_result.reference_state, reference_chars = v_result.reference_chars,
         worksheet_state = v_result.worksheet_state, worksheet_chars = v_result.worksheet_chars,
         last_error = v_result.last_error, input_tokens = v_result.input_tokens, output_tokens = v_result.output_tokens
   where id = p_job_id and status = 'processing' and started_at = p_started_at;
  if not found then return false; end if;

  if p_result ? 'grading' then
    update public.topic_homework_ai_jobs
       set points_total = (p_result->>'points_total')::numeric, points_max = (p_result->>'points_max')::numeric,
           grade_table = nullif(p_result->'grade_table', 'null'::jsonb), grading = p_result->>'grading'
     where id = p_job_id;
  end if;

  insert into public.topic_homework_ai_findings
    (job_id, file_id, page, position, rect_x, rect_y, rect_w, rect_h, category, text, task)
  select p_job_id, f.file_id, f.page, f.position, f.rect_x, f.rect_y, f.rect_w, f.rect_h, f.category, f.text, f.task
    from jsonb_populate_recordset(null::public.topic_homework_ai_findings, p_findings) f;
  return true;
end;
$$;
revoke all on function public.topic_homework_ai_finish(uuid, timestamptz, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.topic_homework_ai_finish(uuid, timestamptz, jsonb, jsonb) to service_role;
