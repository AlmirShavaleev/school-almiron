import { useEffect, useMemo, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { notesFromAnnotations, type AnnotationPageRow } from '@/lib/reviewNotes'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
type AttemptAnnotation = AnnotationPageRow & { attempt_id: string }
const EMPTY_ROWS: AttemptAnnotation[] = []

/** Публикацию и доступ к строкам контролирует RLS. */
export function useAttemptAnnotations(attemptIds: readonly string[], publishedOnly = true) {
  const key = [...new Set(attemptIds.filter(id => UUID.test(id)))].sort().join(',')
  const [result, setResult] = useState<{ key: string; publishedOnly: boolean; rows: AttemptAnnotation[] } | null>(null)

  useEffect(() => {
    if (!key) return
    let cancelled = false
    const query = supabase.from('annotation_sets')
      .select('attempt_id,file_path,page,data')
      .in('attempt_id', key.split(','))
    if (publishedOnly) query.eq('status', 'published')
    void query.then(({ data, error }) => {
      if (cancelled) return
      if (error) {
        console.error('Не удалось загрузить пометки к ДЗ', error)
        return
      }
      setResult({ key, publishedOnly, rows: (data ?? []) as AttemptAnnotation[] })
    })
    return () => { cancelled = true }
  }, [key, publishedOnly])

  return result?.key === key && result.publishedOnly === publishedOnly ? result.rows : EMPTY_ROWS
}

export function useAttemptNotes(
  attemptIds: readonly string[],
  filePathsOf: (attemptId: string) => readonly string[],
  options?: { publishedOnly?: boolean },
) {
  const rows = useAttemptAnnotations(attemptIds, options?.publishedOnly !== false)
  const annotationsByAttempt = useMemo(() => {
    const byAttempt = new Map<string, AttemptAnnotation[]>()
    for (const row of rows) {
      const annotations = byAttempt.get(row.attempt_id) ?? []
      annotations.push(row)
      byAttempt.set(row.attempt_id, annotations)
    }
    return byAttempt
  }, [rows])

  return {
    annotationsByAttempt,
    notesOfAttempt(attemptId: string) {
      const annotations = annotationsByAttempt.get(attemptId)
      return annotations ? notesFromAnnotations(annotations, filePathsOf(attemptId)) : []
    },
  }
}
