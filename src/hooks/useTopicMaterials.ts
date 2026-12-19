import { useState, useEffect } from 'react'
import { supabase } from '@/lib/supabase'
import { loadTopicLinkMetadata, TOPIC_LINK_TYPE, type TopicLinkMaterialView } from '@/lib/topicLinkMaterials'

export type MaterialType = 'notes' | 'theory' | 'tasks' | 'homework' | 'solution' | 'video' | 'link'

export interface TopicMaterial {
  id?: string
  topic_id: string
  type: MaterialType
  content: string | null
  file_url: string | null
  link_url: string | null
  link_meta?: TopicLinkMaterialView | null
}

export function useTopicMaterials(topicId: string | null) {
  const [materials, setMaterials] = useState<Partial<Record<MaterialType, TopicMaterial>>>({})
  const [loading, setLoading]     = useState(false)

  useEffect(() => {
    if (!topicId) return
    setLoading(true)

    supabase
      .from('topic_materials')
      .select('*')
      .eq('topic_id', topicId)
      .then(async ({ data }) => {
        const linkMap = await loadTopicLinkMetadata(
          (data || [])
            .filter(row => row.type === TOPIC_LINK_TYPE && !!row.file_url)
            .map(row => row.file_url as string),
        )
        const map: Record<string, TopicMaterial> = {}
        for (const row of data || []) {
          map[row.type] = {
            ...(row as any),
            link_meta: row.type === TOPIC_LINK_TYPE && row.file_url ? (linkMap.get(row.file_url) ?? null) : null,
          }
        }
        setMaterials(map)
        setLoading(false)
      })
  }, [topicId])

  return { materials, loading }
}
