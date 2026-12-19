-- Review only. Replace the existing invoker RPC in place, retaining its owner and ACL.
-- Never create a new public overload if the target signature is missing.
begin;
set local lock_timeout = '1s';
do $guard$
begin
  if not exists (
    select 1 from pg_proc
    where oid = 'public.get_catalog_section_task_counts_by_source(text,text,text)'::regprocedure
      and not prosecdef
  ) then raise exception 'Unexpected catalog count function'; end if;
end
$guard$;

CREATE OR REPLACE FUNCTION public.get_catalog_section_task_counts_by_source(p_subject text, p_exam_type text, p_source text)
 RETURNS TABLE(section_id uuid, task_count bigint, completed_count bigint)
 LANGUAGE sql
 STABLE SECURITY INVOKER
AS $function$
  with links as (
    select distinct parent.id as section_id, tt.task_id
    from public.catalog_task_topics tt
    join public.catalog_topics leaf   on leaf.id = tt.topic_id
    join public.catalog_topics parent on parent.id = leaf.parent_id
    join public.catalog_tasks t       on t.id = tt.task_id
    where tt.source is not distinct from p_source
      and tt.is_primary
      and t.subject = p_subject
      and t.exam_type = p_exam_type
      and t.is_published = true
  )
  select l.section_id, count(distinct l.task_id)::bigint,
     count(distinct l.task_id) filter (where l.task_id in (
       select ctp.task_id from public.catalog_task_progress ctp
       where ctp.user_id = (select auth.uid()) and ctp.is_completed
     ))::bigint
  from links l
  group by grouping sets ((l.section_id), ());
$function$;

commit;
