-- Apply through the reviewed migration workflow. The existing staff-only RLS
-- policy covers this field, and the finish RPC remains service-role-only.
alter table public.topic_homework_ai_jobs
  add column integrity_assessment jsonb
  check (integrity_assessment is null or coalesce(
    jsonb_typeof(integrity_assessment) = 'object'
    and integrity_assessment->>'level' in ('no_signals', 'review', 'visible_ai_signals', 'insufficient')
    and jsonb_typeof(integrity_assessment->'evidence') = 'array', false
  ));

create or replace function public.topic_homework_ai_finish(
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
         summary = v_result.summary, integrity_assessment = v_result.integrity_assessment,
         tasks = v_result.tasks, dropped_findings = v_result.dropped_findings,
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
