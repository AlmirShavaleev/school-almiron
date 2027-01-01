-- Pending review. The ALL policy also participates in SELECT.
-- Keep the UUID-folder upload window for staff. Imported paths need both
-- the existing visibility check and an exact item readable under the caller's RLS.
begin;

alter policy topic_material_files_read on storage.objects
using (
  bucket_id = 'topic-materials'
  and case
    when (storage.foldername(name))[1] ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      then public.topic_material_can_manage(((storage.foldername(name))[1])::uuid)
        or public.topic_material_object_visible(name)
    else public.topic_material_object_visible(name)
      and exists (
        select 1 from public.topic_material_items i
        where i.storage_path = objects.name
      )
  end
);

alter policy topic_material_files_write on storage.objects
using (
  bucket_id = 'topic-materials'
  and case
    when (storage.foldername(name))[1] ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      then public.topic_material_can_manage(((storage.foldername(name))[1])::uuid)
    else false
  end
)
with check (
  bucket_id = 'topic-materials'
  and case
    when (storage.foldername(name))[1] ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      then public.topic_material_can_manage(((storage.foldername(name))[1])::uuid)
    else false
  end
);

commit;
