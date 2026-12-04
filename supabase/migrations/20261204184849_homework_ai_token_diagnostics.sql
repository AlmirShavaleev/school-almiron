-- Per-request diagnostics. Existing amounts, privileges and RLS are unchanged.
alter table public.homework_ai_requests
  add column cached_input_tokens bigint check (cached_input_tokens >= 0),
  add column reasoning_tokens bigint check (reasoning_tokens >= 0),
  add column duration_ms integer check (duration_ms >= 0),
  add column retry_reason text check (retry_reason in ('rate_limit_429', 'pdf_text_unusable', 'pdf_parser_error')),
  add column finish_reason text;

create or replace function public.homework_ai_request_finish(p_id uuid, p_response jsonb, p_estimate_kind text default null)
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
      cached_input_tokens = v_response.cached_input_tokens, reasoning_tokens = v_response.reasoning_tokens,
      duration_ms = v_response.duration_ms, retry_reason = v_response.retry_reason, finish_reason = v_response.finish_reason,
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
      provider_request_id = v_response.provider_request_id, generation_id = v_response.generation_id,
      cached_input_tokens = v_response.cached_input_tokens, reasoning_tokens = v_response.reasoning_tokens,
      duration_ms = v_response.duration_ms, retry_reason = v_response.retry_reason, finish_reason = v_response.finish_reason
      where id = p_id;
  end;
end;
$$;
