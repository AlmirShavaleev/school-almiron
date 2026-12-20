-- Shares the dispatch secret and device/session cleanup with the student scheduler.
select cron.schedule('almiron-admin-push','* * * * *',$job$
  delete from school_push.admin_jobs where created_at<now()-interval '7 days' and next_at is null;
  select net.http_post(url:='https://kthfozyfruorwjhvvsbw.supabase.co/functions/v1/student-push',
    headers:=jsonb_build_object('Content-Type','application/json','x-student-push', (select decrypted_secret from vault.decrypted_secrets where name='almiron_student_push_dispatch')),
    body:='{"action":"dispatch-admin"}'::jsonb,timeout_milliseconds:=45000)
    where exists (select from school_push.admin_jobs where next_at<=now());
$job$);
