-- Operator only. Run after deploying student-push, with an empty audience.
do $setup$
begin
  if not exists (select from vault.secrets where name='almiron_student_push_dispatch') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32),'hex'),'almiron_student_push_dispatch');
  end if;
end $setup$;

select cron.schedule('almiron-student-push','* * * * *',$job$
  delete from school_push.devices d
    where not exists (select from auth.sessions s where s.id=d.session_id and s.user_id=d.profile_id
                       and (s.not_after is null or s.not_after>now()));
  delete from school_push.jobs where created_at<now()-interval '7 days' and next_at is null;
  select net.http_post(url:='https://kthfozyfruorwjhvvsbw.supabase.co/functions/v1/student-push',
    headers:=jsonb_build_object('Content-Type','application/json','x-student-push', (select decrypted_secret from vault.decrypted_secrets where name='almiron_student_push_dispatch')),
    body:='{"action":"dispatch"}'::jsonb,timeout_milliseconds:=45000)
    where exists (select from school_push.jobs where next_at<=now());
$job$);
