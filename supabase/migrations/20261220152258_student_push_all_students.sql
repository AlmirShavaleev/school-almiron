-- Admission is evaluated at registration and again at delivery.
-- A profile being eligible never creates a subscription or a notification.
set local lock_timeout = '2s';

alter table school_push.devices
  drop constraint devices_profile_id_fkey,
  add constraint devices_profile_id_fkey foreign key (profile_id)
    references public.profiles(id) on delete cascade;

-- Preserve the original single-profile list for a reversible rollout.
alter table school_push.audience rename to pilot_audience;
create view school_push.audience with (security_invoker = true) as
  select s.profile_id
    from public.students s
    join public.profiles p on p.id=s.profile_id
   where s.is_active and p.role='student';
revoke all on school_push.audience from public, anon, authenticated;
