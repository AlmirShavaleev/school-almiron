-- No initial recipients or backfill. Only an operator may select one profile.
set local lock_timeout = '2s';
create table school_push.admin_recipient (
  profile_id uuid primary key references public.profiles(id) on delete cascade
);
create unique index single_admin_recipient on school_push.admin_recipient ((true));
alter table school_push.admin_recipient enable row level security;

-- A browser endpoint belongs to one profile and one set of event types.
alter table school_push.devices
  add column submitted boolean not null default false,
  add column resubmitted boolean not null default false,
  drop constraint devices_check,
  add constraint devices_check check ((assigned or reviewed) <> (submitted or resubmitted));

create table school_push.admin_jobs (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references school_push.devices on delete cascade,
  attempt_id uuid not null references public.topic_homework_attempts(id) on delete cascade,
  created_at timestamptz not null default now(),
  next_at timestamptz default now(),
  attempts integer not null default 0,
  outcome text,
  unique (device_id, attempt_id)
);
create index on school_push.admin_jobs(attempt_id);
create index on school_push.admin_jobs(next_at) where next_at is not null;
alter table school_push.admin_jobs enable row level security;
revoke all on school_push.admin_recipient, school_push.admin_jobs from public, anon, authenticated;

-- The administrative review queue covers all courses. Only a transition
-- into submitted creates an event. Automatic checks never need manual review.
create function school_push.enqueue_submission() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op='UPDATE' and old.status is not distinct from new.status then return new; end if;
  insert into school_push.admin_jobs(device_id,attempt_id)
    select d.id,new.id from school_push.admin_recipient r
    join public.profiles p on p.id=r.profile_id and p.role='admin'
    join school_push.devices d on d.profile_id=p.id
    join public.topic_homework h on h.id=new.homework_id and h.is_published and h.autocheck is not true
    where case when new.attempt_number>1 then d.resubmitted else d.submitted end
    on conflict do nothing;
  return new;
exception when others then
  raise warning 'admin push enqueue failed (%)', sqlstate;
  return new;
end $$;
revoke all on function school_push.enqueue_submission() from public, anon, authenticated;
create trigger admin_push_submission after insert or update of status on public.topic_homework_attempts
  for each row when (new.status='submitted') execute function school_push.enqueue_submission();

-- Recheck access after commit. Never send names, scores or attempt contents.
create function school_push.claim_admin() returns table (
  job uuid, device uuid, endpoint text, p256dh text, auth_key text, kind text, attempt int
) language sql set search_path = pg_catalog, public, pg_temp as $$
  with batch as materialized (
    select j.* from school_push.admin_jobs j
    where j.next_at<=now() order by j.next_at,j.id limit 8 for update skip locked
  ), eligible as materialized (
    select b.id,d.endpoint,d.p256dh,d.auth_key,
      case when a.attempt_number>1 then 'resubmitted' else 'submitted' end as kind
    from batch b
    join school_push.devices d on d.id=b.device_id
    join school_push.admin_recipient r on r.profile_id=d.profile_id
    join public.profiles p on p.id=r.profile_id and p.role='admin'
    join auth.sessions se on se.user_id=p.id and se.id=d.session_id
      and (se.not_after is null or se.not_after>now())
    join public.topic_homework_attempts a on a.id=b.attempt_id and a.status='submitted'
    join public.topic_homework h on h.id=a.homework_id and h.is_published and h.autocheck is not true
    where b.created_at>now()-interval '6 hours' and b.attempts<4
      and public.course_of_topic(h.topic_id) is not null
      and case when a.attempt_number>1 then d.resubmitted else d.submitted end
      and not exists (select from public.topic_homework_attempts newer
        where newer.student_id=a.student_id and newer.homework_id=a.homework_id
          and newer.attempt_number>a.attempt_number and newer.status<>'draft')
  ), leased as (
    update school_push.admin_jobs j set attempts=j.attempts+1,
      next_at=case when e.id is not null then now()+interval '3 minutes' end,
      outcome=case when e.id is null then 'skipped' else 'sending' end
    from batch b left join eligible e on b.id=e.id
    where j.id=b.id returning j.id,j.device_id,j.attempts
  )
  select l.id,l.device_id,e.endpoint,e.p256dh,e.auth_key,e.kind,l.attempts
  from leased l join eligible e on e.id=l.id
$$;
revoke all on function school_push.claim_admin() from public, anon, authenticated;
