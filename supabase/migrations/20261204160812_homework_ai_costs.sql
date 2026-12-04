-- One row per outbound homework AI call. Grouping by operation_id preserves
-- multiple calls per check and distinct executions of the same benchmark.
create table public.homework_ai_requests (
  id uuid primary key,
  operation_id uuid not null,
  operation text not null check (operation in ('check', 'benchmark', 'rewrite')),
  attempt_id uuid references public.topic_homework_attempts(id) on delete set null,
  job_id uuid references public.topic_homework_ai_jobs(id) on delete set null,
  benchmark_run_id text,
  purpose text not null check (purpose in ('grade', 'solution_pdf', 'worksheet_pdf', 'criteria_pdf', 'comment')),
  call_number integer not null check (call_number > 0),
  provider text not null,
  upstream_provider text,
  requested_model text not null,
  model text not null,
  started_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz,
  status text not null default 'pending' check (status in ('pending', 'success', 'http_error', 'provider_error', 'transport_error', 'duplicate')),
  http_status integer,
  provider_request_id text,
  generation_id text,
  input_tokens bigint check (input_tokens >= 0),
  output_tokens bigint check (output_tokens >= 0),
  cost_usd numeric check (cost_usd >= 0 and cost_usd < 'Infinity'::numeric),
  cost_source text check (cost_source in ('openrouter', 'estimate')),
  tariff_id uuid,
  check ((cost_usd is null) = (cost_source is null))
);

create unique index homework_ai_requests_generation_idx on public.homework_ai_requests(provider, generation_id)
  where generation_id is not null and status <> 'duplicate';
create index homework_ai_requests_started_idx on public.homework_ai_requests(started_at desc);
create index homework_ai_requests_operation_idx on public.homework_ai_requests(operation_id, started_at);
create index homework_ai_requests_attempt_idx on public.homework_ai_requests(attempt_id, started_at desc) where attempt_id is not null;
create index homework_ai_requests_job_idx on public.homework_ai_requests(job_id) where job_id is not null;

-- Snapshot of an exact, verified OpenRouter endpoint tariff for the account.
-- Rates are USD per token. Only onboard endpoints with the reviewed pricing
-- basis below (no separate image, request, routing or other surcharges).
create table public.homework_ai_tariffs (
  id uuid primary key default gen_random_uuid(),
  model text not null,
  upstream_provider text not null check (upstream_provider = lower(upstream_provider)),
  input_kind text not null check (input_kind in ('text', 'vision')),
  input_usd_per_token numeric not null check (input_usd_per_token >= 0 and input_usd_per_token < 'Infinity'::numeric),
  output_usd_per_token numeric not null check (output_usd_per_token >= 0 and output_usd_per_token < 'Infinity'::numeric),
  source_url text not null check (source_url like 'https://openrouter.ai/%'),
  verified_at timestamptz not null,
  expires_at timestamptz not null check (expires_at > verified_at and expires_at <= verified_at + interval '24 hours'),
  unique (model, upstream_provider, input_kind, verified_at)
);
alter table public.homework_ai_requests add foreign key (tariff_id) references public.homework_ai_tariffs(id);
alter table public.homework_ai_requests enable row level security;
alter table public.homework_ai_tariffs enable row level security;
revoke all on table public.homework_ai_requests, public.homework_ai_tariffs from public, anon, authenticated, service_role;
grant select on table public.homework_ai_requests to authenticated;
grant select, insert, update on table public.homework_ai_requests to service_role;
grant select, insert on table public.homework_ai_tariffs to service_role;
create policy homework_ai_expenses_admin_read on public.homework_ai_requests for select to authenticated
  using ((select public.is_admin_or_owner()) is true);

create function public.homework_ai_request_start(p_request jsonb) returns void
language sql security invoker set search_path = '' as $$
  insert into public.homework_ai_requests
    (id, operation_id, operation, attempt_id, job_id, benchmark_run_id, purpose, call_number, provider, requested_model, model)
  select r.id, r.operation_id, r.operation, r.attempt_id, r.job_id, r.benchmark_run_id,
         r.purpose, r.call_number, r.provider, r.requested_model, r.requested_model
    from jsonb_populate_record(null::public.homework_ai_requests, p_request) r
  on conflict (id) do nothing;
$$;

create function public.homework_ai_request_finish(p_id uuid, p_response jsonb, p_estimate_kind text default null)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  v_start public.homework_ai_requests;
  v_response public.homework_ai_requests;
  v_tariff public.homework_ai_tariffs;
  v_cost numeric;
  v_source text;
begin
  select * into v_start from public.homework_ai_requests
    where id = p_id and status = 'pending' for update;
  if not found then return; end if;

  v_response := jsonb_populate_record(null::public.homework_ai_requests, p_response);
  if v_start.provider = 'openrouter.ai' then
    v_cost := v_response.cost_usd;
    if v_cost is not null then
      v_source := 'openrouter';
    elsif v_response.status = 'success' and p_estimate_kind is not null
      and v_response.input_tokens is not null and v_response.output_tokens is not null then
      select * into v_tariff from public.homework_ai_tariffs t
        where t.model = v_response.model and t.upstream_provider = v_response.upstream_provider
          and t.input_kind = p_estimate_kind and t.verified_at <= v_start.started_at and t.expires_at > v_start.started_at
        order by t.verified_at desc limit 1;
      if found then
        v_cost := v_response.input_tokens * v_tariff.input_usd_per_token
                + v_response.output_tokens * v_tariff.output_usd_per_token;
        v_source := 'estimate';
      end if;
    end if;
  end if;

  begin
    update public.homework_ai_requests set
      status = v_response.status, finished_at = clock_timestamp(), http_status = v_response.http_status,
      model = coalesce(v_response.model, requested_model), upstream_provider = v_response.upstream_provider,
      provider_request_id = v_response.provider_request_id, generation_id = v_response.generation_id,
      input_tokens = v_response.input_tokens, output_tokens = v_response.output_tokens,
      cost_usd = v_cost, cost_source = v_source, tariff_id = v_tariff.id
      where id = p_id;
  exception when unique_violation then
    -- A provider generation is billed once, including concurrent deliveries.
    update public.homework_ai_requests set
      input_tokens = coalesce(input_tokens, v_response.input_tokens),
      output_tokens = coalesce(output_tokens, v_response.output_tokens),
      cost_usd = case when v_source = 'openrouter' and cost_source is distinct from 'openrouter' then v_cost else cost_usd end,
      cost_source = case when v_source = 'openrouter' then 'openrouter' else cost_source end,
      tariff_id = case when v_source = 'openrouter' then null else tariff_id end
      where provider = v_start.provider and generation_id = v_response.generation_id and status <> 'duplicate';
    update public.homework_ai_requests set
      status = 'duplicate', finished_at = clock_timestamp(), http_status = v_response.http_status,
      model = coalesce(v_response.model, requested_model), upstream_provider = v_response.upstream_provider,
      provider_request_id = v_response.provider_request_id, generation_id = v_response.generation_id
      where id = p_id;
  end;
end;
$$;

revoke all on function public.homework_ai_request_start(jsonb), public.homework_ai_request_finish(uuid,jsonb,text) from public, anon, authenticated;
grant execute on function public.homework_ai_request_start(jsonb), public.homework_ai_request_finish(uuid,jsonb,text) to service_role;

create function public.homework_ai_cost_report(
  p_days integer default 30, p_filter text default 'all', p_attempt_id uuid default null, p_operation_id uuid default null
) returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  v_today date := (statement_timestamp() at time zone 'Europe/Moscow')::date;
  v_first date := v_today - (least(90, greatest(7, coalesce(p_days,30))) - 1);
  v_start timestamptz := v_first::timestamp at time zone 'Europe/Moscow';
  v_end timestamptz := (v_today + 1)::timestamp at time zone 'Europe/Moscow';
begin
  if (select public.is_admin_or_owner()) is not true then
    raise exception 'Недостаточно прав для отчёта о расходах ИИ' using errcode = '42501';
  end if;

  return (
    with requests as materialized (
      select r.*, (r.started_at at time zone 'Europe/Moscow')::date as day,
             coalesce(r.input_tokens,0) + coalesce(r.output_tokens,0) as tokens,
             j.status as job_status,
             r.status in ('http_error','provider_error','transport_error') or coalesce(j.status = 'failed',false) as failed
        from public.homework_ai_requests r left join public.topic_homework_ai_jobs j on j.id = r.job_id
       where r.started_at < v_end
         and (p_attempt_id is null or r.attempt_id = p_attempt_id)
         and (p_operation_id is null or r.operation_id = p_operation_id)
    ),
    billed as materialized (select * from requests where status <> 'duplicate'),
    sample as materialized (select * from billed where started_at >= v_start),
    checks as materialized (
      select operation_id, max(attempt_id::text) as attempt_id, max(job_id::text) as job_id,
             min(started_at) as started_at, min(day) as day, max(job_status) as status,
             sum(cost_usd) as cost_usd, sum(input_tokens) as input_tokens, sum(output_tokens) as output_tokens,
             count(*) as requests, count(*) filter (where cost_usd is null) as unknown_cost,
             bool_or(cost_source = 'estimate') as estimated
        from billed where operation = 'check' group by operation_id
    ),
    totals as (
      select sum(cost_usd) filter (where day = v_today) as today_usd,
             sum(cost_usd) filter (where day >= v_today - 6) as week_usd,
             sum(cost_usd) filter (where day >= date_trunc('month',v_today::timestamp)::date) as month_usd,
             sum(cost_usd) filter (where day = v_today and cost_source = 'estimate') as today_estimated_usd,
             sum(cost_usd) filter (where day >= v_today - 6 and cost_source = 'estimate') as week_estimated_usd,
             sum(cost_usd) filter (where day >= date_trunc('month',v_today::timestamp)::date and cost_source = 'estimate') as month_estimated_usd,
             count(*) filter (where day = v_today and cost_usd is null) as today_unknown,
             count(*) filter (where day >= v_today - 6 and cost_usd is null) as week_unknown,
             count(*) filter (where day >= date_trunc('month',v_today::timestamp)::date and cost_usd is null) as month_unknown,
             sum(cost_usd) as total_usd, sum(input_tokens) as input_tokens, sum(output_tokens) as output_tokens,
             sum(cost_usd) filter (where cost_source = 'estimate') as total_estimated_usd,
             count(*) filter (where input_tokens is null or output_tokens is null) as unknown_tokens,
             count(*) filter (where cost_usd is null) as unknown_cost,
             count(*) filter (where cost_source = 'estimate') as estimated_requests,
             count(*) filter (where status = 'pending') as pending_requests,
             count(*) as requests,
             (select count(*) from checks) as checks,
             (select avg(cost_usd) from checks where unknown_cost = 0 and status in ('done','failed')) as average_check_usd,
             (select sum(cost_usd) from sample where status = 'success') as successful_usd,
             (select sum(cost_usd) from sample where status in ('http_error','provider_error','transport_error')) as unsuccessful_usd,
             (select sum(cost_usd) from sample where job_status = 'failed') as failed_checks_usd
        from billed
    ),
    per_day as (select day, sum(cost_usd) as cost_usd, count(*) as requests from sample group by day),
    check_average as (
      select day, avg(cost_usd) as average_check_usd from checks
       where day >= v_first and unknown_cost = 0 and status in ('done','failed') group by day
    ),
    days as (
      select v_first + n as day, case when p.requests is null then 0 else p.cost_usd end as cost_usd,
             coalesce(p.requests,0) as requests, a.average_check_usd
        from generate_series(0,v_today-v_first) as n
        left join per_day p on p.day = v_first + n
        left join check_average a on a.day = v_first + n
    ),
    models as (
      select provider, model, string_agg(distinct upstream_provider, ', ' order by upstream_provider) as upstream_providers,
             sum(cost_usd) as cost_usd, count(*) as requests,
             count(*) filter (where cost_usd is null) as unknown_cost,
             count(*) filter (where cost_source = 'estimate') as estimated_requests
        from sample group by provider,model
       order by sum(cost_usd) desc nulls last, model
    ),
    thresholds as (
      select case when count(*) filter (where input_tokens is not null and output_tokens is not null) >= 20
        then greatest(12000, least(50000, percentile_disc(0.95) within group (order by tokens)
          filter (where input_tokens is not null and output_tokens is not null))) else 50000 end as high_tokens
        from sample
    ),
    expensive as (
      select c.*, h.title as homework_title
        from (select * from checks where cost_usd is not null and (day >= v_first or p_attempt_id is not null or p_operation_id is not null)
          order by cost_usd desc, started_at desc limit 15) c
        left join public.topic_homework_attempts a on a.id = c.attempt_id::uuid
        left join public.topic_homework h on h.id = a.homework_id
    ),
    recent as (
      select r.id, r.operation_id, r.operation, r.attempt_id, r.job_id, r.benchmark_run_id, r.purpose,
             r.call_number, r.provider, r.upstream_provider, r.model, r.requested_model, r.started_at, r.status,
             r.http_status, r.provider_request_id, r.cost_usd, r.cost_source, r.input_tokens, r.output_tokens,
             r.job_status, h.title as homework_title, r.call_number > 1 or r.status = 'duplicate' as is_retry,
             r.tokens >= t.high_tokens as high_tokens
        from requests r cross join thresholds t
        left join public.topic_homework_attempts a on a.id = r.attempt_id
        left join public.topic_homework h on h.id = a.homework_id
       where (r.started_at >= v_start or p_attempt_id is not null or p_operation_id is not null)
         and case p_filter
           when 'retry' then r.call_number > 1 or r.status = 'duplicate'
           when 'high_tokens' then r.tokens >= t.high_tokens
           when 'paid_errors' then r.cost_usd > 0 and r.failed
           else true end
       order by r.started_at desc, r.id desc limit 100
    )
    select jsonb_build_object(
      'totals', to_jsonb(totals),
      'days', (select jsonb_agg(to_jsonb(d) order by day) from days d),
      'models', (select coalesce(jsonb_agg(to_jsonb(m) order by cost_usd desc nulls last, model), '[]'::jsonb) from models m),
      'checks', (select coalesce(jsonb_agg(to_jsonb(c) order by cost_usd desc, started_at desc), '[]'::jsonb) from expensive c),
      'recent', (select coalesce(jsonb_agg(to_jsonb(r) order by started_at desc, id desc), '[]'::jsonb) from recent r),
      'high_token_threshold', (select high_tokens from thresholds)
    ) from totals
  );
end;
$$;

revoke all on function public.homework_ai_cost_report(integer,text,uuid,uuid) from public, anon, authenticated;
grant execute on function public.homework_ai_cost_report(integer,text,uuid,uuid) to authenticated;
