import { useAuthStore } from '@/store/authStore'
import { useLocation } from 'react-router-dom'
import { ConditionViewer } from '@/components/mockExams/ConditionViewer'
import { isTopicPdfPath } from '@/lib/storage'

export default function TopicPdfPage() {
  const userId = useAuthStore(s => s.user?.id)
  const { hash } = useLocation()
  const params = new URLSearchParams(hash.slice(1))
  const bucket = params.has('topic-homework') ? 'topic-homework' : 'topic-materials'
  const path = params.get(bucket)
  if (!path || !isTopicPdfPath(bucket, path)) return <p role="alert">Откройте PDF заново из урока.</p>

  return (
    <main className="mx-auto max-w-5xl p-4">
      <ConditionViewer key={userId + ':' + hash} bucket={bucket} path={path} title={bucket === 'topic-homework' ? 'Домашнее задание' : 'Материал урока'} />
    </main>
  )
}
