-- Card metadata only. The caller's normal material policies also apply in preview.
create or replace function public.course_material_index(p_topic_ids uuid[])
returns json
language sql stable security invoker
set search_path = ''
as $$
  -- A scalar avoids PostgREST's default table row cap. Oversized responses
  -- signal the paged reader instead of returning a partial course.
  select case when cardinality(p_topic_ids) <= 300 and count(*) <= 3000 then
    coalesce(json_agg(json_strip_nulls(row_to_json(card)) order by topic_id, position, url, file_name), '[]'::json)
  end
  from (
    select distinct m.topic_id, m.kind, m.section,
      case when m.kind = 'video' then m.url end as url,
      case when m.kind = 'video' then m.position end as position,
      case when m.kind = 'video' then m.file_name end as file_name
    from public.topic_material_items m
    where cardinality(p_topic_ids) <= 300
      and m.topic_id = any(p_topic_ids)
      and m.is_visible and m.track = 'ege'
    limit 3001
  ) card;
$$;

revoke all on function public.course_material_index(uuid[]) from public, anon;
grant execute on function public.course_material_index(uuid[]) to authenticated;
