-- Run once after review. No notifications are backfilled. No browser grants.
set local lock_timeout = '2s';
create schema school_push;
revoke all on schema school_push from public, anon, authenticated;
-- Single-account pilot. No initial recipients, even on a fresh install.
create table school_push.audience (
  profile_id uuid primary key references public.profiles(id) on delete cascade
);
create unique index single_pilot on school_push.audience ((true));
alter table school_push.audience enable row level security;
create table school_push.devices (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references school_push.audience(profile_id) on delete cascade,
  session_id uuid not null,
  endpoint text not null unique check (length(endpoint) between 20 and 2048),
  p256dh text not null, auth_key text not null,
  assigned boolean not null, reviewed boolean not null,
  updated_at timestamptz not null default now(),
  check (assigned or reviewed)
);
create index on school_push.devices(profile_id);
create index on school_push.devices(session_id);
create table school_push.jobs (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references school_push.devices on delete cascade,
  homework_id uuid not null references public.topic_homework(id) on delete cascade,
  review_id uuid references public.topic_homework_reviews(id) on delete cascade,
  created_at timestamptz not null default now(),
  next_at timestamptz default now(),
  attempts integer not null default 0,
  outcome text,
  unique nulls not distinct (device_id, homework_id, review_id)
);
create index on school_push.jobs(next_at) where next_at is not null;
create index on school_push.jobs(homework_id);
create index on school_push.jobs(review_id) where review_id is not null;
alter table school_push.devices enable row level security;
alter table school_push.jobs enable row level security;
revoke all on all tables in schema school_push from public, anon, authenticated;

-- The existing publication procedure selects the class, skips backfills and
-- excludes tests. A progress unlock may expose a previously published lesson.
create function school_push.enqueue() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  pupil uuid;
  hw uuid;
  review uuid;
begin
  if tg_table_name = 'topic_homework_digest' then
    if not exists (select from school_push.devices where profile_id=new.profile_id) then return new; end if;
    pupil := new.student_id;
    hw := new.homework_id;
  elsif tg_table_name = 'topic_unlock_events' then
    pupil := new.student_id;
    select id into hw from public.topic_homework where topic_id = new.topic_id and is_published;
  elsif tg_table_name = 'topic_homework_reviews' then
    -- Autocheck records a review by the student. Only staff verdicts count.
    if not exists (select from public.profiles where id = new.reviewer_id
        and role in ('teacher','curator','admin','owner')) then return new; end if;
    review := new.id;
    select student_id, homework_id into pupil, hw
      from public.topic_homework_attempts where id = new.attempt_id;
  end if;
  insert into school_push.jobs(device_id,homework_id,review_id)
    select d.id,h.id,review from school_push.devices d
    join public.profiles p on p.id=d.profile_id and p.role='student'
    join public.students s on s.profile_id=p.id and s.id=pupil and s.is_active
    join public.topic_homework h on h.id=hw and h.is_published
    join public.topics t on t.id=h.topic_id
    where (review is not null and d.reviewed)
       or (review is null and d.assigned and t.kind not in ('check','control'))
    on conflict (device_id,homework_id,review_id) do update
      set created_at=now(), next_at=now(), outcome=null, attempts=0
      where jobs.outcome='skipped' and tg_table_name='topic_unlock_events';
  return new;
exception when others then
  -- A notification error must not roll back a publication or teacher review.
  raise warning 'student push enqueue failed (%)', sqlstate;
  return new;
end $$;
revoke all on function school_push.enqueue() from public, anon, authenticated;
create trigger student_push_homework after insert on public.topic_homework_digest
  for each row execute function school_push.enqueue();
create trigger student_push_unlock after insert on public.topic_unlock_events
  for each row execute function school_push.enqueue();
create trigger student_push_review after insert on public.topic_homework_reviews
  for each row execute function school_push.enqueue();

-- Recheck access after commit, including scheduled/progress locks. Keep job
-- leases short and never hold a transaction open during network requests.
create function school_push.claim() returns table (
  job uuid, device uuid, endpoint text, p256dh text, auth_key text,
  kind text, attempt int
) language sql set search_path = pg_catalog, public, pg_temp as $$
  with batch as materialized (
    select j.* from school_push.jobs j
    where j.next_at <= now() order by j.next_at, j.id
    limit 8 for update skip locked
  ), eligible as materialized (
    select b.id, d.endpoint, d.p256dh, d.auth_key
    from batch b
    join school_push.devices d on d.id=b.device_id
    join school_push.audience au on au.profile_id=d.profile_id
    join auth.sessions se on se.id=d.session_id and se.user_id=d.profile_id
      and (se.not_after is null or se.not_after>now())
    join public.profiles p on p.id=d.profile_id and p.role='student'
    join public.students s on s.profile_id=p.id and s.is_active
    join public.topic_homework h on h.id=b.homework_id and h.is_published
    join public.topics t on t.id=h.topic_id
    join public.modules m on m.id=t.module_id
    where b.created_at > now()-interval '6 hours' and b.attempts<4
      and exists (select from public.group_students gs join public.groups g on g.id=gs.group_id
                  where gs.student_id=s.id and g.course_id=m.course_id)
      and public.subscription_access_ok(s.id,m.course_id)
      and case when public.course_is_progress(m.course_id) then
          exists (select from public._progress_state(m.course_id,array[s.id]) ps where ps.topic_id=t.id and ps.open)
        else public.topic_open_now(t.is_open,t.available_from) end
      and case when b.review_id is null then d.assigned
          and (h.opens_at is null or h.opens_at<=now()) and (h.closes_at is null or h.closes_at>now())
          and not exists (
          select from public.topic_homework_attempts a
          where a.homework_id=h.id and a.student_id=s.id and a.status<>'draft')
        else d.reviewed and exists (
          select from public.topic_homework_reviews r join public.topic_homework_attempts a on a.id=r.attempt_id
          where r.id=b.review_id and a.homework_id=h.id and a.student_id=s.id
            and a.status::text=r.decision::text
            and not exists (select from public.topic_homework_attempts newer where newer.student_id=s.id
              and newer.homework_id=h.id and newer.attempt_number>a.attempt_number and newer.status<>'draft')) end
  ), leased as (
    update school_push.jobs j set
      attempts=j.attempts+1,
      next_at=case when e.id is not null then now()+interval '3 minutes' end,
      outcome=case when e.id is null then 'skipped' else 'sending' end
    from batch b left join eligible e on b.id=e.id
    where j.id=b.id
    returning j.id,j.device_id,j.review_id,j.attempts
  )
  select l.id,l.device_id,e.endpoint,e.p256dh,e.auth_key,
         case when l.review_id is null then 'assigned' else 'reviewed' end,l.attempts
  from leased l join eligible e on e.id=l.id
$$;
revoke all on function school_push.claim() from public, anon, authenticated;
