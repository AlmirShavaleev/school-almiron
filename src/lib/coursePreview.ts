import { createContext, useContext } from 'react'
import type { AutocheckState } from '@/lib/autocheck'
import type { TopicTestAnswerRow, TopicTestAttemptRow } from '@/lib/topicTest'
import type { PreviewState } from '@/hooks/useTopicTasks'

// Each mount of the preview owns its map. No URL flag, persisted store, student
// identity or shared query cache. Reset drops the whole object (including late replies).
export interface PreviewLesson {
  tasks?: PreviewState
  selectedTaskId?: string
  autocheck?: AutocheckState
  test?: { attempt: TopicTestAttemptRow; answers: TopicTestAnswerRow[] }
}

export interface CoursePreview {
  courseId: string
  moduleId: string | null
  selectModule: (id: string | null) => void
  openLesson: (id: string | null) => void
  lesson: PreviewLesson | null
}

export const CoursePreviewContext = createContext<CoursePreview | null>(null)
export const useCoursePreview = () => useContext(CoursePreviewContext)
