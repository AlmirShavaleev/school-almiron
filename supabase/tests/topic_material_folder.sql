-- psql -X -v ON_ERROR_STOP=1 -d <empty disposable local database> -f topic_material_folder.sql
-- Fixture only. CREATE SCHEMA deliberately refuses an existing Storage database.
\set ON_ERROR_STOP on
create schema storage;
create role authenticated;
create role anon;
create table storage.objects (bucket_id text, name text);
create table public.topic_material_items (storage_path text, is_visible boolean);
alter table storage.objects enable row level security;
alter table public.topic_material_items enable row level security;
grant usage on schema storage to authenticated, anon;
grant select on public.topic_material_items, storage.objects to authenticated, anon;
grant insert, update, delete on storage.objects to authenticated;

create function storage.foldername(text) returns text[] language sql immutable as $$
  select (string_to_array($1,'/'))[1:array_length(string_to_array($1,'/'),1)-1]
$$;
create function public.topic_material_can_manage(uuid) returns boolean language plpgsql stable as $$
begin
  return current_setting('test.actor') = 'staff' and $1 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
end
$$;
-- Simulate the independent object rule and row-level access. Both must pass.
create function public.topic_material_object_visible(text) returns boolean language sql stable as $$
  select current_setting('test.actor') in ('student','staff','other') and $1 <> 'finance13/locked.pdf'
    and ($1 like 'finance13/%' or (current_setting('test.actor') = 'student' and $1 like '%/file.pdf'))
$$;
create policy items on public.topic_material_items for select to authenticated
  using (is_visible and current_setting('test.actor') <> 'other');

insert into storage.objects values
  ('topic-materials','finance13/ok.pdf'), ('topic-materials','finance13/hidden.pdf'),
  ('topic-materials','finance13/locked.pdf'), ('topic-materials','finance13/orphan.pdf'),
  ('topic-materials','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/file.pdf'),
  ('topic-materials','loose.pdf'), ('other','finance13/ok.pdf');
insert into public.topic_material_items values
  ('finance13/ok.pdf', true), ('finance13/locked.pdf', true), ('finance13/hidden.pdf', false);
create policy topic_material_files_read on storage.objects for select using (
  bucket_id = 'topic-materials' and (
    public.topic_material_can_manage(((storage.foldername(name))[1])::uuid)
    or public.topic_material_object_visible(name)));
create policy topic_material_files_write on storage.objects for all to authenticated
  using (bucket_id = 'topic-materials' and public.topic_material_can_manage(((storage.foldername(name))[1])::uuid))
  with check (bucket_id = 'topic-materials' and public.topic_material_can_manage(((storage.foldername(name))[1])::uuid));

set role authenticated;
set plpgsql.check_asserts = on;
set test.actor = 'student';
do $$ begin
  perform 1 from storage.objects where name = 'finance13/ok.pdf';
  raise exception 'expected UUID cast failure before patch';
exception when invalid_text_representation then null;
end $$;
reset role;
\ir ../pending/topic_material_folder.sql

set role authenticated;
do $$ begin
  assert (select count(*) = 2 from storage.objects);
  assert (select count(*) = 1 from storage.objects where name = 'finance13/ok.pdf');
  assert (select count(*) = 1 from storage.objects where name like '%/file.pdf');
  delete from storage.objects;
  assert not found;
  begin
    insert into storage.objects values ('topic-materials','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/new.pdf');
    raise exception 'student wrote an object';
  exception when insufficient_privilege then null;
  end;
end $$;
set test.actor = 'other';
do $$ begin
  assert not exists (select from storage.objects);
end $$;
set test.actor = 'staff';
do $$ begin
  insert into storage.objects values ('topic-materials','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/new.pdf');
  assert exists (select from storage.objects where name like '%/new.pdf');
  update storage.objects set name='finance13/replaced.pdf' where name='finance13/ok.pdf';
  assert not found;
  begin
    insert into storage.objects values ('topic-materials','finance13/new.pdf');
    raise exception 'legacy folder granted write';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
set role anon;
set test.actor = 'anon';
do $$ begin
  assert not exists (select from storage.objects);
end $$;
reset role;
