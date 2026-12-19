import { useEffect, useMemo, useState, useCallback } from 'react'
import { useQueries, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { supabase } from '@/lib/supabase'
import { useAuthStore } from '@/store/authStore'
import { physicsDifficultyByExternalId, getPhysicsDifficultyOrder, type PhysicsDifficulty } from '@/lib/physicsDifficulty'
import { physicsTopicsCatalog } from '@/lib/physicsTopicsCatalog'
import { CATALOG_ASSETS_BUCKET } from '@/lib/catalogAssets'
import { applyTaskTexts, fetchCatalogTaskTexts, withTaskTexts } from '@/lib/catalogTaskTexts'
import { mapCatalogBatches } from '@/lib/catalogBatch'

// ── Types ─────────────────────────────────────────────────────────────────────

export interface CatalogSection {
  id: string
  external_id: number
  subject: string
  exam_type: string
  exam_number: number | null
  title: string
  position: number
  task_count?: number
  part1_count?: number
  part2_count?: number
  completed_count?: number
}

export interface CatalogTopic {
  id: string
  external_id: number
  parent_id: string | null
  title: string
  slug: string | null
  position: number
  children?: CatalogTopic[]
  task_count?: number
  completed_count?: number
}

export interface CatalogTaskAsset {
  id: string
  tex_session_id: number | null
  kind: string
  storage_path: string
  alt: string | null
  position: number
}

export interface CatalogTask {
  id: string
  external_id: number
  section_id: string
  subject: string
  exam_type: string
  difficulty?: PhysicsDifficulty | null
  partial_type?: 'multi_choice' | 'matching' | null
  max_points?: number | null
  statement_html: string
  answer_html: string | null
  solution_html: string | null
  solution_plan_html: string | null
  grade_criteria_html: string | null
  source_url?: string | null
  has_answer: boolean
  has_solution: boolean
  position: number
  exam_part?: number | null
  assets?: CatalogTaskAsset[]
  is_completed?: boolean
  section?: CatalogSection
  /**
   * §262. Ответ, решение, план и критерии приходят не из строки catalog_tasks,
   * а от `catalog_task_texts` (src/lib/catalogTaskTexts.ts). true — ученику
   * их пока не положено: поля пустые, карточка открывает их раскрытием.
   */
  answers_locked?: boolean
  /** §262. Есть ли план решения / критерии (флаг виден и у закрытой задачи). */
  has_plan?: boolean
  has_criteria?: boolean
}

export interface CatalogTaskTopicLink {
  task_id: string
  topic_id: string
  is_primary: boolean
  source: string | null
  topic: {
    id: string
    external_id: number
    title: string
  } | null
}

export interface PhysicsTopicEditorOption {
  id: string
  external_id: number
  title: string
  sectionTitle: string
}

export type CatalogViewMode = 'exam' | 'physics-topics'

// Maps display subject name → URL slug and back
export const SUBJECT_SLUGS: Record<string, string> = {
  'Математика': 'math',
  'Физика':     'physics',
}
export const SUBJECT_FROM_SLUG: Record<string, string> = {
  'math':    'Математика',
  'physics': 'Физика',
}
export const ALL_SUBJECTS = ['Математика', 'Физика'] as const

// Maps display exam type → URL slug and back
export const EXAM_SLUGS: Record<string, string> = {
  'ЕГЭ': 'ege',
  'ОГЭ': 'oge',
}
export const EXAM_FROM_SLUG: Record<string, string> = {
  'ege': 'ЕГЭ',
  'oge': 'ОГЭ',
}
// Exams available per subject (slug → slug[])
export const EXAMS_FOR_SUBJECT: Record<string, string[]> = {
  'math':    ['ege', 'oge'],
  'physics': ['ege', 'oge'],
}
// Default exam slug per subject slug
export const DEFAULT_EXAM: Record<string, string> = {
  'math':    'ege',
  'physics': 'ege',
}

// Catalog tables are not yet in the generated DB types — use untyped client
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = supabase as any

// ── Supabase Storage URL helper ───────────────────────────────────────────────

/** Имя бакета объявлено один раз (`src/lib/catalogAssets.ts`): туда же пишет
 *  экран загрузки картинок (§195), и две копии строки разъехались бы молча. */
const BUCKET = CATALOG_ASSETS_BUCKET
const AI_PHYSICS_SOURCE = 'ai_physics_v1'
const AI_PHYSICS_ROOT_EXTERNAL_ID = 900000
const AI_PHYSICS_MAX_EXTERNAL_ID = 900712
const IN_FILTER_CHUNK = 50
/** Не более трёх параллельных запросов каталога на одного клиента. */
const CATALOG_BATCH_CONCURRENCY = 3
const PHYSICS_TOPICS_CACHE_MS = 5 * 60 * 1000
/**
 * Структура каталога (разделы, темы, число задач) меняется только при заливке
 * новых задач, то есть раз в недели. Прогресс ученика едет чаще, но он входит
 * в те же RPC, поэтому кэш держим умеренным: 5 минут достаточно, чтобы
 * переходы «раздел → тема → назад» были мгновенными, и при этом отмеченная
 * задача отражается в счётчиках без перезагрузки страницы.
 */
const CATALOG_STRUCTURE_CACHE_MS = 5 * 60 * 1000
const AI_PHYSICS_SECTION_META: Record<number, string> = {
  1: 'Механика',
  2: 'МКТ и термодинамика',
  3: 'Электростатика',
  4: 'Постоянный ток',
  5: 'Магнетизм и ЭМИ',
  6: 'Оптика',
  7: 'Квантовая и атомная',
}
const SELECT_PAGE_SIZE = 1000

function getPhysicsEditorSectionTitle(externalId: number): string {
  const sectionNumber = getPhysicsSectionNumber(externalId)
  return sectionNumber ? AI_PHYSICS_SECTION_META[sectionNumber] ?? 'Физические темы' : 'Физические темы'
}

function getCatalogPhysicsQueryKeys(userId?: string, retryKey?: number, sectionId?: string, topicId?: string) {
  return {
    sections: ['catalog-physics-topic-sections', userId ?? 'anon', retryKey ?? 0] as const,
    sectionTopics: ['catalog-physics-section-topics', userId ?? 'anon', sectionId ?? 'none', retryKey ?? 0] as const,
    topicTasks: ['catalog-physics-topic-tasks', userId ?? 'anon', topicId ?? 'none', retryKey ?? 0] as const,
  }
}

/**
 * Темы раздела одним запросом.
 *
 * Раньше это считалось в браузере: выкачать все id задач раздела, разбить на
 * пачки по 50 и на каждую сделать отдельный запрос к связям, потом ещё раз
 * пачками — за прогрессом. На разделе в 1036 задач получалось ~32
 * последовательных запроса; при задержке 150–250 мс это 5–8 секунд.
 * RPC get_catalog_section_topic_tree делает ту же группировку в базе за 11 мс.
 */
async function loadSectionTopicTree(sectionId: string): Promise<CatalogTopic[]> {
  const { data, error } = await db.rpc('get_catalog_section_topic_tree', {
    p_section_id: sectionId,
  })
  if (error) throw new Error(error.message ?? 'Не удалось загрузить каталог')
  return ((data ?? []) as Array<{
    id: string
    external_id: number
    parent_id: string | null
    title: string
    slug: string | null
    position: number
    task_count: number
    completed_count: number
  }>).map(row => ({
    id: row.id,
    external_id: row.external_id,
    parent_id: row.parent_id,
    title: row.title,
    slug: row.slug,
    position: row.position,
    task_count: row.task_count ?? 0,
    completed_count: row.completed_count ?? 0,
  }))
}

function isMissingCatalogTopicPublishedColumn(error: unknown): boolean {
  const message = typeof error === 'object' && error !== null && 'message' in error
    ? String((error as { message?: unknown }).message ?? '')
    : ''
  return message.includes('is_published') && message.includes('catalog_topics')
}

async function fetchCatalogTopicsWithPublishedFallback(
  buildQuery: (includePublishedFilter: boolean) => Promise<{ data: unknown[] | null; error: { message?: string } | null }>
) {
  const first = await buildQuery(true)
  if (!isMissingCatalogTopicPublishedColumn(first.error)) return first
  return buildQuery(false)
}

function getPhysicsSectionNumber(externalId: number): number | null {
  if (externalId < 900101 || externalId > AI_PHYSICS_MAX_EXTERNAL_ID) return null
  const normalized = String(externalId)
  const sectionDigit = Number(normalized[3])
  return Number.isInteger(sectionDigit) && sectionDigit >= 1 && sectionDigit <= 7 ? sectionDigit : null
}

function buildVirtualPhysicsSections(topics: CatalogTopic[], taskCountByTopic: Record<string, number>, doneByTopic: Record<string, number>): CatalogTopic[] {
  const topicsBySection = new Map<number, CatalogTopic[]>()
  for (const topic of topics) {
    const sectionNumber = getPhysicsSectionNumber(topic.external_id)
    if (!sectionNumber) continue
    const bucket = topicsBySection.get(sectionNumber) ?? []
    bucket.push({
      ...topic,
      task_count: taskCountByTopic[topic.id] ?? 0,
      completed_count: doneByTopic[topic.id] ?? 0,
    })
    topicsBySection.set(sectionNumber, bucket)
  }

  return Object.entries(AI_PHYSICS_SECTION_META).map(([sectionNumberRaw, title]) => {
    const sectionNumber = Number(sectionNumberRaw)
    const children = (topicsBySection.get(sectionNumber) ?? []).sort((a, b) => a.position - b.position || a.external_id - b.external_id)
    return {
      id: `physics-topics-section-${sectionNumber}`,
      external_id: 900000 + sectionNumber,
      parent_id: null,
      title,
      slug: `physics-topics-section-${sectionNumber}`,
      position: sectionNumber,
      task_count: children.reduce((sum, topic) => sum + (topic.task_count ?? 0), 0),
      completed_count: children.reduce((sum, topic) => sum + (topic.completed_count ?? 0), 0),
      children,
    }
  })
}

function buildVirtualPhysicsSectionsFromCatalog(taskCountByTopic: Record<string, number>, doneByTopic: Record<string, number>): CatalogTopic[] {
  return buildVirtualPhysicsSections(
    physicsTopicsCatalog.map(topic => ({
      ...topic,
      parent_id: null,
      slug: null,
      position: topic.external_id,
    })),
    taskCountByTopic,
    doneByTopic,
  )
}

async function fetchAllPagedRows<T>(buildQuery: (from: number, to: number) => Promise<{ data: T[] | null; error: { message?: string } | null }>): Promise<T[]> {
  const rows: T[] = []
  for (let from = 0; ; from += SELECT_PAGE_SIZE) {
    const { data, error } = await buildQuery(from, from + SELECT_PAGE_SIZE - 1)
    if (error) throw new Error(error.message ?? 'Не удалось загрузить каталог')
    if (!data || data.length === 0) break
    rows.push(...data)
    if (data.length < SELECT_PAGE_SIZE) break
  }
  return rows
}

interface VerifiedCatalogSolution {
  task_id: string
  catalog_tasks: {
    section_id: string
    subject: string
    exam_type: string
    catalog_task_topics: { topic_id: string; source: string | null; is_primary: boolean }[]
  }
}

const NO_CATALOG_SOLUTIONS: VerifiedCatalogSolution[] = []

function useVerifiedCatalogSolutions(enabled: boolean) {
  const { profile } = useAuthStore()
  const userId = profile?.id
  const query = useQuery({
    queryKey: ['catalog-verified-solutions', userId],
    enabled: Boolean(enabled && userId && profile?.role === 'student'),
    staleTime: CATALOG_STRUCTURE_CACHE_MS,
    queryFn: async ({ signal }) => {
      const rows = await fetchAllPagedRows<VerifiedCatalogSolution>((from, to) => db
        .from('catalog_task_attempts')
        .select('task_id,catalog_tasks!inner(section_id,subject,exam_type,catalog_task_topics(topic_id,source,is_primary))')
        .eq('profile_id', userId)
        .eq('verdict', 'correct')
        .eq('catalog_tasks.is_published', true)
        .order('id')
        .range(from, to)
        .abortSignal(signal))
      return [...new Map(rows.map(row => [row.task_id, row])).values()]
    },
  })
  return query.data ?? NO_CATALOG_SOLUTIONS
}

function verifiedTaskIdsByTopic(rows: VerifiedCatalogSolution[], physicsTopics: boolean, sectionId?: string) {
  const result = new Map<string, Set<string>>()
  for (const row of rows) {
    const task = row.catalog_tasks
    if (physicsTopics && (task.subject !== 'Физика' || task.exam_type !== 'ЕГЭ')) continue
    if (!physicsTopics && task.section_id !== sectionId) continue
    for (const link of task.catalog_task_topics) {
      const matches = physicsTopics
        ? link.source === AI_PHYSICS_SOURCE && link.is_primary
        : link.source !== AI_PHYSICS_SOURCE
      if (!matches) continue
      const ids = result.get(link.topic_id) ?? new Set<string>()
      ids.add(row.task_id)
      result.set(link.topic_id, ids)
    }
  }
  return result
}

function chunk<T>(items: T[], size: number): T[][] {
  const result: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size))
  }
  return result
}

async function fetchPhysicsTopicCounts(): Promise<Record<string, { task_count: number; completed_count: number }>> {
  const { data, error } = await db.rpc('get_catalog_topic_counts_by_source', {
    p_subject: 'Физика',
    p_exam_type: 'ЕГЭ',
    p_source: AI_PHYSICS_SOURCE,
  })
  if (error) throw new Error(error.message ?? 'Не удалось загрузить каталог')

  const counts: Record<string, { task_count: number; completed_count: number }> = {}
  for (const row of (data ?? []) as Array<{ topic_id: string; task_count: number; completed_count: number }>) {
    counts[row.topic_id] = { task_count: row.task_count, completed_count: row.completed_count }
  }
  return counts
}

async function fetchPhysicsSectionCounts(): Promise<{
  bySectionId: Record<string, { task_count: number; completed_count: number }>
  totalTaskCount: number
  totalCompletedCount: number
}> {
  const { data, error } = await db.rpc('get_catalog_section_task_counts_by_source', {
    p_subject: 'Физика',
    p_exam_type: 'ЕГЭ',
    p_source: AI_PHYSICS_SOURCE,
  })
  if (error) throw new Error(error.message ?? 'Не удалось загрузить каталог')

  const bySectionId: Record<string, { task_count: number; completed_count: number }> = {}
  let totalTaskCount = 0
  let totalCompletedCount = 0

  for (const row of (data ?? []) as Array<{
    section_id: string | null
    task_count: number
    completed_count: number
  }>) {
    if (row.section_id === null) {
      totalTaskCount = row.task_count ?? 0
      totalCompletedCount = row.completed_count ?? 0
      continue
    }
    bySectionId[row.section_id] = {
      task_count: row.task_count ?? 0,
      completed_count: row.completed_count ?? 0,
    }
  }

  return { bySectionId, totalTaskCount, totalCompletedCount }
}

/**
 * Задачи темы.
 *
 * `primaryOnly` нужен вкладке «Физические темы»: счётчики там считаются по
 * основной теме задачи (RPC ...by_source, миграция
 * 20260802233810_catalog_physics_topic_counts_by_primary_link). У задачи до
 * трёх связей с темами, поэтому без того же фильтра здесь список на странице
 * оказался бы длиннее числа в боковой панели.
 */
async function fetchAllTopicTaskIds(topicId: string, source?: string, primaryOnly = false): Promise<string[]> {
  const rows = await fetchAllPagedRows<{ task_id: string }>((from, to) => {
    let query = db
      .from('catalog_task_topics')
      .select('task_id')
      .eq('topic_id', topicId)
      .order('task_id')
      .range(from, to)
    if (source) query = query.eq('source', source)
    if (primaryOnly) query = query.eq('is_primary', true)
    return query
  })

  return [...new Set(rows.map(row => row.task_id))]
}

/**
 * §262. Колонки строки задачи БЕЗ ответа, решения, плана и критериев: их
 * отдаёт только `catalog_task_texts` (после PENDING_262b прямое чтение этих
 * колонок база запрещает и персоналу, а `select *` — отказ целиком).
 */
const TASK_ROW_SELECT = 'id, external_id, section_id, subject, exam_type, difficulty, statement_html, has_answer, has_solution, max_points, position, exam_part'
const TASK_ASSETS_SELECT = 'assets:catalog_task_assets(id,task_id,tex_session_id,kind,storage_path,alt,position)'

type TaskWithLinks = CatalogTask & { links?: { topic_id: string }[] }

async function loadCompleteTaskAssets(task: CatalogTask): Promise<CatalogTaskAsset[]> {
  const assets = task.assets ?? []
  return assets.length < SELECT_PAGE_SIZE ? assets : fetchCatalogAssetsByTaskIds([task.id])
}

async function fetchTasksByIds(taskIds: string[]): Promise<CatalogTask[]> {
  if (taskIds.length === 0) return []

  const rows = await mapCatalogBatches(taskIds, IN_FILTER_CHUNK, CATALOG_BATCH_CONCURRENCY, async batch => {
    const { data, error } = await db
      .from('catalog_tasks')
      .select(TASK_ROW_SELECT)
      .in('id', batch)
      .eq('is_published', true)
      .order('position')

    if (error) throw new Error(error.message ?? 'Не удалось загрузить каталог')
    return (data ?? []) as CatalogTask[]
  })

  // §262: ответ и разбор — от сервера по правилу, не из строки задачи.
  return withTaskTexts(rows)
}


/**
 * Загружаем иллюстрации по 50 задач в запросе и не более 3 пачек одновременно.
 * Порядок пачек сохраняем, а внутри пачки сортирует сервер по position.
 * Курс с сотнями задач больше не ждёт последовательную цепочку одинаковых HTTP-запросов.
 */
async function fetchCatalogAssetsByTaskIds(taskIds: string[]): Promise<(CatalogTaskAsset & { task_id: string })[]> {
  return mapCatalogBatches(taskIds, IN_FILTER_CHUNK, CATALOG_BATCH_CONCURRENCY, async batch => {
    const assets: (CatalogTaskAsset & { task_id: string })[] = []
    for (let from = 0; ; from += SELECT_PAGE_SIZE) {
      const { data, error } = await db
        .from('catalog_task_assets')
        .select('id, task_id, tex_session_id, kind, storage_path, alt, position')
        .in('task_id', batch)
        .order('position')
        .range(from, from + SELECT_PAGE_SIZE - 1)
      if (error) throw new Error(error.message ?? 'Не удалось загрузить каталог')
      if (!data || data.length === 0) break
      assets.push(...(data as (CatalogTaskAsset & { task_id: string })[]))
      if (data.length < SELECT_PAGE_SIZE) break
    }
    return assets
  })
}

async function loadPhysicsTopicSections(_userId: string): Promise<{
  sections: CatalogTopic[]
  totalTaskCount: number
  totalCompletedCount: number
}> {
  const topicsRead = fetchCatalogTopicsWithPublishedFallback(includePublishedFilter => {
    let query = db
      .from('catalog_topics')
      .select('*')
      .eq('subject', 'Физика')
      .eq('exam_type', 'ЕГЭ')
      .gte('external_id', AI_PHYSICS_ROOT_EXTERNAL_ID)
      .lte('external_id', AI_PHYSICS_MAX_EXTERNAL_ID)
      .order('position')
    if (includePublishedFilter) query = query.eq('is_published', true)
    return query
  })
  const [{ data: allTopics, error: topicsError }, sectionCounts] = await Promise.all([
    topicsRead, fetchPhysicsSectionCounts(),
  ])
  if (topicsError) throw new Error(topicsError.message ?? 'Не удалось загрузить каталог')

  const topics = (allTopics ?? []) as CatalogTopic[]
  const root = topics.find(topic => topic.external_id === AI_PHYSICS_ROOT_EXTERNAL_ID)
  const sectionTopics = root ? topics.filter(topic => topic.parent_id === root.id) : []
  const fallbackTopics = topics.length > 0
    ? topics
    : physicsTopicsCatalog.map(topic => ({
        ...topic,
        parent_id: null,
        slug: null,
        position: topic.external_id,
      }))
  const leafTopics = sectionTopics.length > 0
    ? topics.filter(topic => topic.parent_id !== null && !sectionTopics.some(section => section.id === topic.id))
    : fallbackTopics.filter(topic => getPhysicsSectionNumber(topic.external_id) !== null)

  if (leafTopics.length === 0) {
    return {
      sections: topics.length > 0
        ? buildVirtualPhysicsSections(topics, {}, {})
        : buildVirtualPhysicsSectionsFromCatalog({}, {}),
      totalTaskCount: 0,
      totalCompletedCount: 0,
    }
  }

  const leafTopicIds = new Set(leafTopics.map(topic => topic.id))
  const taskCountByTopic: Record<string, number> = {}
  const doneByTopic: Record<string, number> = {}
  for (const topicId of leafTopicIds) {
    taskCountByTopic[topicId] = 0
    doneByTopic[topicId] = 0
  }

  const sections = sectionTopics.length > 0
    ? sectionTopics.map(section => {
        const children = topics.filter(topic => topic.parent_id === section.id)
        const sectionCount = sectionCounts.bySectionId[section.id] ?? { task_count: 0, completed_count: 0 }
        return {
          ...section,
          task_count: sectionCount.task_count,
          completed_count: sectionCount.completed_count,
          children: children.map(topic => ({
            ...topic,
            task_count: taskCountByTopic[topic.id] ?? 0,
            completed_count: doneByTopic[topic.id] ?? 0,
          })),
        }
      })
    : topics.length > 0
      ? buildVirtualPhysicsSections(topics, taskCountByTopic, doneByTopic).map(section => {
          const sectionCount = sectionCounts.bySectionId[section.id] ?? { task_count: 0, completed_count: 0 }
          return {
            ...section,
            task_count: sectionCount.task_count,
            completed_count: sectionCount.completed_count,
          }
        })
      : buildVirtualPhysicsSectionsFromCatalog(taskCountByTopic, doneByTopic).map(section => {
          const sectionCount = sectionCounts.bySectionId[section.id] ?? { task_count: 0, completed_count: 0 }
          return {
            ...section,
            task_count: sectionCount.task_count,
            completed_count: sectionCount.completed_count,
          }
        })

  return {
    sections,
    totalTaskCount: sectionCounts.totalTaskCount,
    totalCompletedCount: sectionCounts.totalCompletedCount,
  }
}

async function loadPhysicsSectionTopics(sectionId: string, _userId: string): Promise<CatalogTopic[]> {
  const virtualSectionNumber = sectionId.startsWith('physics-topics-section-')
    ? Number(sectionId.replace('physics-topics-section-', ''))
    : null

  const topicsRead = fetchCatalogTopicsWithPublishedFallback(includePublishedFilter => {
    let query = db
      .from('catalog_topics')
      .select('*')
      .order('position')
    if (virtualSectionNumber === null) query = query.eq('parent_id', sectionId)
    query = query.eq('subject', 'Физика').eq('exam_type', 'ЕГЭ')
    if (includePublishedFilter) query = query.eq('is_published', true)
    return query
  })
  const [{ data: topicsData, error: topicsError }, counts] = await Promise.all([
    topicsRead, fetchPhysicsTopicCounts(),
  ])
  if (topicsError) throw new Error(topicsError.message ?? 'Не удалось загрузить каталог')

  const typedTopics = (topicsData ?? []) as CatalogTopic[]
  const sourceTopics = typedTopics.length > 0
    ? typedTopics
    : physicsTopicsCatalog.map(topic => ({
        ...topic,
        parent_id: null,
        slug: null,
        position: topic.external_id,
      }))
  const filteredTopics = virtualSectionNumber
    ? sourceTopics.filter(topic => getPhysicsSectionNumber(topic.external_id) === virtualSectionNumber)
    : sourceTopics

  if (filteredTopics.length === 0) return []

  const topicIds = new Set(filteredTopics.map(topic => topic.id))
  const taskCountByTopic: Record<string, number> = {}
  const doneByTopic: Record<string, number> = {}
  for (const topicId of topicIds) {
    taskCountByTopic[topicId] = counts[topicId]?.task_count ?? 0
    doneByTopic[topicId] = counts[topicId]?.completed_count ?? 0
  }

  return filteredTopics.map(topic => ({
    ...topic,
    task_count: taskCountByTopic[topic.id] ?? 0,
    completed_count: doneByTopic[topic.id] ?? 0,
  }))
}

async function loadPhysicsTopicTasks(topicId: string): Promise<CatalogTask[]> {
  const taskIds = await fetchAllTopicTaskIds(topicId, AI_PHYSICS_SOURCE, true)
  if (!taskIds.length) return []

  const tasksData = await fetchTasksByIds(taskIds)

  const allAssets = await fetchCatalogAssetsByTaskIds(taskIds)

  const assetsByTask: Record<string, CatalogTaskAsset[]> = {}
  for (const asset of allAssets) {
    const assetTaskId = asset.task_id
    if (!assetsByTask[assetTaskId]) assetsByTask[assetTaskId] = []
    assetsByTask[assetTaskId].push(asset)
  }

  const enrichedTasks = tasksData.map((task: CatalogTask) => ({
    ...task,
    difficulty: task.difficulty ?? null,
    assets: assetsByTask[task.id] ?? [],
  }))

  const sortedTasks = [...enrichedTasks].sort((a, b) =>
    getPhysicsDifficultyOrder(a.difficulty) - getPhysicsDifficultyOrder(b.difficulty)
    || a.position - b.position
    || a.external_id - b.external_id
  )

  return sortedTasks
}

/**
 * Safely decode a storage path that may already contain URL-encoded characters.
 * The importer stores paths with encoded chars (e.g. "65186%20-%201.png").
 * getPublicUrl would double-encode them (%20→%2520), producing broken URLs.
 * Decoding first lets Supabase re-encode correctly to a single %20.
 *
 * Cyrillic filenames use 'x' as escape prefix (xD0x9F…) — those are pure ASCII
 * and pass through unchanged since 'x' is not a percent-encoded character.
 *
 * Falls back to the original path on malformed sequences (e.g. lone %) so a
 * bad DB record never crashes the page.
 */
export function safeDecodeStoragePath(path: string): string {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

/**
 * Base URL for catalog assets served from external storage (Cloudflare R2).
 * When set (e.g. "https://assets.alminion.ru"), asset URLs are built as
 * `${base}/${path}` with per-segment percent-encoding. When empty, falls back
 * to Supabase Storage public URLs (legacy behaviour, incl. the /render/image
 * workaround for PNGs imported with a wrong Content-Type).
 */
const ASSETS_BASE_URL: string = (import.meta.env.VITE_ASSETS_BASE_URL ?? '').replace(/\/+$/, '')
// Complete TeX exports for the archived tasks already assigned in Physics 11A.
const restoredPhysicsSessions = new Set([
  '28280', '28281', '32955', '32956', '34760', '35343', '35344', '75358',
  '75359', '117854', '117855', '190766', '190767', '194127', '195445', '196071',
  '199706', '200185', '200186', '204113', '206003', '211306', '211307', '211501',
  '212185', '212190', '212192', '212199', '212254', '212255', '236924', '236925',
  '241059', '241060', '275635', '275636', '276251', '276252', '276267', '276268',
  '282566', '282567', '290130', '290241', '290642', '291279', '291280', '292010',
  '292011', '330821', '330854', '338894', '338895', '379701', '379702', '382170',
  '382171', '150717', '273647', '273648',
])

// This archived solution still has missing SVG originals. Only its verified graph is local.
const restoredPhysicsFiles = new Set(['physics-ege/150718/f-29-3-pict64.png'])

export function getAssetUrl(storagePath: string): string {
  const decoded = safeDecodeStoragePath(storagePath)
  const session = /^physics-ege\/(\d+)\/[^/]+$/.exec(decoded)?.[1]
  const baseUrl = restoredPhysicsFiles.has(decoded) || (session && restoredPhysicsSessions.has(session))
    ? `${import.meta.env.BASE_URL}assets/physics-legacy-v1`
    : ASSETS_BASE_URL
  if (baseUrl) {
    // Object keys are stored decoded ("1 (1).png"); encode each path
    // segment so spaces/parentheses/Cyrillic survive as a valid URL.
    const encoded = decoded.split('/').map(encodeURIComponent).join('/')
    return `${baseUrl}/${encoded}`
  }
  // PNG/JPEG files were imported with Content-Type: image/svg+xml (wrong).
  // The /render/image/ endpoint reads actual bytes and serves the correct MIME type.
  const lower = decoded.toLowerCase()
  if (lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    const { data } = supabase.storage.from(BUCKET).getPublicUrl(decoded, { transform: { quality: 100 } })
    return data.publicUrl
  }
  const { data } = supabase.storage.from(BUCKET).getPublicUrl(decoded)
  return data.publicUrl
}

// ── Sections ──────────────────────────────────────────────────────────────────

/**
 * Разделы каталога с числом задач и личным прогрессом.
 *
 * Список разделов и счётчики задач загружаются параллельно и кэшируются.
 */
async function loadCatalogSections(
  subject?: string,
  examType?: string,
): Promise<CatalogSection[]> {
  const sectionsQuery = (() => {
    let q = db.from('catalog_sections').select('*').eq('is_published', true)
    if (subject)  q = q.eq('subject', subject)
    if (examType) q = q.eq('exam_type', examType)
    return q.order('position')
  })()

  const [sectionsRes, countsRes] = await Promise.all([
    sectionsQuery,
    db.rpc('get_catalog_section_counts', {
      p_subject:   subject   ?? null,
      p_exam_type: examType  ?? null,
    }),
  ])

  if (sectionsRes.error) throw new Error(sectionsRes.error.message ?? 'Не удалось загрузить каталог')
  if (countsRes.error)   throw new Error(countsRes.error.message ?? 'Не удалось загрузить каталог')

  const countBySec: Record<string, number> = {}
  const part1BySec: Record<string, number> = {}
  const part2BySec: Record<string, number> = {}
  for (const row of (countsRes.data ?? []) as {
    section_id: string
    task_count: number
    part1_count?: number | null
    part2_count?: number | null
  }[]) {
    countBySec[row.section_id] = row.task_count
    part1BySec[row.section_id] = row.part1_count ?? 0
    part2BySec[row.section_id] = row.part2_count ?? 0
  }

  return ((sectionsRes.data ?? []) as CatalogSection[]).map(s => ({
    ...s,
    task_count:      countBySec[s.id] ?? 0,
    part1_count:     part1BySec[s.id] ?? 0,
    part2_count:     part2BySec[s.id] ?? 0,
  }))
}

function catalogSectionsKey(userId?: string, subject?: string, examType?: string, retryKey = 0, role?: string) {
  return ['catalog-sections', userId ?? 'anon', subject ?? 'all', examType ?? 'all', retryKey, role ?? ''] as const
}

export function useCatalogSections(subject?: string, examType?: string, _retryKey?: number, enabled = true) {
  const { profile } = useAuthStore()
  const solutions = useVerifiedCatalogSolutions(enabled)
  const query = useQuery({
    queryKey: catalogSectionsKey(profile?.id, subject, examType, _retryKey, profile?.role),
    enabled: enabled && Boolean(profile?.id),
    staleTime: CATALOG_STRUCTURE_CACHE_MS,
    gcTime: CATALOG_STRUCTURE_CACHE_MS * 6,
    queryFn: () => loadCatalogSections(subject, examType),
  })
  const sections = useMemo(() => {
    const done = new Map<string, number>()
    for (const { catalog_tasks: task } of solutions) {
      done.set(task.section_id, (done.get(task.section_id) ?? 0) + 1)
    }
    return (query.data ?? []).map(section => ({ ...section, completed_count: done.get(section.id) ?? 0 }))
  }, [query.data, solutions])

  return {
    sections,
    loading: query.isLoading,
    error: query.error instanceof Error ? query.error.message : query.error ? 'Не удалось загрузить каталог' : null,
  }
}

type SectionHeader = Pick<CatalogSection, 'id' | 'title' | 'subject' | 'exam_number'>

export function useCatalogSectionHeader(sectionId?: string, subject?: string, examType?: string, retryKey = 0, view: CatalogViewMode = 'exam') {
  const { profile } = useAuthStore()
  const queryClient = useQueryClient()
  const physicsTopics = view === 'physics-topics' && subject === 'Физика' && examType === 'ЕГЭ'
  const sectionsKey = physicsTopics
    ? getCatalogPhysicsQueryKeys(profile?.id).sections
    : catalogSectionsKey(profile?.id, subject, examType, 0, profile?.role)
  const physicsHeader = (id: string, title: string): SectionHeader => ({
    id, title, subject: 'Физика', exam_number: null,
  })
  const query = useQuery({
    queryKey: ['catalog-section-header', profile?.id, profile?.role, sectionId, retryKey, view],
    enabled: Boolean(profile?.id && sectionId),
    staleTime: CATALOG_STRUCTURE_CACHE_MS,
    initialData: () => {
      if (retryKey !== 0) return undefined
      if (!physicsTopics) return queryClient.getQueryData<CatalogSection[]>(sectionsKey)?.find(section => section.id === sectionId)
      const group = queryClient.getQueryData<{ sections: CatalogTopic[] }>(sectionsKey)?.sections.find(section => section.id === sectionId)
      return group ? physicsHeader(group.id, group.title) : undefined
    },
    initialDataUpdatedAt: () => queryClient.getQueryState(sectionsKey)?.dataUpdatedAt,
    queryFn: async (): Promise<SectionHeader | null> => {
      if (physicsTopics) {
        const virtualNumber = /^physics-topics-section-(\d+)$/.exec(sectionId ?? '')?.[1]
        if (virtualNumber) {
          const title = AI_PHYSICS_SECTION_META[Number(virtualNumber)]
          return title ? physicsHeader(sectionId!, title) : null
        }
        const { data, error } = await fetchCatalogTopicsWithPublishedFallback(published => {
          let groups = db.from('catalog_topics').select('id,title')
            .eq('id', sectionId).eq('subject', 'Физика').eq('exam_type', 'ЕГЭ')
          if (published) groups = groups.eq('is_published', true)
          return groups.limit(1)
        })
        if (error) throw new Error(error.message ?? 'Не удалось загрузить раздел')
        const group = data?.[0] as Pick<CatalogTopic, 'id' | 'title'> | undefined
        return group ? physicsHeader(group.id, group.title) : null
      }
      // Видимость опубликованной строки уже ограничена подпиской в RLS.
      const { data, error } = await db.from('catalog_sections')
        .select('id,title,subject,exam_number').eq('id', sectionId).eq('is_published', true).maybeSingle()
      if (error) throw new Error(error.message ?? 'Не удалось загрузить раздел')
      return data
    },
  })

  return {
    section: query.data,
    locked: query.data === null,
    error: query.error instanceof Error ? query.error.message : null,
  }
}

export function useCatalogPhysicsTopicSections(enabled: boolean, _retryKey?: number) {
  const { profile } = useAuthStore()
  const solutions = useVerifiedCatalogSolutions(enabled)
  const queryKey = getCatalogPhysicsQueryKeys(profile?.id, _retryKey)
  const query = useQuery({
    queryKey: queryKey.sections,
    enabled: Boolean(profile?.id && enabled),
    staleTime: PHYSICS_TOPICS_CACHE_MS,
    gcTime: PHYSICS_TOPICS_CACHE_MS * 6,
    queryFn: () => loadPhysicsTopicSections(profile!.id),
  })
  const { sections, totalCompletedCount } = useMemo(() => {
    const byTopic = verifiedTaskIdsByTopic(solutions, true)
    const completed = new Set<string>()
    const sections = (query.data?.sections ?? []).map(section => {
      const group = new Set<string>()
      const children = section.children?.map(topic => {
        const ids = byTopic.get(topic.id)
        ids?.forEach(id => { group.add(id); completed.add(id) })
        return { ...topic, completed_count: ids?.size ?? 0 }
      })
      return { ...section, children, completed_count: group.size }
    })
    return { sections, totalCompletedCount: completed.size }
  }, [query.data, solutions])

  return {
    sections: enabled ? sections : [],
    totalTaskCount: enabled ? (query.data?.totalTaskCount ?? 0) : 0,
    totalCompletedCount: enabled ? totalCompletedCount : 0,
    loading: enabled ? query.isLoading : false,
    error: enabled ? (query.error instanceof Error ? query.error.message : query.error ? 'Не удалось загрузить каталог' : null) : null,
  }
}

// ── Topics for a section ──────────────────────────────────────────────────────

export function useCatalogTopics(
  sectionId: string | undefined,
  _retryKey?: number,
  view: CatalogViewMode = 'exam',
  subject?: string,
  examType?: string,
) {
  const { profile } = useAuthStore()
  const solutions = useVerifiedCatalogSolutions(Boolean(sectionId))
  const isPhysicsTopicsView = view === 'physics-topics' && subject === 'Физика' && examType === 'ЕГЭ'
  const queryKey = getCatalogPhysicsQueryKeys(profile?.id, _retryKey, sectionId)

  const physicsTopicsQuery = useQuery({
    queryKey: queryKey.sectionTopics,
    enabled: Boolean(profile?.id && sectionId && isPhysicsTopicsView),
    staleTime: PHYSICS_TOPICS_CACHE_MS,
    gcTime: PHYSICS_TOPICS_CACHE_MS * 6,
    queryFn: () => loadPhysicsSectionTopics(sectionId!, profile!.id),
  })

  // Обычный (экзаменационный) вид: один запрос вместо ~32 последовательных,
  // и через react-query — возврат в уже открытый раздел берётся из кэша,
  // а не перезапрашивается заново.
  const examTopicsQuery = useQuery({
    queryKey: ['catalog-section-topic-tree', profile?.id ?? 'anon', sectionId ?? 'none', _retryKey ?? 0] as const,
    enabled: Boolean(profile?.id && sectionId && !isPhysicsTopicsView),
    staleTime: CATALOG_STRUCTURE_CACHE_MS,
    gcTime: CATALOG_STRUCTURE_CACHE_MS * 6,
    queryFn: () => loadSectionTopicTree(sectionId!),
  })

  const query = isPhysicsTopicsView ? physicsTopicsQuery : examTopicsQuery
  const topics = useMemo(() => {
    const done = verifiedTaskIdsByTopic(solutions, isPhysicsTopicsView, sectionId)
    return (query.data ?? []).map(topic => ({ ...topic, completed_count: done.get(topic.id)?.size ?? 0 }))
  }, [query.data, sectionId, isPhysicsTopicsView, solutions])
  return {
    topics,
    loading: query.isLoading,
    error: query.error instanceof Error ? query.error.message : query.error ? 'Не удалось загрузить каталог' : null,
  }
}

// ── Direction task counts (for landing picker) ────────────────────────────────

/**
 * Четыре карточки лендинга каталога.
 *
 * С §246 главная каталога рисует столбики по номерам из `catalog_my_overview()`,
 * а эти числа — то, что стоит на карточках экзаменов СРАЗУ, пока функция не
 * ответила (или если упала): войти в номера можно без ожидания.
 *
 * taskCount ЗАФИКСИРОВАН в коде намеренно (решение владельца 2026-07-30:
 * «сделай это просто фиксированными числами, чтобы они не подгружались откуда
 * либо»). Раньше числа тянулись RPC get_catalog_direction_counts, и лендинг
 * ждал ответа: замер на проде до оптимизации — 2645 мс на один запрос
 * (полный проход по catalog_tasks с широкими строками контента). Индекс
 * catalog_tasks_counts_covering_idx (миграция 20260730_catalog_counts_covering_index)
 * сбил это до ~10 мс, но лендингу и этого ждать незачем: числа показываются
 * округлёнными («9.5 тыс.»), меняются только при заливке новых задач в
 * каталог и ни на что в логике не влияют.
 *
 * КАК ОБНОВИТЬ после пополнения каталога:
 *   select * from get_catalog_direction_counts();
 * и вписать сюда. Округление до десятых долей тысячи (numFmt в CatalogPage)
 * скрывает расхождение примерно до ±50 задач, так что точность здесь
 * заведомо избыточна.
 *
 * Снято 2026-07-30: math_ege 9515, math_oge 5972, physics_ege 3386, physics_oge 2910.
 */
export const DIRECTIONS = [
  { key: 'math-ege',    subject: 'Математика', examType: 'ЕГЭ', subjectSlug: 'math',    examSlug: 'ege',
    label: 'Математика ЕГЭ', desc: 'Профильная математика, задания №1–19', taskCount: 9515 },
  { key: 'math-oge',    subject: 'Математика', examType: 'ОГЭ', subjectSlug: 'math',    examSlug: 'oge',
    label: 'Математика ОГЭ', desc: 'Подготовка к экзамену за 9 класс', taskCount: 5972 },
  { key: 'physics-ege', subject: 'Физика',     examType: 'ЕГЭ', subjectSlug: 'physics', examSlug: 'ege',
    label: 'Физика ЕГЭ',     desc: 'Задачи первой и второй части', taskCount: 3386 },
  { key: 'physics-oge', subject: 'Физика',     examType: 'ОГЭ', subjectSlug: 'physics', examSlug: 'oge',
    label: 'Физика ОГЭ',     desc: 'Задания по всем разделам экзамена', taskCount: 2910 },
] as const

export type DirectionKey = typeof DIRECTIONS[number]['key']

// Счётчики направлений больше не читаются из базы: числа зафиксированы в
// DIRECTIONS выше (см. комментарий там). Хук useCatalogDirectionCounts и тип
// DirectionCountRow удалены как мёртвый код — RPC get_catalog_direction_counts
// в базе оставлена, ей теперь пользуются только для обновления констант.

// ── Single task by id ────────────────────────────────────────────────────────

export function useCatalogTask(taskId: string | undefined) {
  const profile = useAuthStore(s => s.profile)
  const query = useQuery({
    queryKey: ['catalog-task', profile?.id, profile?.role, taskId],
    enabled: Boolean(profile?.id && taskId),
    staleTime: CATALOG_STRUCTURE_CACHE_MS,
    retry: false,
    queryFn: async ({ signal }) => {
      const { data, error } = await db.from('catalog_tasks')
        .select(`${TASK_ROW_SELECT},${TASK_ASSETS_SELECT},section:catalog_sections(id,external_id,subject,exam_type,exam_number,title,position),links:catalog_task_topics(topic_id)`)
        .eq('id', taskId)
        .order('position', { referencedTable: 'assets' })
        .limit(1, { referencedTable: 'links' })
        .abortSignal(signal)
        .single()
      if (error || !data) throw new Error(error?.message ?? 'Задача не найдена')

      const { links, ...task } = data as TaskWithLinks
      if (!task.section) throw new Error('Не удалось загрузить раздел задачи')
      const [texts, assets] = await Promise.all([
        fetchCatalogTaskTexts([task.id]),
        loadCompleteTaskAssets(task),
      ])
      return { ...applyTaskTexts(task, texts.get(task.id)), assets, hasTopicAssigned: Boolean(links?.length) }
    },
  })
  return {
    task: query.data ?? null,
    loading: query.isPending && Boolean(taskId),
    error: query.error instanceof Error ? query.error.message : null,
  }
}

// ── Batch-load tasks by explicit ID list (for CollectionDetailPage) ───────────

export function useCatalogTasksBatch(taskIds: string[]) {
  const { profile } = useAuthStore()
  const [tasks,   setTasks]   = useState<(CatalogTask & { assets: CatalogTaskAsset[] })[]>([])
  const [loading, setLoading] = useState(false)
  const [error,   setError]   = useState<string | null>(null)

  // Stable key so useEffect only re-runs when the ID list actually changes
  const idsKey = taskIds.join(',')

  useEffect(() => {
    if (!profile || taskIds.length === 0) { setTasks([]); setLoading(false); return }
    let cancelled = false
    setLoading(true)
    setError(null)

    async function load() {
      try {
        // Chunk .in() to ≤50 UUIDs to avoid URL truncation
        const CHUNK = 50
        const allTasks: CatalogTask[] = []
        for (let i = 0; i < taskIds.length; i += CHUNK) {
          const { data, error: e } = await db
            .from('catalog_tasks')
            .select('id, external_id, section_id, subject, exam_type, statement_html, source_url, has_answer, has_solution, max_points, position, exam_part')
            .in('id', taskIds.slice(i, i + CHUNK))
            .eq('is_published', true)
          if (e || cancelled) { if (!cancelled) setError(e?.message ?? 'Не удалось загрузить каталог'); setLoading(false); return }
          allTasks.push(...(data ?? []))
        }
        // §262: ответы и разборы — по правилу сервера (персоналу — все).
        const textsById = await fetchCatalogTaskTexts(allTasks.map(t => t.id))
        if (cancelled) return
        for (let k = 0; k < allTasks.length; k++) allTasks[k] = applyTaskTexts(allTasks[k], textsById.get(allTasks[k].id))

        // Иллюстрации всех задач загружаются ограниченно-параллельно.
        const allAssets = await fetchCatalogAssetsByTaskIds(taskIds)

        if (cancelled) return

        const assetsByTask: Record<string, CatalogTaskAsset[]> = {}
        for (const a of allAssets) {
          const tid = (a as CatalogTaskAsset & { task_id: string }).task_id
          if (!assetsByTask[tid]) assetsByTask[tid] = []
          assetsByTask[tid].push(a)
        }

        // Batch-load sections referenced by these tasks (for codifier section titles)
        const sectionIds = [...new Set(allTasks.map(t => t.section_id).filter(Boolean))]
        const sectionsById: Record<string, CatalogSection> = {}
        for (let i = 0; i < sectionIds.length; i += CHUNK) {
          const { data: secs, error: sectionsError } = await db
            .from('catalog_sections')
            .select('id, external_id, subject, exam_type, exam_number, title, position')
            .in('id', sectionIds.slice(i, i + CHUNK))
          if (sectionsError || cancelled) { if (!cancelled) setError(sectionsError?.message ?? 'Не удалось загрузить каталог'); setLoading(false); return }
          for (const s of secs ?? []) sectionsById[s.id] = s
        }

        if (cancelled) return

        // Preserve the original taskIds order
        const taskMap = new Map(allTasks.map(t => [t.id, t]))
        setTasks(
          taskIds
            .map(id => taskMap.get(id))
            .filter((t): t is CatalogTask => !!t)
            .map(t => ({
              ...t,
              assets: assetsByTask[t.id] ?? [],
              section: sectionsById[t.section_id],
              sectionTitle: sectionsById[t.section_id]?.title ?? null,
            }))
        )
        setLoading(false)
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : 'Не удалось загрузить каталог')
          setLoading(false)
        }
      }
    }

    load()
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile, idsKey])

  return { tasks, loading, error }
}

// ── Search tasks in a section (includes unassigned tasks) ─────────────────────

export interface CatalogSearchResult extends CatalogTask {
  hasTopicAssigned?: boolean
}

export const CATALOG_TASK_ID_LIMIT = 100

export function parseCatalogTaskIds(query: string): number[] | null {
  const tokens = query.trim().replace(/([#№])\s+(?=\d)/g, '$1').split(/[\s,;]+/).filter(Boolean)
  if (!tokens.length || tokens.some(token => !/^[#№]?\d+$/.test(token))) return null
  const ids = tokens.map(token => Number(token.replace(/^[#№]/, '')))
  if (ids.some(id => !Number.isInteger(id) || id < 1 || id > 2_147_483_647)) return null
  return [...new Set(ids)]
}

export function useCatalogTaskIdSearch(ids: number[], subject: string, examType: string) {
  const { profile } = useAuthStore()
  return useQuery({
    queryKey: ['catalog-task-id-search', profile?.id, profile?.role, subject, examType, ids],
    enabled: Boolean(profile?.id && ids.length && ids.length <= CATALOG_TASK_ID_LIMIT),
    staleTime: CATALOG_STRUCTURE_CACHE_MS,
    queryFn: async ({ signal }) => {
      const { data, error } = await db.from('catalog_tasks')
        .select(`${TASK_ROW_SELECT},${TASK_ASSETS_SELECT}`)
        .eq('subject', subject)
        .eq('exam_type', examType)
        .eq('is_published', true)
        .in('external_id', ids)
        .order('position', { referencedTable: 'assets' })
        .abortSignal(signal)
      if (error) throw new Error(error.message ?? 'Не удалось найти задания')
      const byId = new Map(((data ?? []) as CatalogTask[]).map(task => [task.external_id, task]))
      return ids.flatMap(id => {
        const task = byId.get(id)
        return task ? [applyTaskTexts(task, undefined)] : []
      })
    },
  })
}

export function useCatalogSearch(query: string, sectionId: string | undefined, enabled = true, { summaryOnly = false } = {}) {
  const { profile } = useAuthStore()
  const [results, setResults] = useState<CatalogSearchResult[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const q = query.trim()
    if (!enabled || !profile || !sectionId || q.length < 2) { setResults([]); setLoading(false); setError(null); return }
    let cancelled = false

    async function search() {
      setLoading(true)
      setError(null)
      try {
        const makeQuery = () => {
          let request = db.from('catalog_tasks')
            .select(`${TASK_ROW_SELECT},links:catalog_task_topics(topic_id)${summaryOnly ? '' : `,${TASK_ASSETS_SELECT}`}`)
            .eq('section_id', sectionId)
            .eq('is_published', true)
            .limit(1, { referencedTable: 'links' })
          if (!summaryOnly) request = request.order('position', { referencedTable: 'assets' })
          return request
        }

        const ids = parseCatalogTaskIds(q)
        let data: TaskWithLinks[] | null = null
        let err = null

        if (ids) {
          if (ids.length > CATALOG_TASK_ID_LIMIT) throw new Error(`За один раз можно искать до ${CATALOG_TASK_ID_LIMIT} ID.`)
          const res = await makeQuery().in('external_id', ids)
          const byId = new Map(((res.data ?? []) as TaskWithLinks[]).map(task => [task.external_id, task]))
          data = ids.flatMap(id => {
            const task = byId.get(id)
            return task ? [task] : []
          })
          err = res.error
        }

        // Preserve the text fallback for a single bare number inside a section.
        if (!ids || (/^\d+$/.test(q) && !err && !data?.length)) {
          const res = await makeQuery()
            .ilike('statement_html', `%${q}%`)
            .order('position')
            .limit(50)
          if (!err) { data = res.data; err = res.error }
        }

        if (cancelled) return
        if (err) throw new Error(err.message ?? 'Не удалось загрузить каталог')

        const rows = data ?? []
        if (summaryOnly) {
          setResults(rows.map(({ links, ...task }) => ({
            ...applyTaskTexts(task, undefined),
            hasTopicAssigned: Boolean(links?.length),
          })))
          setLoading(false)
          return
        }
        const [texts, assets] = await Promise.all([
          fetchCatalogTaskTexts(rows.map(row => row.id)),
          Promise.all(rows.map(loadCompleteTaskAssets)),
        ])
        if (!cancelled) {
          setResults(rows.map(({ links, ...task }, index) => ({
            ...applyTaskTexts(task, texts.get(task.id)),
            assets: assets[index],
            hasTopicAssigned: Boolean(links?.length),
          })))
          setLoading(false)
        }
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : 'Не удалось загрузить каталог')
          setLoading(false)
        }
      }
    }

    const timer = setTimeout(search, 300)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [enabled, profile, query, sectionId, summaryOnly])

  return { results, loading, error }
}

// ── Tasks for a topic ─────────────────────────────────────────────────────────

type TopicTaskIndexRow = Pick<CatalogTask, 'id' | 'position' | 'external_id' | 'difficulty'> & {
  completed: { task_id: string }[]
}

type TopicTaskIndexEntry = Omit<TopicTaskIndexRow, 'completed'> & { done: boolean }
type TopicTaskOptions = {
  view: CatalogViewMode
  retryKey: number
  filter: 'all' | 'done' | 'todo'
  difficulties: ReadonlySet<PhysicsDifficulty>
  pageSize: number
  visibleCount: number
}

async function loadTopicTaskIndex(topicId: string, userId: string, view: CatalogViewMode, signal: AbortSignal) {
  // Индекс нужен для точных счётчиков и фильтров по всей теме. Тяжёлые поля
  // задач и иллюстрации запрашиваются отдельно только для видимых порций.
  // Сначала отбираем связи по индексу topic_id. Внутри темы task_id уникален,
  // поэтому границы порций стабильны даже при одинаковых позициях задач.
  const links = await fetchAllPagedRows<{ task: TopicTaskIndexRow }>((from, to) => {
    let query = db.from('catalog_task_topics')
      .select('task:catalog_tasks!inner(id,position,external_id,difficulty,completed:catalog_task_attempts(task_id))')
      .eq('topic_id', topicId)
      .eq('task.is_published', true)
      .eq('task.completed.profile_id', userId)
      .eq('task.completed.verdict', 'correct')
      .limit(1, { referencedTable: 'task.completed' })
      .order('task_id')
    if (view === 'physics-topics') query = query.eq('source', AI_PHYSICS_SOURCE).eq('is_primary', true)
    return query.range(from, to).abortSignal(signal)
  })

  const rows = links.map(link => link.task)
  const physics = view === 'physics-topics'
  rows.sort((a, b) =>
    (physics ? getPhysicsDifficultyOrder(a.difficulty) - getPhysicsDifficultyOrder(b.difficulty) : 0)
    || a.position - b.position
    || (physics ? a.external_id - b.external_id : 0)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )
  return rows.map(({ completed, ...task }): TopicTaskIndexEntry => ({ ...task, done: completed.length > 0 }))
}

async function loadTopicTaskPage(ids: string[], signal: AbortSignal): Promise<CatalogTask[]> {
  const [rows, texts] = await Promise.all([
    db.from('catalog_tasks')
      .select(`${TASK_ROW_SELECT},${TASK_ASSETS_SELECT}`)
      .eq('is_published', true)
      .in('id', ids)
      .order('position', { referencedTable: 'assets' })
      .abortSignal(signal),
    fetchCatalogTaskTexts(ids),
  ])
  if (rows.error) throw new Error(rows.error.message ?? 'Не удалось загрузить задачи')
  return ((rows.data ?? []) as CatalogTask[]).map(task => applyTaskTexts(task, texts.get(task.id)))
}

type TopicPage = { tasks: CatalogTask[]; expiresAt: number }

// При смене фильтра часть карточек уже получена в других порциях. Срок
// доступа к текстам не продлеваем: новая порция устаревает вместе с самой старой.
async function loadTopicPage(client: QueryClient, scope: readonly unknown[], ids: string[], signal: AbortSignal): Promise<TopicPage> {
  const now = Date.now()
  const missing = new Set(ids)
  const tasks: CatalogTask[] = []
  let expiresAt = now + CATALOG_STRUCTURE_CACHE_MS
  for (const page of client.getQueryCache().findAll({ queryKey: scope })) {
    const cached = page.state.data as TopicPage | undefined
    if (!cached || page.state.isInvalidated || cached.expiresAt <= now) continue
    for (const task of cached.tasks) {
      if (!missing.delete(task.id)) continue
      tasks.push(task)
      expiresAt = Math.min(expiresAt, cached.expiresAt)
    }
    if (!missing.size) break
  }
  if (missing.size) tasks.push(...await loadTopicTaskPage([...missing], signal))
  return { tasks, expiresAt }
}

export function useCatalogTopicTasks(topicId: string | undefined, options: TopicTaskOptions) {
  const { profile } = useAuthStore()
  const client = useQueryClient()
  const syncCompletion = useCatalogCompletionSync()
  const { view, retryKey, filter, difficulties, pageSize, visibleCount } = options
  const userId = profile?.id
  const key = ['catalog-topic-task-index', userId, topicId, view, retryKey, profile?.role] as const
  const index = useQuery({
    queryKey: key,
    enabled: Boolean(userId && topicId),
    staleTime: CATALOG_STRUCTURE_CACHE_MS,
    queryFn: ({ signal }) => loadTopicTaskIndex(topicId!, userId!, view, signal),
  })
  const filtered = useMemo(() => (index.data ?? []).filter(task => {
    if ((filter === 'done' && !task.done) || (filter === 'todo' && task.done)) return false
    return !difficulties.size || (task.difficulty != null && difficulties.has(task.difficulty))
  }), [index.data, filter, difficulties])
  const visible = useMemo(() => filtered.slice(0, visibleCount), [filtered, visibleCount])
  const visibleIds = useMemo(() => visible.map(task => task.id), [visible])
  const idsByPage = useMemo(() => chunk(visibleIds, pageSize), [visibleIds, pageSize])
  const scope = ['catalog-topic-task-page', userId, profile?.role, retryKey, topicId, view] as const
  const pages = useQueries({
    queries: idsByPage.map(ids => ({
      queryKey: [...scope, ids] as const,
      queryFn: ({ signal }: { signal: AbortSignal }) => loadTopicPage(client, scope, ids, signal),
      staleTime: ({ state }: { state: { data?: TopicPage; dataUpdatedAt: number } }) =>
        state.data ? Math.max(0, state.data.expiresAt - state.dataUpdatedAt) : CATALOG_STRUCTURE_CACHE_MS,
    })),
  })

  const loadedTasks = new Map(pages.flatMap(page => (page.data?.tasks ?? []).map(task => [task.id, task] as const)))
  const tasks = visible.flatMap(row => {
    const task = loadedTasks.get(row.id)
    return task ? [{ ...task, is_completed: row.done }] : []
  })
  const error = index.error ?? pages.find(page => page.error)?.error
  return {
    tasks, visibleIds,
    loading: index.isLoading || Boolean(pages[0]?.isLoading),
    loadingMore: Boolean(pages.slice(1).some(page => page.isLoading)),
    error: error instanceof Error ? error.message : null,
    totalCount: index.data?.length ?? 0,
    doneCount: index.data?.filter(task => task.done).length ?? 0,
    filteredCount: filtered.length,
    syncCompletion,
  }
}

export function useCatalogCompletionSync() {
  const { profile } = useAuthStore()
  const queryClient = useQueryClient()
  return (taskId: string) => {
    if (!profile?.id) return
    // Одна задача может встречаться в нескольких темах.
    queryClient.setQueriesData<TopicTaskIndexEntry[]>({ queryKey: ['catalog-topic-task-index', profile.id] }, rows =>
      rows?.map(task => task.id === taskId ? { ...task, done: true } : task),
    )
    void queryClient.invalidateQueries({ queryKey: ['catalog-verified-solutions', profile.id] })
  }
}

export function useCatalogTasks(topicId: string | undefined, _retryKey?: number, view: CatalogViewMode = 'exam') {
  const { profile } = useAuthStore()
  const queryKey = getCatalogPhysicsQueryKeys(profile?.id, _retryKey, undefined, topicId)
  const physicsTasksQuery = useQuery({
    queryKey: queryKey.topicTasks,
    enabled: Boolean(profile?.id && topicId && view === 'physics-topics'),
    staleTime: PHYSICS_TOPICS_CACHE_MS,
    gcTime: PHYSICS_TOPICS_CACHE_MS * 6,
    queryFn: () => loadPhysicsTopicTasks(topicId!),
  })
  const [tasks, setTasks] = useState<CatalogTask[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!profile || !topicId) return
    if (view === 'physics-topics') return
    let cancelled = false

    async function load() {
      setLoading(true)
      setError(null)
      try {
        // Paginated fetch — guard against topics that could exceed 1000 tasks
        const taskIds = await fetchAllTopicTaskIds(topicId!)
        if (!taskIds.length) { if (!cancelled) { setTasks([]); setLoading(false) } return }

        const tasksData = await fetchTasksByIds(taskIds)
        if (cancelled) return

        const allAssets = await fetchCatalogAssetsByTaskIds(taskIds)
        if (cancelled) return
        const assetsByTask: Record<string, CatalogTaskAsset[]> = {}
        for (const a of allAssets) {
          const aid = (a as CatalogTaskAsset & { task_id: string }).task_id
          if (!assetsByTask[aid]) assetsByTask[aid] = []
          assetsByTask[aid].push(a as CatalogTaskAsset)
        }

        const enrichedTasks = tasksData.map((t: CatalogTask) => ({
          ...t,
          difficulty: t.difficulty ?? null,
          assets:       assetsByTask[t.id] ?? [],
        }))

        setTasks(enrichedTasks)
        setLoading(false)
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : 'Не удалось загрузить каталог')
          setLoading(false)
        }
      }
    }

    load()
    return () => { cancelled = true }
  }, [profile, topicId, _retryKey, view])

  if (view === 'physics-topics') {
    return {
      tasks: physicsTasksQuery.data ?? [],
      loading: physicsTasksQuery.isLoading,
      error: physicsTasksQuery.error instanceof Error ? physicsTasksQuery.error.message : physicsTasksQuery.error ? 'Не удалось загрузить каталог' : null,
    }
  }

  return { tasks, loading, error }
}

async function loadCatalogTaskTopicLinks(taskId: string): Promise<CatalogTaskTopicLink[]> {
  const { data, error } = await db
    .from('catalog_task_topics')
    .select('task_id, topic_id, is_primary, source, catalog_topics(id, external_id, title)')
    .eq('task_id', taskId)
    .eq('source', AI_PHYSICS_SOURCE)
    .order('is_primary', { ascending: false })

  if (error) throw new Error(error.message ?? 'Не удалось загрузить темы задачи')

  return ((data ?? []) as Array<{
    task_id: string
    topic_id: string
    is_primary: boolean
    source: string | null
    catalog_topics?: { id: string; external_id: number; title: string } | null
  }>).map(row => ({
    task_id: row.task_id,
    topic_id: row.topic_id,
    is_primary: row.is_primary,
    source: row.source,
    topic: row.catalog_topics ?? null,
  }))
}

function ensureAffectedRowsCount(count: number, fallbackMessage = 'Не удалось (недостаточно прав)') {
  if (count <= 0) throw new Error(fallbackMessage)
}

export function useCatalogPhysicsTaskTopicEditor(taskId: string | undefined, topicId?: string, sectionId?: string, retryKey?: number) {
  const { profile } = useAuthStore()
  const queryClient = useQueryClient()
  const canEdit = profile?.role === 'admin' || profile?.role === 'owner'
  const editorTopics = physicsTopicsCatalog
    .map(topic => ({
      ...topic,
      sectionTitle: getPhysicsEditorSectionTitle(topic.external_id),
    }))
    .sort((a, b) => a.external_id - b.external_id)
  const linksQuery = useQuery({
    queryKey: ['catalog-physics-task-topic-links', taskId ?? 'none'],
    enabled: Boolean(canEdit && taskId),
    staleTime: 30_000,
    gcTime: PHYSICS_TOPICS_CACHE_MS,
    queryFn: () => loadCatalogTaskTopicLinks(taskId!),
  })

  const invalidateCatalog = useCallback(async () => {
    const keys = getCatalogPhysicsQueryKeys(profile?.id, retryKey, sectionId, topicId)
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['catalog-physics-task-topic-links', taskId ?? 'none'] }),
      queryClient.invalidateQueries({ queryKey: ['catalog-physics-topic-sections', profile?.id ?? 'anon'] }),
      queryClient.invalidateQueries({ queryKey: ['catalog-physics-section-topics', profile?.id ?? 'anon'] }),
      queryClient.invalidateQueries({ queryKey: ['catalog-physics-topic-tasks', profile?.id ?? 'anon'] }),
      queryClient.invalidateQueries({ queryKey: ['catalog-topic-task-index', profile?.id] }),
      queryClient.invalidateQueries({ queryKey: keys.sections }),
      queryClient.invalidateQueries({ queryKey: keys.sectionTopics }),
      queryClient.invalidateQueries({ queryKey: keys.topicTasks }),
    ])
  }, [profile?.id, queryClient, retryKey, sectionId, taskId, topicId])

  const addTopic = useCallback(async (nextTopicId: string) => {
    if (!taskId) throw new Error('Задача не найдена')
    const links = linksQuery.data ?? []
    if (links.some(link => link.topic_id === nextTopicId)) throw new Error('Эта тема уже назначена задаче')
    if (links.length >= 3) throw new Error('Можно назначить не более 3 тем')

    const { data, error } = await db
      .from('catalog_task_topics')
      .insert({ task_id: taskId, topic_id: nextTopicId, is_primary: false, source: AI_PHYSICS_SOURCE })
      .select('topic_id')

    if (error) throw new Error(error.message ?? 'Не удалось добавить тему')
    ensureAffectedRowsCount((data ?? []).length)
    await invalidateCatalog()
  }, [invalidateCatalog, linksQuery.data, taskId])

  const replacePrimary = useCallback(async (nextTopicId: string) => {
    if (!taskId) throw new Error('Задача не найдена')
    const links = linksQuery.data ?? []
    const currentPrimary = links.find(link => link.is_primary) ?? null
    if (currentPrimary?.topic_id === nextTopicId) return
    const existingTarget = links.find(link => link.topic_id === nextTopicId) ?? null
    if (!existingTarget && links.length >= 3) throw new Error('Чтобы сменить primary на новую тему, сначала уберите одну из текущих')

    if (currentPrimary) {
      const { data: demotedRows, error: demoteError } = await db
        .from('catalog_task_topics')
        .update({ is_primary: false })
        .eq('task_id', taskId)
        .eq('topic_id', currentPrimary.topic_id)
        .eq('source', AI_PHYSICS_SOURCE)
        .select('topic_id')

      if (demoteError) throw new Error(demoteError.message ?? 'Не удалось сменить primary')
      ensureAffectedRowsCount((demotedRows ?? []).length)
    }

    if (existingTarget) {
      const { data: promotedRows, error: promoteError } = await db
        .from('catalog_task_topics')
        .update({ is_primary: true })
        .eq('task_id', taskId)
        .eq('topic_id', nextTopicId)
        .eq('source', AI_PHYSICS_SOURCE)
        .select('topic_id')

      if (promoteError) throw new Error(promoteError.message ?? 'Не удалось сменить primary')
      ensureAffectedRowsCount((promotedRows ?? []).length)
    } else {
      const { data: insertedRows, error: insertError } = await db
        .from('catalog_task_topics')
        .insert({ task_id: taskId, topic_id: nextTopicId, is_primary: true, source: AI_PHYSICS_SOURCE })
        .select('topic_id')

      if (insertError) throw new Error(insertError.message ?? 'Не удалось сменить primary')
      ensureAffectedRowsCount((insertedRows ?? []).length)
    }

    await invalidateCatalog()
  }, [invalidateCatalog, linksQuery.data, taskId])

  const removeTopic = useCallback(async (topicToRemoveId: string) => {
    if (!taskId) throw new Error('Задача не найдена')
    const links = linksQuery.data ?? []
    const target = links.find(link => link.topic_id === topicToRemoveId)
    if (!target) throw new Error('Связь уже удалена')

    const remaining = links
      .filter(link => link.topic_id !== topicToRemoveId)
      .sort((a, b) => {
        const aExternal = a.topic?.external_id ?? Number.MAX_SAFE_INTEGER
        const bExternal = b.topic?.external_id ?? Number.MAX_SAFE_INTEGER
        return aExternal - bExternal
      })

    const { data: deletedRows, error: deleteError } = await db
      .from('catalog_task_topics')
      .delete()
      .eq('task_id', taskId)
      .eq('topic_id', topicToRemoveId)
      .eq('source', AI_PHYSICS_SOURCE)
      .select('topic_id')

    if (deleteError) throw new Error(deleteError.message ?? 'Не удалось удалить тему')
    ensureAffectedRowsCount((deletedRows ?? []).length)

    if (target.is_primary && remaining.length > 0) {
      const nextPrimary = remaining[0]
      const { data: promotedRows, error: promoteError } = await db
        .from('catalog_task_topics')
        .update({ is_primary: true })
        .eq('task_id', taskId)
        .eq('topic_id', nextPrimary.topic_id)
        .eq('source', AI_PHYSICS_SOURCE)
        .select('topic_id')

      if (promoteError) throw new Error(promoteError.message ?? 'Не удалось назначить новую primary-тему')
      ensureAffectedRowsCount((promotedRows ?? []).length)
    }

    await invalidateCatalog()
  }, [invalidateCatalog, linksQuery.data, taskId])

  return {
    canEdit,
    topicOptions: editorTopics,
    links: linksQuery.data ?? [],
    loading: linksQuery.isLoading,
    error: linksQuery.error instanceof Error ? linksQuery.error.message : linksQuery.error ? 'Не удалось загрузить темы задачи' : null,
    refresh: linksQuery.refetch,
    addTopic,
    replacePrimary,
    removeTopic,
  }
}
