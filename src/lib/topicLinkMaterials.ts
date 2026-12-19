import { supabase } from '@/lib/supabase'

export const TOPIC_LINK_TYPE = 'link'
const TOPIC_LINK_KIND = 'topic-link'

interface TopicLinkMetadata {
  kind: typeof TOPIC_LINK_KIND
  title: string
  url: string
}

export interface TopicLinkMaterialView {
  title: string
  url: string
  path: string
}

function isTopicLinkMetadata(value: unknown): value is TopicLinkMetadata {
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return (
    row.kind === TOPIC_LINK_KIND &&
    typeof row.title === 'string' &&
    typeof row.url === 'string'
  )
}

export async function loadTopicLinkMetadata(paths: string[]) {
  const uniquePaths = Array.from(new Set(paths.filter(Boolean)))
  if (!uniquePaths.length) return new Map<string, TopicLinkMaterialView>()

  const settled = await Promise.all(uniquePaths.map(async path => {
    const { data, error } = await supabase.storage.from('course-materials').info(path)
    if (error || !isTopicLinkMetadata(data?.metadata)) return null
    return [path, { path, title: data.metadata.title, url: data.metadata.url }] as const
  }))

  return new Map<string, TopicLinkMaterialView>(settled.filter(Boolean) as Array<readonly [string, TopicLinkMaterialView]>)
}
