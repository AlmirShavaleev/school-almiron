set local lock_timeout = '3s';
set local statement_timeout = '20s';

-- Most topics do not have the autocheck solution gate. Resolve that case in
-- the set query instead of calling the security-definer helper for each topic.
-- The helper still decides every gated case, including inherited settings.
create or replace function public.student_tmi_solution_topics()
returns uuid[]
language sql
stable security definer
set search_path = public, pg_temp
as $$
  with candidates as materialized (
    select c.topic_id
      from public.student_candidate_topics() c(topic_id)
  ),
  accepted_topics as materialized (
    select distinct h.topic_id
      from public.topic_homework_attempts a
      join public.topic_homework h on h.id = a.homework_id
     where a.student_id = (select public.auth_student_id())
       and a.status = 'accepted'
  )
  select coalesce(array_agg(c.topic_id), '{}'::uuid[])
    from candidates c
    join public.topics t on t.id = c.topic_id
    left join public.topics source on source.id = t.source_topic_id
   where (case
      when (select auth.uid()) is not null
        and not (coalesce(t.autocheck_solutions_after_finish, false)
                 or coalesce(source.autocheck_solutions_after_finish, false))
      then true
      else public.topic_autocheck_solutions_unlocked(c.topic_id)
    end)
    and ((select exists (
           select 1 from public.app_feature_flags f
            where f.key = 'read_only_mode' and f.enabled
         ))
      or not exists (select 1 from public.topic_homework h where h.topic_id = c.topic_id)
      or c.topic_id in (select a.topic_id from accepted_topics a));
$$;