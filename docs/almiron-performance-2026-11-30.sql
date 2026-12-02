-- Read-only. Run in the SQL editor with a role permitted to read perf_events.
-- Returned rows contain aggregates only. Use two comparable traffic windows
-- and change the UTC bounds before running each query. Browser RUM is sampled.
with bounds as (
  select '2026-11-30 06:57+00'::timestamptz as since, '2026-11-30 07:57+00'::timestamptz as until
),
minutes as (
  select generate_series(date_trunc('minute', since),
    date_trunc('minute', until - interval '1 microsecond'), interval '1 minute') as minute
  from bounds
),
agg as (
  select date_trunc('minute', e.at) as minute,
    count(*) filter (where e.kind = 'api') as sampled_api_requests,
    count(distinct e.profile_id) as sampled_active_students
  from public.perf_events e, bounds b
  where e.at >= b.since and e.at < b.until and e.role = 'student'
  group by 1
)
select m.minute at time zone 'Europe/Moscow' as minute_msk,
  coalesce(a.sampled_api_requests, 0) as sampled_api_requests,
  coalesce(a.sampled_active_students, 0) as sampled_active_students
from minutes m left join agg a using (minute)
order by m.minute;

with bounds as (
  select '2026-11-30 06:57+00'::timestamptz as since, '2026-11-30 07:57+00'::timestamptz as until
),
events as (
  select e.kind,
    case
      when e.kind = 'api' and e.label ~ '^(GET|POST|PUT|PATCH|DELETE|HEAD) /(rest/v1/(rpc/)?[a-zA-Z0-9_-]+|functions/v1/[a-zA-Z0-9_-]+|auth/v1/[a-zA-Z0-9_-]+|storage/v1/(object(/sign|/public)?|bucket))$'
        then e.label
      when e.kind = 'nav' and e.label in ('ready home', 'ready course', 'ready lesson', 'submit homework ok', 'submit homework failed')
        then e.label
      when e.kind = 'nav' and e.label ~ '^(ttfb|dcl|lcp) (/[A-Za-z0-9_:/-]*)$'
        then split_part(e.label, ' ', 1)
      when e.kind = 'route' and e.label in ('/student','/my-course/:id','/my-course/:id/topic/:id','/my-homework')
        then e.label
      else 'other'
    end as label,
    e.ms, e.status, e.profile_id
  from public.perf_events e, bounds b
  where e.at >= b.since and e.at < b.until and e.role = 'student'
)
select kind,label,count(*) as sample_count,count(distinct profile_id) as students,
  count(*) filter (where ms > 0 and ms < 600000 and (kind <> 'api' or status between 200 and 399)) as timed_samples,
  round(percentile_disc(0.50) within group (order by ms) filter (where ms > 0 and ms < 600000 and (kind <> 'api' or status between 200 and 399))) as p50_ms,
  round(percentile_disc(0.95) within group (order by ms) filter (where ms > 0 and ms < 600000 and (kind <> 'api' or status between 200 and 399))) as p95_ms,
  round(percentile_disc(0.99) within group (order by ms) filter (where ms > 0 and ms < 600000 and (kind <> 'api' or status between 200 and 399))) as p99_ms,
  count(*) filter (where status = 0) as network_errors,
  count(*) filter (where status between 400 and 499) as http_4xx,
  count(*) filter (where status >= 500) as http_5xx
from events
where label <> 'other'
group by 1,2
order by kind,p95_ms desc;

with bounds as (
  select '2026-11-30 06:57+00'::timestamptz as since, '2026-11-30 07:57+00'::timestamptz as until
)
select status, count(*) as events
from public.perf_events e, bounds b
where e.at >= b.since and e.at < b.until and e.role = 'student' and e.kind = 'api'
  and (e.status = 0 or e.status >= 400)
group by status order by events desc;
