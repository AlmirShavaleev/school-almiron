-- Review only. Run separately outside a transaction after checking disk and write cost.
-- Check pg_index.indisvalid after the concurrent build, including on interruption.
CREATE INDEX CONCURRENTLY catalog_tasks_section_counts_cover_idx
  ON public.catalog_tasks (section_id) INCLUDE (subject, exam_type, exam_part)
  WHERE is_published;
-- Roll back outside a transaction with
-- DROP INDEX CONCURRENTLY public.catalog_tasks_section_counts_cover_idx;
