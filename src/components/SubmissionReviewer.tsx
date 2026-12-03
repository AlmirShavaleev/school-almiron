import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Loader2, Save, Trash2, ZoomIn, ZoomOut, FileText, MessageSquare, AlertCircle, Eraser, RotateCw } from 'lucide-react'
import * as pdfjs from 'pdfjs-dist'
import pdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { supabase } from '@/lib/supabase'
import { useAuthStore } from '@/store/authStore'
import { extractStoragePath, getSignedFileUrl, type PrivateBucket } from '@/lib/storage'
import { HANDLE_CURSOR, moveRect, rectsEqual, resizeRect, type ResizeHandle } from '@/lib/annotationGeometry'
import {
  nextQuarter, normalizeQuarter, rotateRatio, rotateRect, rotationDegrees, unrotateRect, type Quarter,
} from '@/lib/pageRotation'
import { cn } from '@/utils/cn'
import { toast } from '@/store/toastStore'
import {
  EMPTY_MARK_COUNTS, clearAttemptMarks, clearMarksPrompt, countAttemptMarks, hasAnyMarks, type MarkCounts,
} from '@/lib/attemptMarks'
import {
  countDuplicateFrames, replaceAiFrames, withoutDuplicateFrames, type FrameSource,
} from '@/lib/aiFrames'
import { HintNote } from '@/components/shared/HintNote'
import type { MutableRefObject, ReactNode } from 'react'
import type { AttemptExportSourceRef } from '@/lib/attemptPdfSource'
import type { ReviewTaskVerdict } from '@/lib/homeworkReviewTasks'
import { frameLookOf, type FrameLook } from '@/lib/reviewFrameLook'
import { noteTaskKey } from '@/lib/reviewNotes'

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker

/**
 * §209. Категорий стало восемь, но новых из них три: `error`, `inaccuracy`,
 * `good` — «Ошибка», «Неточность», «Хорошо». Остальные пять остались, чтобы
 * рамки, нарисованные до §209, и находки ИИ (у которых своя пятёрка категорий
 * в базе) продолжали рисоваться и называться как прежде. Выбрать старую
 * категорию для НОВОГО замечания нельзя — их нет в списке типов.
 */
type Category = 'error' | 'inaccuracy' | 'good' | 'comment' | 'calc' | 'logic' | 'format' | 'praise'
type Point = { x: number; y: number }
type Rect = { x: number; y: number; w: number; h: number }
/**
 * §207. `source` — откуда рамка. Ставится только при переносе находок ИИ и
 * только нами; у рамки, нарисованной руками, его нет и не появится. На этом
 * различии держится идемпотентность переноса: заменяем ровно свои.
 *
 * §209. `task` — номер задания, к которому привязано замечание. Место в jsonb
 * есть, миграции не нужно. Пусто — рамка без задания (все рамки до §209).
 */
type Region = {
  id: string
  type: 'region'
  rect: Rect
  category: Category
  text: string
  source?: FrameSource | null
  task?: string | null
}
type Draft = { filePath: string; page: number; globalPage: number; fileIndex: number; rect: Rect; category: Category; text: string; task?: string | null }
type LegacyMark =
  | { id: string; type: 'stroke'; points: Point[]; color: string; width: number }
  | { id: string; type: 'highlight'; points: Point[]; color: string; width: number }
  | { id: string; type: 'stamp'; value: '✓' | '✕'; x: number; y: number; color: string; size: number }
  | { id: string; type: 'text'; text: string; x: number; y: number; color: string; size: number }
type Mark = Region | LegacyMark
/**
 * §209. `dismissed` — id находок ИИ, по которым нажали «мимо». Лежит рядом с
 * объектами в том же jsonb (миграция не нужна): отказ обязан переживать
 * закрытие работы, иначе отклонённое предложение возвращается при каждом
 * открытии — ровно тот мусор, от которого просили избавиться.
 */
/**
 * §211. `rotation` — на сколько четвертей по часовой стрелке довёрнута
 * страница. Лежит в том же jsonb, что и пометки (миграция не нужна), и это
 * свойство СТРАНИЦЫ, а не смотрящего: выправили один раз — ровно у всех,
 * включая ученика. Сами рамки хранятся в координатах исходной страницы и
 * поворотом не переписываются (см. `lib/pageRotation`).
 */
type PageData = { version: 2; objects: Mark[]; dismissed?: string[]; rotation?: Quarter }
type Row = { page: number; file_path: string; data: unknown; status: 'draft' | 'published'; author_id?: string | null }
/**
 * §211. `displayRect` — рамка в координатах ПОВЁРНУТОЙ страницы, то есть та,
 * что видна на экране и уезжает в скачиваемый PDF. `rect` остаётся хранимым,
 * исходным: одно из двух всегда не то, что нужно, поэтому оба лежат рядом и
 * подписаны.
 */
type RegionItem = Region & { filePath: string; page: number; globalPage: number; fileIndex: number; fileLabel: string; surfaceKey: string; displayRect: Rect; quarter: Quarter }
/** §248. Куда докрутить работу: страница и рамка на ней в экранных долях. */
type ScrollTarget = { surfaceKey: string; displayRect: Rect }
type PageMetrics = { width: number; height: number; ratio: number }
type DragState = { surfaceKey: string; rect: Rect } | null
/** Правка существующей рамки: перенос целиком или растягивание за одну ручку. */
type RegionEdit = {
  id: string
  surfaceKey: string
  filePath: string
  page: number
  mode: 'move' | 'resize'
  handle: ResizeHandle | null
  startPoint: Point
  startRect: Rect
}
/** Что показываем поверх сохранённой рамки, пока её тянут (экранные доли). */
type EditPreview = { id: string; surfaceKey: string; rect: Rect } | null
type SourceFile = { filePath: string; url: string; ext: string; kind: 'pdf' | 'image' }
type DocumentSurface = {
  surfaceKey: string
  filePath: string
  fileIndex: number
  fileLabel: string
  kind: 'pdf' | 'image'
  page: number
  globalPage: number
  url: string
  metrics?: PageMetrics
}
type FooterRenderContext = {
  publishing: boolean
  published: boolean
  triggerPublish: (targetStatus?: 'checked' | 'revision') => void
}
type FooterContent = ReactNode | ((context: FooterRenderContext) => ReactNode)

/**
 * Цель аннотаций. Ровно одна из двух — тем же правилом, что CHECK
 * annotation_sets_one_target_chk в базе, только проверяется на этапе
 * компиляции (`?: never` не даст передать обе):
 *  - submissionId — старый контур (homework_submissions, бакет 'homeworks');
 *  - attemptId    — новый контур (topic_homework_attempts,
 *                   бакет 'topic-homework-attempts').
 */
type AnnotationTarget =
  | { submissionId: string; attemptId?: never }
  | { attemptId: string; submissionId?: never }

interface BaseProps {
  /** Бакет, в котором лежат файлы работы. По умолчанию — старый контур. */
  bucket?: PrivateBucket
  filePath: string
  filePaths?: string[]
  readOnly?: boolean
  annotationVisibility?: 'all' | 'published'
  className?: string
  fitWidth?: boolean
  footer?: FooterContent
  footerPublishLabel?: string
  /**
   * Подпись кнопки публикации в тулбаре. По умолчанию «Опубликовать проверку»
   * (старый контур, где публикация рамок и есть публикация проверки). Там, где
   * вердикт ставится отдельной формой, подпись должна честно говорить, что
   * кнопка публикует только пометки.
   */
  publishButtonLabel?: string
  /**
   * Спрятать кнопку публикации в тулбаре. Нужно там, где решение принимается
   * внешней формой вердикта: две зелёные кнопки рядом («Опубликовать» в тулбаре
   * и «Принять/Вернуть» в футере) читались как одно и то же действие —
   * владелец решил, что публикация сама отправила работу на доработку.
   * Пометки в этом режиме публикуются вместе с вердиктом, через publishRef.
   */
  hideToolbarPublish?: boolean
  header?: ReactNode
  onPublish?: (targetStatus?: 'checked' | 'revision') => Promise<boolean | void>
  onPublishComplete?: (success: boolean) => void
  /**
   * Императивный доступ к публикации рамок (draft → published).
   * Нужен там, где кнопку рисует не футер аннотатора, а внешняя форма
   * вердикта: она сначала публикует пометки, потом ставит оценку — чтобы
   * ученик не получил вердикт без пометок, на которые тот ссылается.
   */
  publishRef?: MutableRefObject<((targetStatus?: 'checked' | 'revision', options?: PublishOptions) => Promise<boolean>) | null>
  onPublishReadyChange?: (ready: boolean) => void
  /**
   * Императивный перенос готовых рамок в разбор — им пользуется панель
   * черновика ИИ. Возвращает, сколько рамок реально легло на страницы.
   */
  importRegionsRef?: MutableRefObject<((regions: ImportedRegion[]) => Promise<number>) | null>
  /**
   * §207. Императивная уборка точных повторов рамок. Отдельно от переноса
   * потому, что это НЕ автоматическое действие: у старых дублей нет пометки
   * источника, и молча трогать пометки, которые могли быть нарисованы руками,
   * нельзя. Возвращает, сколько рамок убрано.
   */
  dedupeFramesRef?: MutableRefObject<(() => Promise<number>) | null>
  /** §207. Сколько сейчас точных повторов — для видимой кнопки снаружи. */
  onDuplicateFramesChange?: (count: number) => void
  /**
   * §156. Вызывается после «Очистить пометки»: находки ИИ по попытке удалены
   * в базе, и панель черновика ИИ снаружи обязана перечитать их — иначе она
   * покажет старое число. Только для нового контура (attemptId).
   */
  onMarksCleared?: () => void
  /**
   * §206. Слепок того, что сейчас на экране, для кнопки «Скачать PDF».
   * Аннотатор про экспорт больше ничего не знает: он только кладёт сюда
   * функцию, отдающую страницы и рамки, — собирает файл отдельный модуль.
   */
  exportSourceRef?: AttemptExportSourceRef
  /**
   * §209. Замечания показывает таблица заданий снаружи, а не колонка
   * «Комментарии» внутри. Тогда правая колонка не рисуется вовсе: она была
   * второй жизнью тех же данных, и из-за неё экран читался как два документа.
   *
   * Проп, а не безусловное поведение: ту же колонку показывают ученику в
   * «Пометках учителя» и преподавателю в модалке «Указать ошибки рамками» —
   * там таблицы заданий рядом нет, и без списка замечания стали бы невидимы.
   */
  notesInTaskList?: boolean
  /** §209. Свежий список замечаний и отказов — для таблицы заданий. */
  onNotesChange?: (snapshot: AttemptNotesSnapshot) => void
  /** §209. Клик по рамке на работе — подсветить строку задания. */
  onSelectedNoteChange?: (id: string | null) => void
  /** §209. Ручки управления замечаниями для таблицы заданий. */
  notesApiRef?: MutableRefObject<AttemptNotesApi | null>
  /**
   * §226. Экран проверки v2: вместо счётчика «1 / 2» в тулбаре — вкладки
   * «Фото 1 · Фото 2» (переход к странице, листать по-прежнему можно и
   * прокруткой) и «Повернуть» для текущей страницы. Кнопка поворота у каждой
   * страницы остаётся. Ученику и прочим экранам тулбар прежний.
   */
  pageTabs?: boolean
  /**
   * §226. Вердикты заданий по номеру (`verdictsByTask`). Есть — рамка с
   * номером задания красится вердиктом и подписывается «3 · текст»; «не
   * сверено» — пунктиром. Нет — рамки как раньше, цветом типа замечания.
   */
  taskVerdicts?: Readonly<Record<string, ReviewTaskVerdict>> | null
  /**
   * §239. С какой страницы (сквозной номер) открыть работу. Ученик приходит
   * из разбора с вырезки под заданием или с миниатюры — листать до нужной
   * страницы самому незачем.
   */
  initialPage?: number | null
  /** §239. Рамка, к которой докрутить и которую подсветить при открытии. */
  initialRegionId?: string | null
  /**
   * §239. Номера заданий таблицы проверки — выбор «к заданию №» в окне новой
   * рамки. Пусто или null — таблицы нет, и выбора нет.
   */
  taskNumbers?: readonly string[] | null
  /**
   * §248. Спокойный экран проверки. Вместо тулбара — номера страниц «1 2 3»
   * и подсказка «рамку рисуйте прямо на фото», масштаб и поворот — плавающими
   * кнопками в углу, «Очистить пометки» уезжает в меню «…» экрана
   * (`clearMarksRef`). Рисование, правка и перенос рамок — прежние.
   */
  calm?: boolean
  /**
   * §248. Текущее задание экрана проверки. Его рамки выделены (остальные
   * приглушены), работа докручивается к первой из них — или к месту находки
   * ИИ (`ghostRegions`), если своей рамки нет. Новая рамка по умолчанию
   * привязывается к нему. Только вместе с `calm`.
   */
  focusTaskNo?: string | null
  /**
   * §248. Где ИИ нашла что-то по заданию — пунктир поверх фото, не пометка:
   * в `annotation_sets` он не пишется и ученику не уходит (граница §209 —
   * рамка ИИ становится пометкой только по «взять»). Рисуется только у
   * текущего задания.
   */
  ghostRegions?: readonly GhostRegion[] | null
  /**
   * §252. «Посмотреть на фото» у строки «Показать ученику N пометок ИИ»: эти
   * места находок рисуются пунктиром на своих страницах независимо от текущего
   * задания, ярче обычного, и работа докручивается к первому. Как и
   * `ghostRegions`, в `annotation_sets` это не пишется. null/пусто — подсветки нет.
   */
  highlightGhostIds?: readonly string[] | null
  /** §248. «Очистить пометки» из меню экрана: открыть то же подтверждение. */
  clearMarksRef?: MutableRefObject<(() => void) | null>
  /** §248. Есть ли что очищать — пункт меню выключен, когда нечего. */
  onClearMarksAvailableChange?: (available: boolean) => void
}

/** §248. Место находки ИИ на странице — доли исходной страницы, как у рамок. */
export interface GhostRegion {
  id: string
  filePath: string
  page: number
  rect: { x: number; y: number; w: number; h: number }
  task: string | null
}

/** §252. Место находки на странице, как его рисуют: подсвеченное «посмотреть на фото» — ярче. */
type ShownGhost = GhostRegion & { highlight?: boolean }

/**
 * §209. Замечание глазами того, кто рисует таблицу заданий: рамка на работе
 * плюс номер задания. Отдельный тип, а не `RegionItem`, потому что наружу
 * незачем отдавать ни геометрию, ни ключи страниц — таблице нужны текст,
 * место и привязка.
 */
export interface AttemptNoteRegion {
  id: string
  /** Номер задания; null — рамка без задания (все рамки до §209). */
  taskNo: string | null
  text: string
  /** Сквозная страница работы — то же число, что в «стр. N». */
  page: number
  category: string
  categoryLabel: string
  color: string
  /** id находки ИИ, из которой рамка сделана (§207); null — ручная. */
  findingId: string | null
}

/** Что таблица заданий знает о пометках работы прямо сейчас. */
export interface AttemptNotesSnapshot {
  notes: AttemptNoteRegion[]
  /** id находок ИИ, по которым нажали «мимо». */
  dismissedFindings: string[]
}

/**
 * Ручки, которыми таблица заданий управляет пометками.
 *
 * Ref, а не пропсы вниз, по той же причине, что у переноса рамок (§207):
 * страницами владеет аннотатор, он один умеет их сохранять, и дублировать
 * это знание в очереди проверок значило бы завести вторую правду о том, что
 * лежит в `annotation_sets`.
 */
export interface AttemptNotesApi {
  /** Включить рисование рамки под замечание к заданию. */
  startNote: (taskNo: string) => void
  /** Убрать замечание (рамку), не трогая задание. */
  deleteNote: (id: string) => Promise<boolean>
  /** Переписать текст замечания — единственное, что в строке вообще правится. */
  updateNote: (id: string, text: string) => Promise<boolean>
  /** Прокрутить работу к рамке и выделить её. */
  focusNote: (id: string) => void
  /** «Взять» находку ИИ: её рамка становится замечанием преподавателя. */
  takeFinding: (region: ImportedRegion) => Promise<boolean>
  /** «Мимо»: отказ запоминается и предложение больше не возвращается. */
  dismissFinding: (input: { findingId: string; filePath: string; page: number }) => Promise<boolean>
}

/** Рамка, приходящая извне (черновик ИИ), до превращения в обычную пометку. */
export interface ImportedRegion {
  filePath: string
  page: number
  rect: { x: number; y: number; w: number; h: number }
  category: Category
  text: string
  /**
   * §207. id находки, из которой рамка сделана. По нему перенос помечает свои
   * рамки и при повторном нажатии заменяет ИХ, а не добавляет новый слой.
   */
  sourceId: string
  /** id прогона ИИ — видно, из какой проверки рамка. */
  jobId?: string | null
  /** §209. Номер задания, если находка его назвала (`findings.task`). */
  task?: string | null
}

/**
 * §252. Что ещё сделать в той же публикации. `takeFindings` — находки ИИ,
 * которые вердикт с галочкой «Показать ученику» переносит в пометки учителя:
 * тем же путём, что «взять» (`addFindingRegions`), до публикации и до
 * вердикта. Перенос не удался — публикации нет, и вызывающий не ставит вердикт.
 */
export interface PublishOptions {
  takeFindings?: readonly ImportedRegion[]
}

type Props = BaseProps & AnnotationTarget

const MIN_REGION_SIZE = 0.015
/**
 * §211. Масштаб «по ширине». Коробка страницы на экране — это ширина колонки,
 * умноженная на масштаб (см. `PdfPageSurface`/`ImagePageSurface`), поэтому
 * вписанная в колонку страница и есть единица. Число вынесено, чтобы кнопка
 * «По ширине», начальное значение и проверка «мы сейчас по ширине» говорили
 * об одном и том же.
 */
const FIT_WIDTH_ZOOM = 1
const MIN_ZOOM = 0.6
const MAX_ZOOM = 3
const ZOOM_STEP = 0.2
/**
 * Размер ручки — доля ШИРИНЫ страницы. По высоте домножаем на соотношение
 * сторон: viewBox 0 0 1 1 с preserveAspectRatio="none" растягивает оси
 * по-разному, и одинаковые числа дали бы вытянутые прямоугольники вместо
 * квадратиков.
 */
const HANDLE_UNIT = 0.013
/** Шаг стрелок на клавиатуре — «чуть-чуть», примерно 2-3 пикселя на листе A4. */
const NUDGE_STEP = 0.003
/**
 * §184. Запас над рамкой при переходе к замечанию — доля высоты видимой
 * области. Рамка, прижатая к верхнему краю, читается как «страница просто
 * доскроллилась»: нужно видеть строку-две над ошибкой, иначе непонятно, к чему
 * замечание. Для рамки, которая не влезает целиком, запас падает до минимума —
 * важнее показать её начало.
 */
const REGION_TOP_GAP = 0.15
const REGION_MIN_GAP = 16
const EMPTY: PageData = { version: 2, objects: [] }
const CATEGORIES: Record<Category, { label: string; short: string; color: string; bg: string; ring: string; phrases: string[] }> = {
  // §209. Три типа замечания — то, из чего выбирают, рисуя новую рамку.
  error: { label: 'Ошибка', short: '!', color: '#dc2626', bg: 'bg-red-50', ring: 'ring-red-500/35', phrases: [] },
  inaccuracy: { label: 'Неточность', short: '~', color: '#d97706', bg: 'bg-amber-50', ring: 'ring-amber-500/35', phrases: [] },
  good: { label: 'Хорошо', short: '✓', color: '#16a34a', bg: 'bg-emerald-50', ring: 'ring-emerald-500/35', phrases: [] },
  // Ниже — категории до §209: их ставили руками и их же присылает ИИ. Новыми
  // рамками не заполняются, но нарисоваться и назваться должны.
  comment: { label: 'Комментарий', short: 'K', color: '#2563eb', bg: 'bg-blue-50', ring: 'ring-blue-500/35', phrases: [] },
  calc: { label: 'Вычислительная ошибка', short: 'В', color: '#dc2626', bg: 'bg-red-50', ring: 'ring-red-500/35', phrases: ['Ошибка в вычислениях', 'Проверь знаки', 'Арифметическая ошибка'] },
  logic: { label: 'Логическая ошибка', short: 'Л', color: '#7c3aed', bg: 'bg-violet-50', ring: 'ring-violet-500/35', phrases: ['Неверный ход решения', 'Пропущен шаг', 'Не следует из предыдущего'] },
  format: { label: 'Оформление', short: 'О', color: '#ea580c', bg: 'bg-orange-50', ring: 'ring-orange-500/35', phrases: ['Запиши полное решение', 'Нет единиц измерения', 'Неаккуратно'] },
  praise: { label: 'Отлично', short: '✓', color: '#16a34a', bg: 'bg-emerald-50', ring: 'ring-emerald-500/35', phrases: ['Отлично!', 'Верное решение', 'Молодец'] },
}

const id = () => crypto.randomUUID()
const isRegion = (mark: Mark): mark is Region => mark.type === 'region'
const inflightPageSaves = new Map<string, Promise<boolean>>()
const pageKey = (filePath: string, page: number) => `${filePath}::${page}`
const parsePageKey = (key: string) => {
  const [filePath, page] = key.split('::')
  return { filePath, page: Number(page) }
}
const cleanData = (data: unknown): PageData => {
  const value = data as { objects?: unknown[]; dismissed?: unknown[]; rotation?: unknown } | null
  const dismissed = Array.isArray(value?.dismissed)
    ? value.dismissed.filter((id): id is string => typeof id === 'string')
    : []
  // §211. Угол пишем в запись только когда он есть: у подавляющего
  // большинства страниц его нет, и лишнее поле в каждом jsonb ни к чему.
  const rotation = normalizeQuarter(value?.rotation)
  return {
    version: 2,
    objects: Array.isArray(value?.objects) ? value.objects as Mark[] : [],
    ...(dismissed.length > 0 ? { dismissed } : {}),
    ...(rotation !== 0 ? { rotation } : {}),
  }
}
/** Категория рамки; неизвестная (чужая или будущая) не должна ронять экран. */
const categoryOf = (category: Category) => CATEGORIES[category] ?? CATEGORIES.comment
/**
 * §209. Из чего выбирают, заводя замечание на экране проверки: три типа, не
 * пять. «Больше градаций — больше думать на каждом клике», а разница между
 * «вычислительной» и «логической» ошибкой на скорость проверки не влияет.
 */
const NOTE_CATEGORIES: Category[] = ['error', 'inaccuracy', 'good']
/** Прежние пять — там, где §209 не действует: ученические пометки, легаси-контур. */
const LEGACY_CATEGORIES: Category[] = ['comment', 'calc', 'logic', 'format', 'praise']
const normalizeRect = (start: Point, end: Point): Rect => ({
  x: Math.min(start.x, end.x),
  y: Math.min(start.y, end.y),
  w: Math.abs(end.x - start.x),
  h: Math.abs(end.y - start.y),
})
/**
 * Страница с новым набором пометок. `base` нужен ради одного поля: отказы от
 * находок ИИ (§209) лежат в той же записи, и правка рамок не должна их
 * обнулять — иначе «мимо» возвращалось бы после первого же нажатия рядом.
 */
const pageWithVersion = (objects: Mark[], base?: PageData): PageData => ({
  version: 2,
  objects,
  ...(base?.dismissed?.length ? { dismissed: base.dismissed } : {}),
  // §211. Угол страницы переживает любую правку рамок: страница пишется
  // целиком, и забыть его здесь значит развернуть работу обратно боком при
  // первом же сохранённом замечании.
  ...(base?.rotation ? { rotation: base.rotation } : {}),
})
/**
 * Тот же ли набор пометок. Сравнение по id и порядку: перенос и уборка
 * повторов только добавляют и убирают объекты, не правя их внутри, — а полное
 * сравнение содержимого здесь означало бы обход прямоугольников на каждой
 * странице ради ответа «ничего не поменялось».
 */
const sameMarks = (a: readonly Mark[], b: readonly Mark[]) =>
  a.length === b.length && a.every((mark, index) => mark.id === b[index].id)
const isPermissionError = (error: unknown) => {
  const candidate = error as { code?: string; status?: number; message?: string; details?: string; hint?: string } | null
  const text = `${candidate?.message || ''} ${candidate?.details || ''} ${candidate?.hint || ''}`.toLowerCase()
  return candidate?.status === 403
    || candidate?.code === '42501'
    || text.includes('row-level security')
    || text.includes('permission denied')
    || text.includes('insufficient_privilege')
}
const getSaveErrorMessage = (error: unknown) => (
  isPermissionError(error)
    ? 'Нет прав на сохранение проверки'
    : 'Не удалось сохранить проверку. Проверьте соединение и попробуйте ещё раз'
)

function SaveStatePill({ saving, saveState }: { saving: boolean; saveState: 'idle' | 'saved' | 'error' }) {
  if (saving) return (
    <div data-testid="review-save-state" className="flex items-center gap-1.5 rounded-full border border-sky-200 bg-sky-50 px-2.5 py-1 text-xs font-medium text-sky-700">
      <Loader2 size={12} className="animate-spin" />
      <span>Сохраняю</span>
    </div>
  )
  if (saveState === 'saved') return (
    <div data-testid="review-save-state" className="flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700">
      <Save size={12} />
      <span>Сохранено</span>
    </div>
  )
  if (saveState === 'error') return (
    <div data-testid="review-save-state" className="flex items-center gap-1.5 rounded-full border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-medium text-rose-700">
      <AlertCircle size={12} />
      <span>Ошибка сохранения</span>
    </div>
  )
  return null
}

export function SubmissionReviewer({
  submissionId,
  attemptId,
  bucket = 'homeworks',
  filePath,
  filePaths,
  readOnly = false,
  annotationVisibility,
  className,
  fitWidth = true,
  footer,
  footerPublishLabel,
  publishButtonLabel = 'Опубликовать проверку',
  hideToolbarPublish = false,
  header,
  onPublish,
  onPublishComplete,
  publishRef,
  onPublishReadyChange,
  importRegionsRef,
  dedupeFramesRef,
  onDuplicateFramesChange,
  onMarksCleared,
  exportSourceRef,
  notesInTaskList = false,
  onNotesChange,
  onSelectedNoteChange,
  notesApiRef,
  pageTabs = false,
  taskVerdicts = null,
  initialPage = null,
  initialRegionId = null,
  taskNumbers = null,
  calm = false,
  focusTaskNo = null,
  ghostRegions = null,
  highlightGhostIds = null,
  clearMarksRef,
  onClearMarksAvailableChange,
}: Props) {
  // Одна цель на весь компонент: колонка + значение. attemptId приоритетнее —
  // если по недосмотру передали оба, пишем в новый контур, а не молча в старый
  // (CHECK в базе всё равно не даст записать сразу оба).
  const myProfileId = useAuthStore(s => s.profile?.id)
  const targetColumn = attemptId ? 'attempt_id' : 'submission_id'
  const targetId = attemptId ?? submissionId
  const normalizedPaths = useMemo(() => {
    const raw = filePaths?.length ? filePaths : [filePath]
    return raw.map(path => extractStoragePath(path, bucket) ?? path)
  }, [bucket, filePath, filePaths])
  const effectiveAnnotationVisibility = annotationVisibility ?? (readOnly ? 'published' : 'all')
  const persistenceKey = useMemo(
    () => `${targetColumn}:${targetId}:${normalizedPaths.join('|')}`,
    [normalizedPaths, targetColumn, targetId],
  )
  const frameRef = useRef<HTMLDivElement>(null)
  const pageRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const dragStartRef = useRef<{ surfaceKey: string; filePath: string; fileIndex: number; page: number; globalPage: number; point: Point } | null>(null)
  const editRef = useRef<RegionEdit | null>(null)
  /**
   * Правка стрелками применяется к состоянию сразу, а в базу уходит на отпускании
   * клавиши: автоповтор даёт до полусотни нажатий, и писать страницу целиком на
   * каждое — лишний трафик. Ждём не таймер, а конец жеста, поэтому «нажал и ушёл»
   * ничего не теряет: флаш стоит и на смене выделения, и на размонтировании, а
   * публикация всё равно пересохраняет страницы из состояния.
   */
  const pendingNudgeRef = useRef<{ filePath: string; page: number; data: PageData } | null>(null)

  const [sourceFiles, setSourceFiles] = useState<SourceFile[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [pageCount, setPageCount] = useState(1)
  const [currentPage, setCurrentPage] = useState(1)
  const [zoom, setZoom] = useState(FIT_WIDTH_ZOOM)
  /**
   * §211. «По ширине» — режим, а не разовое нажатие. Страница рисуется
   * шириной колонки, умноженной на масштаб, поэтому «вписана в ширину» — это
   * ровно `FIT_WIDTH_ZOOM`; но держать режим всё равно нужно, потому что
   * колонку тянут границей, а страницу поворачивают, и после каждого такого
   * движения подгонку надо применить заново — к НОВОМУ отношению сторон.
   * Плюс и минус из режима выходят: дальше масштаб выбирает человек.
   */
  const [fitToWidth, setFitToWidth] = useState(true)
  const setManualZoom = useCallback((next: (value: number) => number) => {
    setFitToWidth(false)
    setZoom(value => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(next(value).toFixed(2)))))
  }, [])
  const applyFitToWidth = useCallback(() => {
    setFitToWidth(true)
    setZoom(FIT_WIDTH_ZOOM)
  }, [])
  const [frameWidth, setFrameWidth] = useState(0)
  const [imageRatios, setImageRatios] = useState<Record<string, number>>({})
  const [pageMetrics, setPageMetrics] = useState<Record<string, PageMetrics>>({})
  const [pages, setPages] = useState<Record<string, PageData>>({})
  /**
   * §207. Прочитаны ли уже страницы из базы.
   *
   * До этого момента `pages` пуст — и пуст не потому, что пометок нет, а
   * потому, что их ещё не привезли. Любая запись в этот момент сохраняет
   * страницу ЦЕЛИКОМ из пустого состояния, то есть стирает рамки
   * преподавателя. Перенос находок ИИ запускается сам при открытии работы,
   * гонка тут не теоретическая. Поэтому императивные ручки (перенос и уборка
   * повторов) до загрузки просто не выставлены: снаружи это уже умеют ждать.
   */
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  /**
   * Ключ, а не флаг: при смене работы флаг пришлось бы сбрасывать
   * присваиванием прямо в теле эффекта, а сравнение с текущей целью
   * обнуляется само.
   */
  const pagesLoaded = loadedKey === persistenceKey
  const [saving, setSaving] = useState(false)
  const [saveState, setSaveState] = useState<'idle' | 'saved' | 'error'>('idle')
  const [publishing, setPublishing] = useState(false)
  const [published, setPublished] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  // Подсветка (activeId) живёт на наведении, выделение (selectedId) — на клике.
  // Разные вещи: ручки правки не должны появляться под курсором сами собой, а
  // стрелки на клавиатуре обязаны двигать ровно ту рамку, которую выбрали.
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [dragState, setDragState] = useState<DragState>(null)
  const [editPreview, setEditPreview] = useState<EditPreview>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [visiblePages, setVisiblePages] = useState<Set<string>>(new Set())
  /**
   * §209. Задание, под замечание к которому сейчас ждут рамку. Нажали
   * «+ Заметка» — включилось рисование; обвели место — открылся выбор типа и
   * текст. Отдельное состояние, а не флаг «рисуем»: номер задания надо
   * донести до сохранённой рамки, и потерять его по дороге нельзя.
   */
  const [noteTarget, setNoteTarget] = useState<string | null>(null)
  /** §248. Текущее задание спокойного экрана — к нему по умолчанию новая рамка. */
  const calmTask = calm && focusTaskNo?.trim() ? focusTaskNo.trim() : null
  /** §248. Ключ текущего задания в том виде, в каком его сравнивают рамки. */
  const focusKey = calm ? noteTaskKey(focusTaskNo) : ''
  /** §252. Находки, подсвеченные «посмотреть на фото». */
  const highlightSet = useMemo(() => new Set(highlightGhostIds ?? []), [highlightGhostIds])

  // §156. «Очистить пометки». Числа для кнопки и подтверждения считает база
  // (dry run той же RPC): находки ИИ лежат по всем задачам попытки, а рамки
  // могут быть чужими — локальное состояние знает не всё. Пересчитываем при
  // открытии работы и перед показом подтверждения, чтобы число было свежим.
  const [markCounts, setMarkCounts] = useState<MarkCounts>(EMPTY_MARK_COUNTS)
  const [clearDialog, setClearDialog] = useState(false)
  const [clearing, setClearing] = useState(false)
  const canClearMarks = Boolean(attemptId) && !readOnly
  const refreshMarkCounts = useCallback(async () => {
    if (!attemptId) return EMPTY_MARK_COUNTS
    try {
      const counts = await countAttemptMarks(attemptId)
      setMarkCounts(counts)
      return counts
    } catch {
      setMarkCounts(EMPTY_MARK_COUNTS)
      return EMPTY_MARK_COUNTS
    }
  }, [attemptId])
  useEffect(() => { if (canClearMarks) void refreshMarkCounts() }, [canClearMarks, refreshMarkCounts])
  const [hasOtherAuthor, setHasOtherAuthor] = useState(false)

  const pdfRefs = useRef<Record<string, pdfjs.PDFDocumentProxy | null>>({})
  const visibilityRef = useRef<Record<string, number>>({})

  const surfaces = useMemo(() => {
    let globalPage = 1
    return sourceFiles.flatMap((source, fileIndex) => {
      if (source.kind === 'image') {
        const surfaceKey = `${fileIndex + 1}:1`
        const surface: DocumentSurface = {
          surfaceKey,
          filePath: source.filePath,
          fileIndex,
          fileLabel: `файл ${fileIndex + 1}`,
          kind: 'image',
          page: 1,
          globalPage,
          url: source.url,
          metrics: pageMetrics[pageKey(source.filePath, 1)],
        }
        globalPage += 1
        return [surface]
      }

      const doc = pdfRefs.current[source.filePath]
      const docPages = doc?.numPages ?? 0
      return Array.from({ length: docPages }, (_value, index) => {
        const page = index + 1
        const surfaceKey = `${fileIndex + 1}:${page}`
        const surface: DocumentSurface = {
          surfaceKey,
          filePath: source.filePath,
          fileIndex,
          fileLabel: `файл ${fileIndex + 1}`,
          kind: 'pdf',
          page,
          globalPage,
          url: source.url,
          metrics: pageMetrics[pageKey(source.filePath, page)],
        }
        globalPage += 1
        return surface
      })
    })
  }, [pageMetrics, sourceFiles])

  const surfaceByKey = useMemo(() => Object.fromEntries(surfaces.map(surface => [surface.surfaceKey, surface])), [surfaces])

  /**
   * §211. Угол страницы живёт в `pages`, а не в `surfaces`, и это не лень.
   * `surfaces` пересобираются от списка файлов, и на них висит эффект,
   * сбрасывающий прокрутку на первую страницу; добавь туда зависимость от
   * пометок — и каждое сохранённое замечание отматывало бы работу в начало.
   */
  const quarterOf = useCallback(
    (filePath: string, page: number) => normalizeQuarter(pages[pageKey(filePath, page)]?.rotation),
    [pages],
  )

  const regions = useMemo(() => surfaces
    .flatMap(surface => {
      const pageData = pages[pageKey(surface.filePath, surface.page)] ?? EMPTY
      const quarter = normalizeQuarter(pageData.rotation)
      return pageData.objects
        .filter(isRegion)
        .map(region => ({
          ...region,
          filePath: surface.filePath,
          page: surface.page,
          globalPage: surface.globalPage,
          fileIndex: surface.fileIndex,
          fileLabel: surface.fileLabel,
          surfaceKey: surface.surfaceKey,
          quarter,
          displayRect: rotateRect(region.rect, quarter),
        }))
    })
    .sort((a, b) => a.globalPage - b.globalPage), [pages, surfaces])

  /**
   * §206. Слепок для «Скачать PDF». Номера рамок берутся из ЭТОГО порядка —
   * того же, в котором идёт список комментариев, — поэтому цифра в кружке на
   * странице и номер пункта в разборе в конце файла всегда совпадают.
   */
  useEffect(() => {
    if (!exportSourceRef) return
    exportSourceRef.current = () => ({
      surfaces: surfaces.map(surface => {
        // §211. Страницу выправили на экране — файл обязан уехать таким же.
        // Иначе преподаватель поправил у себя, ученику ушло боком, и узнает
        // об этом только тот, кто откроет файл.
        const quarter = quarterOf(surface.filePath, surface.page)
        return {
          globalPage: surface.globalPage,
          kind: surface.kind,
          url: surface.url,
          page: surface.page,
          ratio: rotateRatio(surface.metrics?.ratio ?? 1 / 1.414, quarter),
          quarter,
          pdf: surface.kind === 'pdf' ? pdfRefs.current[surface.filePath] ?? null : null,
        }
      }),
      regions: regions.map((region, index) => ({
        number: index + 1,
        globalPage: region.globalPage,
        // Доли ПОВЁРНУТОЙ страницы: лист в файле повёрнут, рамка обязана
        // лечь на то же место, что на экране.
        rect: region.displayRect,
        categoryLabel: categoryOf(region.category).label,
        color: categoryOf(region.category).color,
        text: region.text,
        // §209. Номер задания едет в экспорт вместе с рамкой: последняя
        // страница PDF обязана показывать те же замечания под теми же
        // заданиями, что экран, иначе файл молча беднее того, что видели.
        taskNo: region.task ?? null,
      })),
      // §209.1. Пока файлы читаются, `surfaces` содержит только фотографии:
      // страницы PDF появляются позже. Слепок в этот момент выглядит целым,
      // хотя половины работы в нём нет, — поэтому готовность едет наружу
      // отдельным признаком, а не угадывается по длине списка.
      ready: !loading && surfaces.length > 0,
    })
    return () => { exportSourceRef.current = null }
  }, [exportSourceRef, loading, quarterOf, regions, surfaces])

  /**
   * §209. Замечания и отказы наружу — в таблицу заданий.
   *
   * Слепок считается из тех же `pages`, из которых рисуются рамки: одна
   * правда о том, что на работе. Отказы собираются по всем страницам разом —
   * находка живёт на своей, а вопрос «показывать ли предложение» общий.
   */
  const notesSnapshot = useMemo<AttemptNotesSnapshot>(() => ({
    notes: regions.map(region => ({
      id: region.id,
      taskNo: region.task ?? null,
      text: region.text,
      page: region.globalPage,
      category: region.category,
      categoryLabel: categoryOf(region.category).label,
      color: categoryOf(region.category).color,
      findingId: region.source?.kind === 'ai' ? region.source.finding : null,
    })),
    dismissedFindings: Array.from(
      new Set(Object.values(pages).flatMap(page => page.dismissed ?? [])),
    ),
  }), [pages, regions])

  /**
   * Наружу уходит только ИЗМЕНЕНИЕ, а не каждый пересчёт.
   *
   * Иначе получается кольцо: снаружи от слепка меняется состояние экрана,
   * экран перерисовывается, вниз приходит новый массив файлов (он собирается
   * фильтром на каждом рендере), от него пересобирается `normalizedPaths`,
   * эффект чтения страниц срабатывает заново и кладёт в `pages` новый объект
   * с тем же содержимым — и слепок «меняется» опять. На харнессе это давало
   * «Maximum update depth exceeded». Сравниваем по содержимому: список
   * замечаний — десятки строк, дешевле любой другой развязки.
   */
  const notesDigest = useMemo(() => JSON.stringify(notesSnapshot), [notesSnapshot])
  const notesDigestRef = useRef<string | null>(null)
  useEffect(() => {
    if (notesDigestRef.current === notesDigest) return
    notesDigestRef.current = notesDigest
    onNotesChange?.(notesSnapshot)
  }, [notesDigest, notesSnapshot, onNotesChange])
  useEffect(() => { onSelectedNoteChange?.(selectedId) }, [onSelectedNoteChange, selectedId])

  /**
   * §239. Страница, на которой работу открыли по просьбе снаружи. Держим её,
   * чтобы пересборка `surfaces` (догрузились размеры фото) не отматывала
   * номер текущей страницы обратно на первую.
   */
  const openedAtPageRef = useRef<number | null>(null)
  useEffect(() => {
    if (!surfaces.length) return
    setPageCount(surfaces.length)
    setVisiblePages(new Set(surfaces.slice(0, 2).map(surface => surface.surfaceKey)))
    setCurrentPage(openedAtPageRef.current ?? 1)
  }, [surfaces])

  const getUrls = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const next = await Promise.all(normalizedPaths.map(async path => {
        const url = await getSignedFileUrl(bucket, path)
        if (!url) throw new Error('Файл не найден')
        const ext = path.split('?')[0].split('.').pop()?.toLowerCase() || ''
        if (ext === 'pdf') return { filePath: path, url, ext, kind: 'pdf' as const }
        // webp/heic ученик тоже может прислать (в инпуте accept="image/*"),
        // браузер их рисует — значит рамки по ним ставить можно.
        if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'heic', 'heif', 'avif'].includes(ext)) {
          return { filePath: path, url, ext, kind: 'image' as const }
        }
        throw new Error('Предпросмотр доступен только для PDF и картинок.')
      }))
      setSourceFiles(next)
    } catch (e: any) {
      setError(e?.message ?? 'Не удалось открыть файл')
      setLoading(false)
    }
  }, [bucket, normalizedPaths])

  useEffect(() => { void getUrls() }, [getUrls])

  useEffect(() => {
    let active = true
    ;(async () => {
      const pending = inflightPageSaves.get(persistenceKey)
      if (pending) {
        try {
          await pending
        } catch {
          // savePage already reports persistence failures
        }
      }
      if (!active) return

      const query = (supabase as any).from('annotation_sets').select('page,data,status,file_path,author_id')
        .eq(targetColumn, targetId)
      if (normalizedPaths.length === 1) query.eq('file_path', normalizedPaths[0])
      else query.in('file_path', normalizedPaths)
      if (effectiveAnnotationVisibility === 'published') query.eq('status', 'published')
      const { data } = await query as { data: Row[] | null }
      if (!active) return
      const next: Record<string, PageData> = {}
      for (const row of data ?? []) next[pageKey(row.file_path || normalizedPaths[0], row.page)] = cleanData(row.data)
      setPages(next)
      setLoadedKey(persistenceKey)
      setPublished((data ?? []).some(row => row.status === 'published'))
      // Работу мог уже смотреть другой сотрудник курса: очередь у персонала
      // общая, и никакого «занято» в ней нет. Отмечаем это явно — иначе второй
      // проверяющий не поймёт, чьи рамки видит, и рискует переписать чужую
      // работу своим сохранением (страница пишется целиком).
      setHasOtherAuthor(
        (data ?? []).some(row => row.author_id && row.author_id !== myProfileId),
      )
    })()
    return () => { active = false }
  }, [effectiveAnnotationVisibility, myProfileId, normalizedPaths, persistenceKey, targetColumn, targetId])

  useEffect(() => {
    if (!sourceFiles.length) return
    let active = true
    const tasks = sourceFiles
      .filter(source => source.kind === 'pdf')
      .map(source => ({ source, task: pdfjs.getDocument({ url: source.url }) }))

    Promise.all(tasks.map(async ({ source, task }) => {
      const doc = await task.promise
      pdfRefs.current[source.filePath] = doc
      const metricsEntries = await Promise.all(
        Array.from({ length: doc.numPages }, async (_value, index) => {
          const pageNumber = index + 1
          const pdfPage = await doc.getPage(pageNumber)
          const viewport = pdfPage.getViewport({ scale: 1 })
          return [pageKey(source.filePath, pageNumber), { width: viewport.width, height: viewport.height, ratio: viewport.width / viewport.height }] as const
        }),
      )
      return { filePath: source.filePath, doc, metricsEntries }
    })).then(results => {
      if (!active) return
      const nextMetrics: Record<string, PageMetrics> = {}
      for (const source of sourceFiles) {
        if (source.kind === 'image') {
          nextMetrics[pageKey(source.filePath, 1)] = { width: 1000, height: 1414, ratio: imageRatios[source.filePath] || 1 / 1.414 }
          continue
        }
        const result = results.find(item => item.filePath === source.filePath)
        Object.assign(nextMetrics, Object.fromEntries(result?.metricsEntries || []))
      }
      setPageMetrics(prev => ({ ...prev, ...nextMetrics }))
      setLoading(false)
    }).catch((e: any) => {
      if (!active) return
      // Отдельно про воркер pdf.js: если браузер не смог его подгрузить
      // (в проде так падало из-за Content-Type у .mjs), сообщение вида
      // «Setting up fake worker failed» ничего не говорит преподавателю.
      // Показываем понятный текст — а ссылка «открыть файл» рядом даёт
      // возможность посмотреть работу, пока движок разметки недоступен.
      const raw = String(e?.message ?? '')
      setError(
        /fake worker|dynamically imported module|worker/i.test(raw)
          ? 'Не удалось загрузить движок просмотра PDF. Откройте файл отдельно — ссылка выше.'
          : raw || 'Не удалось открыть файл',
      )
      setLoading(false)
    })
    return () => {
      active = false
      for (const { task } of tasks) void task.destroy()
      pdfRefs.current = {}
    }
  }, [imageRatios, sourceFiles])

  useEffect(() => {
    if (!fitWidth || !frameRef.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      const rect = entries[0]?.contentRect
      const width = rect ? Math.round(rect.width) : 0
      setFrameWidth(prev => (prev === width ? prev : width))
    })
    observer.observe(frameRef.current)
    return () => observer.disconnect()
  }, [fitWidth])

  useEffect(() => {
    if (!surfaces.length || !frameRef.current || typeof IntersectionObserver === 'undefined') return
    const root = frameRef.current
    const observer = new IntersectionObserver(entries => {
      const ratios = { ...visibilityRef.current }
      for (const entry of entries) {
        const key = (entry.target as HTMLElement).dataset.surfaceKey
        if (!key) continue
        ratios[key] = entry.intersectionRatio
        if (entry.isIntersecting || entry.intersectionRatio > 0) {
          setVisiblePages(prev => {
            const next = new Set(prev)
            const index = surfaces.findIndex(surface => surface.surfaceKey === key)
            for (const nearby of [index - 1, index, index + 1]) {
              if (nearby >= 0 && nearby < surfaces.length) next.add(surfaces[nearby].surfaceKey)
            }
            return next
          })
        }
      }
      visibilityRef.current = ratios
      const best = Object.entries(ratios)
        .map(([key, ratio]) => ({ key, ratio }))
        .filter(item => item.ratio > 0)
        .sort((a, b) => b.ratio - a.ratio || a.key.localeCompare(b.key))[0]
      if (best) setCurrentPage(surfaceByKey[best.key]?.globalPage ?? 1)
    }, { root, threshold: [0, 0.2, 0.5, 0.8, 1] })

    for (const surface of surfaces) {
      const node = pageRefs.current[surface.surfaceKey]
      if (node) observer.observe(node)
    }
    return () => observer.disconnect()
  }, [surfaces, surfaceByKey])

  // Every mutation (saveDraft, deleteRegion) is an explicit user action and
  // persists immediately through this — no debounce, no "dirty" queue.
  // There used to be one: edits were batched and flushed 2s after the last
  // change, which meant an explicit "Сохранить" click could still be
  // sitting unsent when the teacher navigated away right after. Debouncing
  // makes sense for high-frequency background sync, not for the one moment
  // the user directly told us to save.
  const savePage = useCallback(async (filePath: string, number: number, data: PageData) => {
    if (readOnly) return true
    const previous = inflightPageSaves.get(persistenceKey)
    const persist = (async () => {
      if (previous) {
        try {
          await previous
        } catch {
          // let the newer explicit save still run
        }
      }
      setSaving(true)
      setSaveState('idle')
      const { error: saveError } = await (supabase as any).from('annotation_sets').upsert({
        [targetColumn]: targetId,
        file_path: filePath,
        page: number,
        data: { ...data, version: 2 },
        status: 'draft',
      }, { onConflict: `${targetColumn},file_path,page` })
      setSaving(false)
      setSaveState(saveError ? 'error' : 'saved')
      if (saveError) {
        console.error('Не удалось сохранить аннотации', saveError)
        toast.error(getSaveErrorMessage(saveError))
        return false
      }
      setPublished(false)
      return true
    })()
    inflightPageSaves.set(persistenceKey, persist)
    try {
      return await persist
    } finally {
      if (inflightPageSaves.get(persistenceKey) === persist) {
        inflightPageSaves.delete(persistenceKey)
      }
    }
  }, [persistenceKey, readOnly, targetColumn, targetId])

  const pointOn = (element: SVGGraphicsElement, event: { clientX: number; clientY: number }): Point => {
    const bounds = element.getBoundingClientRect()
    return {
      x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
      y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)),
    }
  }

  /** Рамка под курсором в текущем жесте — с учётом режима (перенос/растягивание). */
  const editedRect = (edit: RegionEdit, point: Point): Rect => {
    const dx = point.x - edit.startPoint.x
    const dy = point.y - edit.startPoint.y
    return edit.mode === 'move' || !edit.handle
      ? moveRect(edit.startRect, dx, dy)
      : resizeRect(edit.startRect, edit.handle, dx, dy, MIN_REGION_SIZE)
  }

  /**
   * Начало правки готовой рамки. Событие приходит с самой рамки или с ручки,
   * поэтому: захватываем указатель на этом элементе (движение продолжит
   * приходить, даже если курсор ушёл со страницы) и глушим всплытие — иначе
   * тот же pointerdown начал бы рисовать поверх новую рамку.
   */
  function beginRegionEdit(
    surface: DocumentSurface,
    region: Region,
    mode: 'move' | 'resize',
    handle: ResizeHandle | null,
    event: React.PointerEvent<SVGElement>,
  ) {
    if (readOnly || draft) return
    event.stopPropagation()
    const target = event.currentTarget as SVGGraphicsElement
    target.setPointerCapture(event.pointerId)
    const svg = target.ownerSVGElement ?? target
    editRef.current = {
      id: region.id,
      surfaceKey: surface.surfaceKey,
      filePath: surface.filePath,
      page: surface.page,
      mode,
      handle,
      startPoint: pointOn(svg, event),
      // §211. Жест меряется по экрану, значит и рамка в нём — экранная.
      startRect: rotateRect(region.rect, quarterOf(surface.filePath, surface.page)),
    }
    void flushNudge()
    setActiveId(region.id)
    setSelectedId(region.id)
    setCurrentPage(surface.globalPage)
    setEditPreview({ id: region.id, surfaceKey: surface.surfaceKey, rect: region.rect })
  }

  /**
   * Новая геометрия рамки: сразу в состояние, следом — в базу.
   *
   * §211. Приходит то, что видно на экране, то есть доли ПОВЁРНУТОЙ
   * страницы. В базу кладём исходные: хранимые координаты поворотом не
   * переписываются (см. `lib/pageRotation`).
   */
  async function commitRegionRect(filePath: string, page: number, regionId: string, displayRect: Rect) {
    const key = pageKey(filePath, page)
    const pageData = pages[key] ?? EMPTY
    const rect = unrotateRect(displayRect, pageData.rotation)
    const nextData = pageWithVersion(pageData.objects.map(mark => (
      mark.id === regionId && isRegion(mark) ? { ...mark, rect } : mark
    )), pageData)
    // Оптимистично: иначе рамка на время запроса прыгала бы обратно на старое
    // место. При отказе возвращаем прежнюю страницу — savePage уже показал тост.
    setPages(value => ({ ...value, [key]: nextData }))
    const ok = await savePage(filePath, page, nextData)
    if (!ok) setPages(value => ({ ...value, [key]: pageData }))
  }

  /**
   * §211. Довернуть страницу на 90° по часовой.
   *
   * Три вещи, ради которых это не одна строка:
   *  - `pagesLoaded`: запись из непрочитанного состояния сохранила бы
   *    страницу ЦЕЛИКОМ из пустого объекта, то есть стёрла бы чужие рамки
   *    (та же причина, что у переноса находок, §207);
   *  - сохраняем оптимистично, а при отказе возвращаем прежний угол —
   *    страница, крутнувшаяся и молча отъехавшая назад при перезагрузке,
   *    хуже, чем не крутнувшаяся вовсе;
   *  - в режиме «по ширине» подгонку применяем заново: у повёрнутой
   *    страницы другое отношение сторон.
   */
  async function rotatePage(filePath: string, page: number) {
    if (readOnly || !pagesLoaded) return
    const key = pageKey(filePath, page)
    const base = pages[key] ?? EMPTY
    const nextData: PageData = { ...base, version: 2, rotation: nextQuarter(base.rotation) }
    setPages(value => ({ ...value, [key]: nextData }))
    if (fitToWidth) setZoom(FIT_WIDTH_ZOOM)
    const ok = await savePage(filePath, page, nextData)
    if (!ok) setPages(value => ({ ...value, [key]: base }))
  }

  async function flushNudge() {
    const pending = pendingNudgeRef.current
    if (!pending) return
    pendingNudgeRef.current = null
    await savePageRef.current(pending.filePath, pending.page, pending.data)
  }

  function pointerDown(surface: DocumentSurface, event: React.PointerEvent<SVGSVGElement>) {
    if (readOnly || draft) return
    event.currentTarget.setPointerCapture(event.pointerId)
    const point = pointOn(event.currentTarget, event)
    // Клик по пустому месту снимает выделение: стрелки после этого не должны
    // двигать рамку, о которой преподаватель уже забыл.
    setSelectedId(null)
    void flushNudge()
    dragStartRef.current = { surfaceKey: surface.surfaceKey, filePath: surface.filePath, fileIndex: surface.fileIndex, page: surface.page, globalPage: surface.globalPage, point }
    setDragState({ surfaceKey: surface.surfaceKey, rect: { x: point.x, y: point.y, w: 0, h: 0 } })
  }

  function pointerMove(surface: DocumentSurface, event: React.PointerEvent<SVGSVGElement>) {
    if (readOnly) return
    const edit = editRef.current
    if (edit) {
      if (edit.surfaceKey !== surface.surfaceKey) return
      setEditPreview({ id: edit.id, surfaceKey: edit.surfaceKey, rect: editedRect(edit, pointOn(event.currentTarget, event)) })
      return
    }
    if (!dragStartRef.current || dragStartRef.current.surfaceKey !== surface.surfaceKey) return
    const start = dragStartRef.current.point
    setDragState({ surfaceKey: surface.surfaceKey, rect: normalizeRect(start, pointOn(event.currentTarget, event)) })
  }

  function pointerUp(surface: DocumentSurface, event: React.PointerEvent<SVGSVGElement>) {
    if (readOnly) return
    const edit = editRef.current
    if (edit) {
      if (edit.surfaceKey !== surface.surfaceKey) return
      editRef.current = null
      setEditPreview(null)
      const nextRect = editedRect(edit, pointOn(event.currentTarget, event))
      // Просто клик по рамке (выделить) — не правка, писать нечего.
      if (rectsEqual(nextRect, edit.startRect)) return
      void commitRegionRect(edit.filePath, edit.page, edit.id, nextRect)
      return
    }
    if (!dragStartRef.current || dragStartRef.current.surfaceKey !== surface.surfaceKey) return
    const nextRect = normalizeRect(dragStartRef.current.point, pointOn(event.currentTarget, event))
    dragStartRef.current = null
    setDragState(null)
    if (nextRect.w < MIN_REGION_SIZE || nextRect.h < MIN_REGION_SIZE) return
    setCurrentPage(surface.globalPage)
    setDraft({
      filePath: surface.filePath,
      page: surface.page,
      globalPage: surface.globalPage,
      fileIndex: surface.fileIndex,
      // §211. Обвели место на повёрнутой странице — храним исходные доли.
      rect: unrotateRect(nextRect, quarterOf(surface.filePath, surface.page)),
      // §209. Под замечание к заданию рисование включили кнопкой «+ Заметка»,
      // и тип по умолчанию — «Ошибка»: рамку ставят, когда что-то не так.
      // Свободная рамка вне таблицы остаётся прежним «Комментарием».
      // §248. На спокойном экране рамку рисуют прямо на фото, без кнопки, —
      // она сразу привязана к текущему заданию (выбор «к заданию» в окне
      // остаётся, привязку можно сменить или снять).
      category: (noteTarget ?? calmTask) != null ? 'error' : 'comment',
      text: '',
      task: noteTarget ?? calmTask,
    })
  }

  // Explicit user actions (Сохранить / delete) persist immediately, awaited
  // — never queued behind the 2s debounce. The debounce exists to coalesce
  // rapid-fire edits into fewer writes; it was never meant to be the ONLY
  // path for something the user just told us, in words, to save right now.
  // Waiting on a timer for an explicit "Сохранить" click left a window
  // where a fast "Сохранить → Назад" lost the comment outright (the
  // in-flight fetch itself isn't cancelled by an SPA route change, so this
  // closes the window almost entirely — see commit message for the residual).
  async function saveDraft() {
    if (!draft) return
    const text = draft.text.trim()
    if (!text && draft.category !== 'praise' && draft.category !== 'good') return
    const region: Region = {
      id: id(),
      type: 'region',
      rect: draft.rect,
      category: draft.category,
      text,
      ...(draft.task ? { task: draft.task } : {}),
    }
    const key = pageKey(draft.filePath, draft.page)
    const pageData = pages[key] ?? EMPTY
    const nextData = pageWithVersion([...pageData.objects, region], pageData)
    const ok = await savePage(draft.filePath, draft.page, nextData)
    if (!ok) return
    setPages(value => ({ ...value, [key]: nextData }))
    setActiveId(region.id)
    setDraft(null)
    setNoteTarget(null)
  }

  async function deleteRegion(item: RegionItem) {
    const key = pageKey(item.filePath, item.page)
    const pageData = pages[key] ?? EMPTY
    const nextData = pageWithVersion(pageData.objects.filter(mark => mark.id !== item.id), pageData)
    const ok = await savePage(item.filePath, item.page, nextData)
    if (!ok) return
    setPages(value => ({ ...value, [key]: nextData }))
    if (activeId === item.id) setActiveId(null)
    if (selectedId === item.id) setSelectedId(null)
  }

  /**
   * §184. Прокрутка к САМОЙ РАМКЕ, а не к странице.
   *
   * Раньше здесь был `pageRefs.current[key].scrollIntoView({ block: 'center' })`,
   * то есть страница целиком ставилась по центру видимой области. Замеры в
   * харнессе (работа из трёх страниц-фотографий, замечание на y = 0.86 третьей):
   * при 1280 видимая область — 587 px, страница — 1149 px, после клика рамка
   * оказывалась на 904–985 px при нижнем крае области 784 — то есть за кадром.
   * Центр высокой страницы и место ошибки — разные экраны; «доскроллило, но не
   * туда». Считаем координату рамки сами: верх страницы + доля rect.y её высоты.
   *
   * Прокручиваем именно контейнер `review-document-scroll-area` (у него
   * `overflow-auto`), а не зовём `scrollIntoView`: тот заодно двигает все
   * прокручиваемые предки вплоть до окна, и в модалке очереди это лишнее.
   */
  const scrollToRegion = useCallback((item: ScrollTarget, behavior: ScrollBehavior, onlyIfHidden = false) => {
    const area = frameRef.current
    const node = pageRefs.current[item.surfaceKey]
    if (!area || !node) return
    const areaRect = area.getBoundingClientRect()
    const pageRect = node.getBoundingClientRect()
    if (!pageRect.height || !areaRect.height) return
    const regionTop = pageRect.top + item.displayRect.y * pageRect.height
    const regionHeight = item.displayRect.h * pageRect.height
    // §248. Переход к заданию не дёргает работу, если его рамка уже целиком
    // на экране: прокрутка ради прокрутки сбивает взгляд.
    if (onlyIfHidden && regionTop >= areaRect.top && regionTop + regionHeight <= areaRect.bottom) return
    const gap = Math.max(REGION_MIN_GAP, Math.min(areaRect.height * REGION_TOP_GAP, (areaRect.height - regionHeight) / 2))
    const top = Math.max(0, area.scrollTop + (regionTop - areaRect.top) - gap)
    if (typeof area.scrollTo === 'function') area.scrollTo({ top, behavior })
    else area.scrollTop = top
  }, [])

  /**
   * Запрос на прокрутку исполняется в эффекте, а не прямо в обработчике: клик
   * по замечанию сначала меняет `currentPage`, от которого зависит, рисуется ли
   * страница, и мерить геометрию надо уже после этого рендера. Счётчик, а не
   * просто ref: повторный клик по тому же замечанию не меняет ни одного
   * состояния, React бы не перерисовал компонент — и эффект не сработал бы.
   */
  const scrollTargetRef = useRef<{ item: ScrollTarget; behavior: ScrollBehavior; onlyIfHidden?: boolean } | null>(null)
  const [scrollTick, setScrollTick] = useState(0)
  useEffect(() => {
    const target = scrollTargetRef.current
    if (!target) return
    scrollTargetRef.current = null
    scrollToRegion(target.item, target.behavior, target.onlyIfHidden)
  }, [scrollTick, scrollToRegion])

  /**
   * §248. Текущее задание спокойного экрана → его рамка на фото. Своя рамка
   * задания важнее места находки ИИ: её поставил человек. Нет ни той, ни
   * другой — работа остаётся где была (задача: «нет рамки — просто
   * страница»). Подпись цели, а не флаг «уже докрутили»: находки ИИ приходят
   * позже страниц, и цель у того же задания может появиться со второго
   * прохода; одна и та же цель второй раз не докручивается.
   */
  const focusSignatureRef = useRef<string | null>(null)
  useEffect(() => {
    if (!focusKey || !pagesLoaded || loading || !surfaces.length) return
    const own = regions.find(region => noteTaskKey(region.task) === focusKey)
    let target: (ScrollTarget & { id: string; globalPage: number }) | null = own
      ? { id: own.id, surfaceKey: own.surfaceKey, displayRect: own.displayRect, globalPage: own.globalPage }
      : null
    if (!target) {
      for (const ghost of ghostRegions ?? []) {
        if (noteTaskKey(ghost.task) !== focusKey) continue
        const surface = surfaces.find(item => item.filePath === ghost.filePath && item.page === ghost.page)
        if (!surface) continue
        target = {
          id: `ghost:${ghost.id}`,
          surfaceKey: surface.surfaceKey,
          displayRect: rotateRect(ghost.rect, quarterOf(surface.filePath, surface.page)),
          globalPage: surface.globalPage,
        }
        break
      }
    }
    const signature = `${focusKey}|${target?.id ?? ''}`
    if (focusSignatureRef.current === signature) return
    if (target) {
      // Высота фото-страниц известна только после загрузки картинок — до
      // этого прокрутка промахнулась бы (та же причина, что у §239).
      const goal = target
      const settled = surfaces
        .filter(surface => surface.kind === 'image' && surface.globalPage <= goal.globalPage)
        .every(surface => imageRatios[surface.filePath] != null)
      if (!settled) return
      setVisiblePages(prev => (prev.has(goal.surfaceKey) ? prev : new Set([...prev, goal.surfaceKey])))
      scrollTargetRef.current = { item: goal, behavior: 'smooth', onlyIfHidden: true }
      setScrollTick(tick => tick + 1)
    }
    focusSignatureRef.current = signature
  }, [focusKey, ghostRegions, imageRatios, loading, pagesLoaded, quarterOf, regions, surfaces])

  /**
   * §252. «Посмотреть на фото» — докрутить к первому подсвеченному месту
   * (по порядку страниц). Один раз на включение подсветки: дальше учитель
   * листает сам, и пересчёт списка не должен дёргать работу.
   */
  const highlightSignatureRef = useRef('')
  useEffect(() => {
    const signature = [...highlightSet].sort().join('|')
    if (!signature) { highlightSignatureRef.current = ''; return }
    if (highlightSignatureRef.current === signature || !pagesLoaded || loading || !surfaces.length) return
    let goal: (ScrollTarget & { globalPage: number }) | null = null
    for (const surface of surfaces) {
      const ghost = (ghostRegions ?? []).find(item => highlightSet.has(item.id)
        && item.filePath === surface.filePath && item.page === surface.page)
      if (!ghost) continue
      goal = {
        surfaceKey: surface.surfaceKey,
        displayRect: rotateRect(ghost.rect, quarterOf(surface.filePath, surface.page)),
        globalPage: surface.globalPage,
      }
      break
    }
    if (!goal) return
    const target = goal
    const settled = surfaces
      .filter(surface => surface.kind === 'image' && surface.globalPage <= target.globalPage)
      .every(surface => imageRatios[surface.filePath] != null)
    if (!settled) return
    highlightSignatureRef.current = signature
    setVisiblePages(prev => (prev.has(target.surfaceKey) ? prev : new Set([...prev, target.surfaceKey])))
    scrollTargetRef.current = { item: target, behavior: 'smooth', onlyIfHidden: true }
    setScrollTick(tick => tick + 1)
  }, [ghostRegions, highlightSet, imageRatios, loading, pagesLoaded, quarterOf, surfaces])

  function activateRegion(item: RegionItem) {
    // Соседняя страница — плавно, чужая — мгновенно: смуз через два экрана
    // читается как «зависло», да и смотреть по дороге не на что.
    const behavior: ScrollBehavior = currentPage === item.globalPage ? 'smooth' : 'auto'
    setCurrentPage(item.globalPage)
    setActiveId(item.id)
    // Клик по комментарию выделяет рамку: дальше её можно подвинуть стрелками,
    // не выцеливая мышью маленький прямоугольник на странице.
    if (!readOnly) setSelectedId(item.id)
    scrollTargetRef.current = { item, behavior }
    setScrollTick(tick => tick + 1)
  }

  /**
   * §239. Открыть работу сразу на нужной странице/рамке.
   *
   * Ждём, пока страницы прочитаны и у всех фото ДО целевой страницы известны
   * размеры: высота каждой фото-страницы появляется только после загрузки
   * картинки, и прокрутка раньше промахнулась бы на эту разницу. Один раз:
   * дальше страницу выбирает человек.
   */
  const initialDoneRef = useRef(false)
  useEffect(() => {
    if (initialDoneRef.current) return
    if (initialPage == null && !initialRegionId) return
    if (!pagesLoaded || loading || !surfaces.length) return
    const item = initialRegionId ? regions.find(region => region.id === initialRegionId) : undefined
    const target = item ? surfaceByKey[item.surfaceKey] : surfaces.find(surface => surface.globalPage === initialPage)
    if (!target) return
    const settled = surfaces
      .filter(surface => surface.kind === 'image' && surface.globalPage <= target.globalPage)
      .every(surface => imageRatios[surface.filePath] != null)
    if (!settled) return
    initialDoneRef.current = true
    openedAtPageRef.current = target.globalPage
    setCurrentPage(target.globalPage)
    setVisiblePages(prev => new Set([...prev, target.surfaceKey]))
    if (item) {
      setActiveId(item.id)
      scrollTargetRef.current = { item, behavior: 'auto' }
      setScrollTick(tick => tick + 1)
      return
    }
    window.requestAnimationFrame(() => {
      const area = frameRef.current
      const node = pageRefs.current[target.surfaceKey]
      if (!area || !node) return
      const top = Math.max(0, area.scrollTop + node.getBoundingClientRect().top - area.getBoundingClientRect().top - 8)
      if (typeof area.scrollTo === 'function') area.scrollTo({ top, behavior: 'auto' })
      else area.scrollTop = top
    })
  }, [imageRatios, initialPage, initialRegionId, loading, pagesLoaded, regions, surfaceByKey, surfaces])

  // Свежие значения для оконных слушателей: подписка не должна пересоздаваться
  // на каждый рендер, а замыкание с первого рендера устарело бы. Пишем в
  // эффекте, а не в теле — во время рендера ref трогать нельзя.
  const savePageRef = useRef(savePage)
  const keyboardRef = useRef({ selectedId, regions })
  useEffect(() => {
    savePageRef.current = savePage
    keyboardRef.current = { selectedId, regions }
  })

  /**
   * Стрелки двигают выделенную рамку, Shift+стрелки меняют её размер. Мышью
   * попасть «на пару пикселей левее» тяжело, а ИИ промахивается ровно на столько.
   */
  useEffect(() => {
    if (readOnly) return
    const ARROWS: Record<string, [number, number]> = {
      ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
    }
    function onKeyDown(event: KeyboardEvent) {
      const delta = ARROWS[event.key]
      if (!delta || event.metaKey || event.ctrlKey || event.altKey) return
      const { selectedId: id, regions: items } = keyboardRef.current
      if (!id) return
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      const item = items.find(region => region.id === id)
      if (!item) return
      event.preventDefault()
      const [dx, dy] = delta
      const key = pageKey(item.filePath, item.page)
      // Функциональное обновление, а не чтение из замыкания: автоповтор шлёт
      // события чаще, чем React успевает перерисовать, и шаги должны
      // складываться, а не перезаписывать друг друга одним и тем же сдвигом.
      setPages(value => {
        const pageData = value[key] ?? EMPTY
        const current = pageData.objects.find(mark => mark.id === id)
        if (!current || !isRegion(current)) return value
        // §211. «Влево» — это влево на экране. Считаем сдвиг в координатах
        // повёрнутой страницы и только потом переводим обратно в хранимые,
        // иначе на боком лежащей работе стрелки двигали бы рамку поперёк.
        const quarter = normalizeQuarter(pageData.rotation)
        const shown = rotateRect(current.rect, quarter)
        const nextShown = event.shiftKey
          ? resizeRect(shown, dx !== 0 ? 'e' : 's', dx * NUDGE_STEP, dy * NUDGE_STEP, MIN_REGION_SIZE)
          : moveRect(shown, dx * NUDGE_STEP, dy * NUDGE_STEP)
        if (rectsEqual(nextShown, shown)) return value
        const nextRect = unrotateRect(nextShown, quarter)
        const nextData = pageWithVersion(pageData.objects.map(mark => (
          mark.id === id && isRegion(mark) ? { ...mark, rect: nextRect } : mark
        )), pageData)
        pendingNudgeRef.current = { filePath: item.filePath, page: item.page, data: nextData }
        return { ...value, [key]: nextData }
      })
    }
    function onKeyUp(event: KeyboardEvent) {
      if (ARROWS[event.key]) void flushNudge()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      void flushNudge()
    }
  }, [readOnly])

  // Смена выделения дописывает предыдущую рамку: уйти со страницы, не сохранив
  // сдвиг стрелками, нельзя.
  useEffect(() => () => { void flushNudge() }, [selectedId])

  async function publish(targetStatus: 'checked' | 'revision' = 'checked', options?: PublishOptions): Promise<boolean> {
    setPublishing(true)
    // §252. Сначала находки ИИ становятся пометками учителя — до публикации и
    // до вердикта: ученик не должен получить «неверно» без рамки, ради которой
    // учитель оставил галочку. Сбой — ничего не публикуем, вердикта не будет.
    let current = pages
    if (options?.takeFindings?.length) {
      const taken = await addFindingRegions(options.takeFindings, current)
      if (!taken.ok) {
        setPublishing(false)
        onPublishComplete?.(false)
        return false
      }
      current = taken.pages
    }
    if (onPublish && await onPublish(targetStatus) === false) {
      setPublishing(false)
      onPublishComplete?.(false)
      return false
    }
    // Every edit is already persisted by the time it's made (saveDraft/
    // deleteRegion await savePage immediately) — this re-save is just a
    // belt-and-suspenders confirmation pass, not catching up on a backlog.
    // §252: страницы — те, что вышли из переноса, а не из замыкания рендера:
    // перерисовка после переноса ещё не наступила, и старые `pages` молча
    // стёрли бы только что положенные рамки.
    const ok = await Promise.all(Object.entries(current).map(([key, data]) => {
      const parsed = parsePageKey(key)
      return savePage(parsed.filePath, parsed.page, data ?? EMPTY)
    }))
    if (!ok.every(Boolean)) {
      setPublishing(false)
      onPublishComplete?.(false)
      return false
    }
    const publishQuery = (supabase as any).from('annotation_sets').update({ status: 'published' })
      .eq(targetColumn, targetId)
    const publishResult = normalizedPaths.length === 1
      ? await publishQuery.eq('file_path', normalizedPaths[0])
      : await publishQuery.in('file_path', normalizedPaths)
    const publishError = publishResult?.error ?? null
    setSaveState(publishError ? 'error' : 'saved')
    setPublishing(false)
    if (publishError) {
      onPublishComplete?.(false)
      return false
    }
    setPublished(true)
    onPublishComplete?.(true)
    return true
  }

  // Без массива зависимостей: publish пересоздаётся каждый рендер и замыкает
  // текущие pages — ref должен указывать на свежую версию, иначе внешняя форма
  // вердикта опубликует устаревший набор страниц.
  useEffect(() => {
    if (!publishRef) return
    publishRef.current = publish
    return () => { publishRef.current = null }
  })

  useEffect(() => {
    onPublishReadyChange?.(true)
    return () => onPublishReadyChange?.(false)
  }, [onPublishReadyChange])

  /**
   * Перенести чужие рамки в разбор (сейчас — черновик ИИ).
   *
   * Ключевое здесь: рамки становятся ОБЫЧНЫМИ рамками преподавателя. Тот же
   * тип, тот же author_id, та же дальнейшая судьба — их можно двигать,
   * править и удалять. Никакого отдельного «режима ИИ» в разборе нет и не
   * должно быть: преподаватель принял предложение, дальше это его пометки.
   *
   * Страницы сохраняются по одной и последовательно: savePage перезаписывает
   * страницу целиком, и параллельные вызовы затёрли бы друг друга.
   */
  // §156. Открыть подтверждение — со свежими числами из базы. Нажатие само по
  // себе ничего не удаляет; удаляет только «Удалить» в диалоге.
  async function openClearDialog() {
    if (!canClearMarks) return
    const counts = await refreshMarkCounts()
    if (!hasAnyMarks(counts)) return
    setClearDialog(true)
  }

  async function confirmClearMarks() {
    if (!attemptId) return
    setClearing(true)
    try {
      await clearAttemptMarks(attemptId)
      // Локально — сразу: страницы пусты, выделение снято, черновик закрыт.
      setPages({})
      setActiveId(null)
      setSelectedId(null)
      setDraft(null)
      setPublished(false)
      setMarkCounts(EMPTY_MARK_COUNTS)
      setClearDialog(false)
      toast.success('Пометки удалены')
      onMarksCleared?.()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Не удалось удалить пометки')
    } finally {
      setClearing(false)
    }
  }

  /**
   * §207. Перенос находок ИИ — идемпотентный.
   *
   * Раньше он просто дописывал рамки в конец страницы, и второе нажатие
   * («Проверить заново» → «Перенести рамки») клало те же находки вторым
   * слоем. Теперь каждая перенесённая рамка помечена источником, и повторный
   * перенос СНАЧАЛА убирает ранее перенесённые из ИИ, потом кладёт новые.
   *
   * Проход идёт по всем известным страницам, а не только по тем, куда легли
   * новые рамки: после переcборки проверки находка могла уйти со страницы 6 —
   * и старая рамка там осталась бы навсегда.
   *
   * Чего этот проход не делает ни при каких условиях — не трогает пометки без
   * `source.kind === 'ai'`. Рамки преподавателя не восстанавливаются, и цена
   * ошибки здесь несимметрична: лишний дубль видно и убирается кнопкой, а
   * стёртую работу человека вернуть нечем.
   */
  async function importRegions(items: ImportedRegion[]): Promise<number> {
    if (readOnly) return 0

    const byPage = new Map<string, { filePath: string; page: number; regions: Region[] }>()
    for (const item of items) {
      const text = item.text.trim()
      if (!text) continue
      if (item.rect.w < MIN_REGION_SIZE || item.rect.h < MIN_REGION_SIZE) continue
      const key = pageKey(item.filePath, item.page)
      const bucket = byPage.get(key) ?? { filePath: item.filePath, page: item.page, regions: [] }
      bucket.regions.push({
        id: id(),
        type: 'region',
        rect: item.rect,
        category: item.category,
        text,
        source: { kind: 'ai', finding: item.sourceId, job: item.jobId ?? null },
        ...(item.task ? { task: item.task } : {}),
      })
      byPage.set(key, bucket)
    }

    // Страницы, где что-то может измениться: куда кладём новое и где уже лежат
    // наши прежние рамки.
    const keys = new Set<string>(byPage.keys())
    for (const [key, data] of Object.entries(pages)) {
      if (data.objects.some(mark => isRegion(mark) && mark.source?.kind === 'ai')) keys.add(key)
    }

    let imported = 0
    const nextPages: Record<string, PageData> = {}
    for (const key of keys) {
      const bucket = byPage.get(key)
      const { filePath, page } = bucket ?? parsePageKey(key)
      const base = pages[key] ?? EMPTY
      const nextObjects = replaceAiFrames(base.objects as Region[], (bucket?.regions ?? []) as Region[])
      // Страница не изменилась — не пишем: лишний upsert сбрасывает
      // «Сохранено» и без нужды перетирает чужую страницу целиком.
      if (sameMarks(base.objects, nextObjects)) {
        imported += bucket?.regions.length ?? 0
        continue
      }
      const nextData = pageWithVersion(nextObjects, base)
      const ok = await savePage(filePath, page, nextData)
      // Сбой на одной странице не должен отменять уже перенесённые: они уже
      // в базе, и «откатить» их значило бы стереть заодно ручные пометки.
      if (!ok) continue
      nextPages[key] = nextData
      imported += bucket?.regions.length ?? 0
    }

    if (Object.keys(nextPages).length > 0) setPages(value => ({ ...value, ...nextPages }))
    return imported
  }

  /**
   * §207. Сколько на работе точных повторов рамок — то самое наследство, что
   * накопили прежние переносы. Пометки источника у них нет, поэтому отличить
   * их от ручных нечем: чистим только по нажатию и только точные совпадения.
   */
  const duplicateFrames = useMemo(() => countDuplicateFrames(pages), [pages])
  useEffect(() => {
    onDuplicateFramesChange?.(readOnly || !pagesLoaded ? 0 : duplicateFrames)
  }, [duplicateFrames, onDuplicateFramesChange, pagesLoaded, readOnly])

  async function removeDuplicateFrames(): Promise<number> {
    if (readOnly) return 0
    let removed = 0
    const nextPages: Record<string, PageData> = {}
    for (const [key, data] of Object.entries(pages)) {
      const kept = withoutDuplicateFrames(data.objects as Region[])
      if (kept.length === data.objects.length) continue
      const nextData = pageWithVersion(kept, data)
      const { filePath, page } = parsePageKey(key)
      if (!(await savePage(filePath, page, nextData))) continue
      nextPages[key] = nextData
      removed += data.objects.length - kept.length
    }
    if (removed > 0) {
      setPages(value => ({ ...value, ...nextPages }))
      setActiveId(null)
      setSelectedId(null)
    }
    return removed
  }

  useEffect(() => {
    if (!importRegionsRef) return
    // Пока страницы не прочитаны — ручки нет: см. `pagesLoaded`.
    importRegionsRef.current = pagesLoaded ? importRegions : null
    return () => { importRegionsRef.current = null }
  })

  useEffect(() => {
    if (!dedupeFramesRef) return
    dedupeFramesRef.current = pagesLoaded ? removeDuplicateFrames : null
    return () => { dedupeFramesRef.current = null }
  })

  /**
   * §209. «Взять» — одна находка ИИ становится замечанием преподавателя.
   *
   * Отдельно от `importRegions`, и это не дублирование: тот заменяет ВЕСЬ
   * слой рамок ИИ разом (иначе повторный перенос множил дубли, §207), а
   * здесь добавляется ровно одна — остальные предложения ещё ждут решения, и
   * стирать уже принятые было бы прямой потерей работы.
   */
  async function takeFinding(item: ImportedRegion): Promise<boolean> {
    if (readOnly) return false
    if (!item.text.trim()) return false
    return (await addFindingRegions([item], pages)).ok
  }

  /**
   * §209 / §252. Находки ИИ → замечания преподавателя. Один путь на «взять»
   * (одна находка) и на вердикт с галочкой «Показать ученику» (пачка):
   * рамка та же, с пометкой источника (§207) и номером задания (§209),
   * черновиком — публикует её общая публикация вместе с остальными.
   *
   * Дублей нет ни при двойном нажатии, ни при повторе после сбоя: находка,
   * которая уже лежит рамкой (тот же `source.finding`), пропускается. Рамки
   * одной страницы складываются в ОДНУ запись: `savePage` пишет страницу
   * целиком, и две записи подряд из одного состояния стёрли бы первую.
   *
   * `base` — страницы, от которых считать (обычно текущие). Возвращает
   * страницы после переноса: публикация сразу следом пересохраняет именно их.
   * Сбой на странице — `ok: false`, но уже записанные страницы остаются (они в
   * базе, «откатить» их значило бы стереть заодно ручные пометки) и при
   * повторе не удвоятся.
   */
  async function addFindingRegions(
    items: readonly ImportedRegion[],
    base: Record<string, PageData>,
  ): Promise<{ ok: boolean; pages: Record<string, PageData>; added: number }> {
    if (readOnly) return { ok: false, pages: base, added: 0 }
    const byPage = new Map<string, { filePath: string; page: number; regions: Region[] }>()
    const seen = new Set<string>()
    for (const item of items) {
      const text = item.text.trim()
      if (!text || seen.has(item.sourceId)) continue
      seen.add(item.sourceId)
      const key = pageKey(item.filePath, item.page)
      // Та же находка уже лежит рамкой — второе нажатие не должно её удваивать.
      if ((base[key] ?? EMPTY).objects.some(mark => isRegion(mark) && mark.source?.finding === item.sourceId)) continue
      const bucket = byPage.get(key) ?? { filePath: item.filePath, page: item.page, regions: [] }
      bucket.regions.push({
        id: id(),
        type: 'region',
        rect: item.rect,
        category: item.category,
        text,
        source: { kind: 'ai', finding: item.sourceId, job: item.jobId ?? null },
        ...(item.task ? { task: item.task } : {}),
      })
      byPage.set(key, bucket)
    }
    let ok = true
    let added = 0
    const next: Record<string, PageData> = { ...base }
    const changed: Record<string, PageData> = {}
    for (const [key, bucket] of byPage) {
      const pageData = next[key] ?? EMPTY
      const nextData = pageWithVersion([...pageData.objects, ...bucket.regions], pageData)
      if (!(await savePage(bucket.filePath, bucket.page, nextData))) {
        ok = false
        continue
      }
      next[key] = nextData
      changed[key] = nextData
      added += bucket.regions.length
    }
    if (Object.keys(changed).length > 0) setPages(value => ({ ...value, ...changed }))
    return { ok, pages: next, added }
  }

  /**
   * §209. «Мимо» — отказ от находки. Помним его в том же jsonb: без памяти
   * отклонённое предложение возвращалось бы при каждом открытии работы, и
   * «мимо» не значило бы ничего.
   */
  async function dismissFinding(
    { findingId, filePath, page }: { findingId: string; filePath: string; page: number },
  ): Promise<boolean> {
    if (readOnly) return false
    const key = pageKey(filePath, page)
    const base = pages[key] ?? EMPTY
    if ((base.dismissed ?? []).includes(findingId)) return true
    const nextData: PageData = { ...base, version: 2, dismissed: [...(base.dismissed ?? []), findingId] }
    if (!(await savePage(filePath, page, nextData))) return false
    setPages(value => ({ ...value, [key]: nextData }))
    return true
  }

  /**
   * §209. Текст замечания правится прямо в таблице заданий: это единственное
   * место строки, где правка вообще возможна (номер и ответы — справка из
   * слепка модели). Рамка при этом не двигается — её место человек уже выбрал.
   */
  async function updateNote(regionId: string, text: string): Promise<boolean> {
    const item = regions.find(region => region.id === regionId)
    if (!item) return false
    const next = text.trim()
    if (!next || next === item.text) return false
    const key = pageKey(item.filePath, item.page)
    const pageData = pages[key] ?? EMPTY
    const nextData = pageWithVersion(pageData.objects.map(mark => (
      mark.id === regionId && isRegion(mark) ? { ...mark, text: next } : mark
    )), pageData)
    if (!(await savePage(item.filePath, item.page, nextData))) return false
    setPages(value => ({ ...value, [key]: nextData }))
    return true
  }

  async function deleteNote(regionId: string): Promise<boolean> {
    const item = regions.find(region => region.id === regionId)
    if (!item) return false
    await deleteRegion(item)
    return true
  }

  function focusNote(regionId: string) {
    const item = regions.find(region => region.id === regionId)
    if (item) activateRegion(item)
  }

  useEffect(() => {
    if (!notesApiRef) return
    // Ручки появляются только после чтения страниц — по той же причине, что у
    // переноса рамок (§207): запись из непрочитанного состояния стирает работу.
    notesApiRef.current = pagesLoaded && !readOnly
      ? {
          startNote: (taskNo: string) => {
            setDraft(null)
            setNoteTarget(taskNo)
          },
          deleteNote,
          updateNote,
          focusNote,
          takeFinding,
          dismissFinding,
        }
      : null
    return () => { notesApiRef.current = null }
  })

  /**
   * §248. «Очистить пометки» переехала в меню «…» экрана проверки: кнопка
   * там, а подтверждение с числами из базы и само удаление — здесь, как было
   * (§156). Нечего чистить — пункт выключен, а не молча «успешно».
   */
  const clearAvailable = canClearMarks && (hasAnyMarks(markCounts) || regions.length > 0)
  useEffect(() => {
    if (!clearMarksRef) return
    clearMarksRef.current = canClearMarks ? () => { void openClearDialog() } : null
    return () => { clearMarksRef.current = null }
  })
  useEffect(() => { onClearMarksAvailableChange?.(clearAvailable) }, [clearAvailable, onClearMarksAvailableChange])

  if (!loading && !sourceFiles.length) return <div className="rounded-xl bg-amber-50 p-4 text-sm text-amber-800">Предпросмотр доступен только для PDF и картинок.</div>

  const baseWidth = Math.max(0, frameWidth - 2)
  /** §226. Страница, которую сейчас видно, — для «Повернуть» в тулбаре. */
  const currentSurface = surfaces.find(surface => surface.globalPage === currentPage) ?? surfaces[0] ?? null
  /** §226. Вкладка страницы: перейти к ней в ленте. */
  function goToSurface(surface: DocumentSurface) {
    setCurrentPage(surface.globalPage)
    pageRefs.current[surface.surfaceKey]?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }
  const triggerPublish = (targetStatus?: 'checked' | 'revision') => { void publish(targetStatus) }
  const footerContent = typeof footer === 'function'
    ? footer({ publishing, published, triggerPublish })
    : footer

  const documentFooter = !readOnly && footerContent ? <div
    data-testid="review-document-footer"
    className="mx-auto w-full max-w-full rounded-2xl bg-white p-4 shadow-[0_2px_12px_rgba(15,23,42,.14)] outline outline-1 outline-black/10 sm:p-5"
  >
    <div className="space-y-4">
      {footerContent}
      {footerPublishLabel ? <div className="flex justify-end border-t border-slate-200 pt-4">
        <button
          type="button"
          onClick={() => triggerPublish()}
          disabled={publishing}
          className="min-h-10 rounded-lg bg-emerald-600 px-4 text-sm font-medium text-white transition-[transform,background-color] hover:bg-emerald-700 active:scale-[0.96] disabled:opacity-50"
        >
          {publishing ? 'Публикую...' : published ? 'Опубликовать снова' : footerPublishLabel}
        </button>
      </div> : null}
    </div>
  </div> : null

  /**
   * §248. Полоса над фото на спокойном экране: номера страниц, подсказка и
   * тихое состояние сохранения. Масштаб и поворот — плавающими кнопками в
   * углу фото (`review-float-tools`), «Очистить пометки» — в меню экрана.
   */
  const calmToolbar = calm ? (
    <div data-testid="review-calm-toolbar" className="flex shrink-0 items-center gap-2 border-b border-graphite-200 bg-white px-3 py-2.5">
      <div data-testid="review-page-tabs" role="tablist" aria-label="Страницы работы" className="flex min-w-0 items-center gap-1.5 overflow-x-auto">
        {surfaces.map(surface => (
          <button
            key={surface.surfaceKey}
            type="button"
            role="tab"
            data-testid={`review-page-tab-${surface.globalPage}`}
            aria-selected={currentPage === surface.globalPage}
            aria-label={`${surface.kind === 'pdf' ? 'Страница' : 'Фото'} ${surface.globalPage}`}
            onClick={() => goToSurface(surface)}
            className={cn(
              'min-w-8 shrink-0 rounded-lg border px-2.5 py-1 text-[13px] font-bold tabular-nums transition-colors',
              currentPage === surface.globalPage
                ? 'border-primary-600 bg-primary-50 text-primary-700'
                : 'border-graphite-200 bg-white text-graphite-500 hover:border-graphite-300 hover:text-graphite-900',
            )}
          >
            {surface.globalPage}
          </button>
        ))}
      </div>
      <span className="min-w-0 flex-1" />
      {!readOnly && hasOtherAuthor && (
        <span
          data-testid="review-other-author"
          title="Очередь проверки общая для персонала курса. Ваше сохранение перезапишет страницу целиком — сверьтесь, прежде чем удалять чужие пометки."
          className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-amber-800"
        >
          <AlertCircle size={12} />
          <span className="hidden xl:inline">Работу уже смотрел другой преподаватель</span>
        </span>
      )}
      {!readOnly && saving && (
        <span data-testid="review-save-state" className="inline-flex shrink-0 items-center gap-1 text-xs text-graphite-400">
          <Loader2 size={12} className="animate-spin" />
          <span className="sr-only">Сохраняю</span>
        </span>
      )}
      {!readOnly && !saving && saveState === 'error' && (
        <span data-testid="review-save-state" className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-rose-700">
          <AlertCircle size={12} />
          Ошибка сохранения
        </span>
      )}
      {!readOnly && (
        <span data-testid="review-draw-hint" className="hidden shrink-0 text-xs text-graphite-400 sm:inline">
          Рамку задания рисуйте мышью прямо на фото
        </span>
      )}
      {!readOnly && !hideToolbarPublish && (
        <button type="button" data-testid="review-toolbar-publish-button" onClick={() => triggerPublish()} disabled={publishing} className="shrink-0 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50">
          {publishing ? 'Публикую...' : published ? 'Опубликовать снова' : publishButtonLabel}
        </button>
      )}
    </div>
  ) : null

  return <section className={cn(
    calm
      ? 'flex h-full min-h-0 flex-col overflow-hidden rounded-2xl border border-graphite-200 bg-white'
      : 'flex h-full min-h-0 flex-col overflow-hidden rounded-2xl bg-slate-100 shadow-[0_1px_2px_rgba(0,0,0,.08),0_8px_24px_rgba(15,23,42,.08)]',
    className,
  )}>
    {calm ? calmToolbar : <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-slate-200 bg-white px-3 py-2">
      {header ? <div className="min-w-0 flex-1">{header}</div> : pageTabs ? (
        <div className="min-w-0 flex-1">
          <div data-testid="review-page-tabs" role="tablist" aria-label="Страницы работы" className="flex max-w-full items-center gap-1 overflow-x-auto">
            {surfaces.map(surface => (
              <button
                key={surface.surfaceKey}
                type="button"
                role="tab"
                data-testid={`review-page-tab-${surface.globalPage}`}
                aria-selected={currentPage === surface.globalPage}
                onClick={() => goToSurface(surface)}
                className={cn(
                  'shrink-0 rounded-md px-2.5 py-1 text-[13px] font-medium transition-colors',
                  currentPage === surface.globalPage
                    ? 'bg-primary-600 text-white'
                    : 'text-graphite-500 hover:bg-graphite-100 hover:text-graphite-900',
                )}
              >
                {surface.kind === 'pdf' ? `Стр. ${surface.globalPage}` : `Фото ${surface.globalPage}`}
              </button>
            ))}
          </div>
        </div>
      ) : <div className="flex-1" />}
      <div className="ml-auto flex flex-wrap items-center gap-2">
        {pageTabs ? null : (
          <div className="flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2 py-1 text-xs font-medium text-slate-600">
            <FileText size={13} className="text-slate-400" />
            <span className="min-w-14 text-center tabular-nums">{currentPage} / {pageCount}</span>
          </div>
        )}
        <div className="flex items-center rounded-full border border-slate-200 bg-slate-50 px-1">
          <ToolButton disabled={zoom <= MIN_ZOOM} title="Уменьшить" onClick={() => setManualZoom(z => z - ZOOM_STEP)}><ZoomOut size={17}/></ToolButton>
          <span data-testid="review-zoom-value" className="w-12 text-center text-xs font-semibold tabular-nums text-slate-600">{Math.round(zoom * 100)}%</span>
          <ToolButton disabled={zoom >= MAX_ZOOM} title="Увеличить" onClick={() => setManualZoom(z => z + ZOOM_STEP)}><ZoomIn size={17}/></ToolButton>
          {/*
            §211. «По ширине» — один щелчок вместо пяти по минусу. В узкой
            колонке трёхколоночного экрана проверки вписанная в ширину
            страница нужна почти всегда, и возвращаться к ней приходится
            после каждого разглядывания мелочей.
          */}
          <button
            type="button"
            data-testid="review-fit-width"
            aria-pressed={fitToWidth}
            onClick={applyFitToWidth}
            title="Вписать страницу в ширину колонки"
            className={cn(
              'ml-0.5 min-h-8 rounded-full px-2.5 text-xs font-medium transition-colors',
              fitToWidth ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:bg-white',
            )}
          >
            По ширине
          </button>
        </div>
        {pageTabs && !readOnly && currentSurface && (
          <button
            type="button"
            data-testid="review-rotate-current"
            disabled={!pagesLoaded}
            onClick={() => { void rotatePage(currentSurface.filePath, currentSurface.page) }}
            title="Повернуть текущую страницу на 90° по часовой стрелке"
            className="inline-flex min-h-8 items-center gap-1 rounded-full px-2.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 disabled:pointer-events-none disabled:opacity-40"
          >
            <RotateCw size={13} />
            Повернуть
          </button>
        )}
        {!readOnly && hasOtherAuthor && (
          <span
            data-testid="review-other-author"
            title="Очередь проверки общая для персонала курса. Ваше сохранение перезапишет страницу целиком — сверьтесь, прежде чем удалять чужие пометки."
            className="inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800"
          >
            <AlertCircle size={12} />
            Работу уже смотрел другой преподаватель
          </span>
        )}
        {/*
          §209. «Очистить пометки» жила в шапке колонки «Комментарии». Колонки
          на экране проверки больше нет, а кнопка нужна — переезжает в тулбар
          разбора, к остальным действиям над работой целиком.
        */}
        {notesInTaskList && canClearMarks && (
          <button
            type="button"
            data-testid="clear-marks-button"
            onClick={() => { void openClearDialog() }}
            disabled={!hasAnyMarks(markCounts) && regions.length === 0}
            title="Удалить все пометки на работе: находки ИИ и рамки проверяющих"
            className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-slate-200 px-2 text-xs font-medium text-slate-600 transition-colors hover:border-red-200 hover:bg-red-50 hover:text-red-700 disabled:pointer-events-none disabled:opacity-40"
          >
            <Eraser size={13} />
            Очистить пометки
          </button>
        )}
        {!readOnly && <div className="flex items-center gap-2">
          <SaveStatePill saving={saving} saveState={saveState} />
          {!hideToolbarPublish && <button type="button" data-testid="review-toolbar-publish-button" onClick={() => triggerPublish()} disabled={publishing} className="min-h-10 rounded-xl bg-emerald-600 px-3.5 text-sm font-medium text-white transition-[transform,background-color] hover:bg-emerald-700 active:scale-[0.96] disabled:opacity-50">{publishing ? 'Публикую...' : published ? 'Опубликовать снова' : publishButtonLabel}</button>}
        </div>}
      </div>
    </div>}
    {/* Строки задаём явно: у элементов грида min-height по умолчанию auto,
          и длинный список комментариев растягивал строку, а overflow-hidden
          снаружи просто обрезал её — прокрутка внутри становилась недостижимой.
          minmax(0,…) разрешает строке сжиматься, и внутренний overflow-auto
          снова работает. На узком экране колонка комментариев занимает нижние 45%.

          §190. Низкий и широкий экран (телефон боком) — отдельный случай: делить
          390 пикселей высоты пополам нечем. Замер на 844×390: работе доставалось
          97 пикселей по высоте — полоска в две строки рукописи, по которой
          проверять нельзя. Поэтому там раскладка не «работа сверху, комментарии
          снизу», а как на большом экране — рядом: работа получает всю высоту
          колонки, 209 пикселей вместо 97. Условие по ВЫСОТЕ, а не по ширине:
          1280×800 под него не подпадает и остаётся прежним, а узкий 390×430
          (телефон с открытой клавиатурой) — тем более, там min-width. Колонка
          комментариев те же 22rem, что и на xl: уже неё не помещаются заголовок
          и «Очистить пометки», они начинают наезжать друг на друга. */}
      <div className={cn(
        'relative grid min-h-0 flex-1 overflow-hidden',
        // §209. Замечания живут в таблице заданий — вторая колонка не нужна,
        // и работа получает всю ширину. Это и есть «один список вместо двух».
        notesInTaskList
          ? 'grid-cols-1 grid-rows-[minmax(0,1fr)]'
          : 'grid-cols-1 grid-rows-[minmax(0,1fr)_minmax(0,45%)] [@media(min-width:700px)_and_(max-height:600px)]:grid-cols-[minmax(0,1fr)_minmax(0,22rem)] [@media(min-width:700px)_and_(max-height:600px)]:grid-rows-[minmax(0,1fr)] xl:grid-cols-[minmax(0,1fr)_22rem] xl:grid-rows-[minmax(0,1fr)]',
      )}>
      <div ref={frameRef} data-testid="review-document-scroll-area" className={cn('relative min-h-0 overflow-auto', calm ? 'bg-graphite-400 p-3 pb-16 sm:p-5 sm:pb-16' : 'p-3 sm:p-4')}>
        {/*
          §209. Полоса рисования: нажали «+ Заметка» у задания — обводим место
          в работе. Без неё нажатие ничего видимого не делает, и человек жмёт
          второй раз, заводя два замечания.
        */}
        {notesInTaskList && noteTarget != null && !draft && (
          <div
            data-testid="note-draw-hint"
            className="sticky top-0 z-20 mb-3 flex items-center justify-between gap-3 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900 shadow-sm"
          >
            <span>Обведите место в работе — замечание к заданию {noteTarget}</span>
            <button
              type="button"
              data-testid="note-draw-cancel"
              onClick={() => setNoteTarget(null)}
              className="rounded-lg border border-blue-200 bg-white px-2 py-1 font-medium text-blue-800 hover:border-blue-300"
            >
              Отмена
            </button>
          </div>
        )}
        {error ? <div className="flex min-h-60 items-center justify-center rounded-xl bg-white text-sm text-red-600">{error}</div> :
        <div className="mx-auto flex min-h-full w-full flex-col gap-4">
          {surfaces.map(surface => {
            const key = pageKey(surface.filePath, surface.page)
            const pageData = pages[key] ?? EMPTY
            const quarter = normalizeQuarter(pageData.rotation)
            const shouldRender = visiblePages.has(surface.surfaceKey) || currentPage === surface.globalPage || draft?.filePath === surface.filePath && draft.page === surface.page
            const dragRect = dragState?.surfaceKey === surface.surfaceKey ? dragState.rect : null
            const edit = editPreview?.surfaceKey === surface.surfaceKey ? editPreview : null
            // §248. Пунктир находок ИИ — только у текущего задания и только на своей странице.
            // §252. Подсвеченные «посмотреть на фото» — на своих страницах при любом текущем задании.
            const pageGhosts: ShownGhost[] = (ghostRegions ?? [])
              .filter(ghost => ghost.filePath === surface.filePath && ghost.page === surface.page)
              .map(ghost => (highlightSet.has(ghost.id) ? { ...ghost, highlight: true } : ghost))
              .filter(ghost => ('highlight' in ghost) || (focusKey !== '' && noteTaskKey(ghost.task) === focusKey))
            return <div
              key={surface.surfaceKey}
              ref={node => { pageRefs.current[surface.surfaceKey] = node }}
              data-page-number={surface.globalPage}
              data-surface-key={surface.surfaceKey}
              data-testid={`review-page-${surface.globalPage}`}
              className="relative"
            >
              {/*
                §211. Кнопка поворота — у КАЖДОЙ страницы, а не одна на
                работу: ученик фотографирует листы по одному и разворачивает
                телефон как придётся, боком приезжает обычно не вся работа.
              */}
              {!readOnly && !calm && (
                <button
                  type="button"
                  data-testid={`review-rotate-${surface.globalPage}`}
                  disabled={!pagesLoaded}
                  onClick={() => { void rotatePage(surface.filePath, surface.page) }}
                  title="Повернуть страницу на 90° по часовой стрелке"
                  aria-label={`Повернуть страницу ${surface.globalPage}`}
                  className="absolute right-2 top-2 z-10 flex h-9 w-9 items-center justify-center rounded-full bg-white/90 text-slate-700 shadow-[0_2px_8px_rgba(15,23,42,.18)] outline outline-1 outline-black/10 backdrop-blur transition-[transform,background-color,color] hover:bg-white hover:text-slate-900 active:scale-[0.96] disabled:pointer-events-none disabled:opacity-40"
                >
                  <RotateCw size={16} />
                </button>
              )}
              {surface.kind === 'pdf'
                ? <PdfPageSurface
                    surface={surface}
                    quarter={quarter}
                    pdf={pdfRefs.current[surface.filePath] ?? null}
                    pageData={pageData}
                    activeId={activeId}
                    selectedId={selectedId}
                    edit={edit}
                    onBeginRegionEdit={beginRegionEdit}
                    dragRect={dragRect}
                    shouldRender={shouldRender}
                    zoom={zoom}
                    frameWidth={baseWidth}
                    readOnly={readOnly}
                    onPointerDown={pointerDown}
                    onPointerMove={pointerMove}
                    onPointerUp={pointerUp}
                    onActivate={setActiveId}
                    taskVerdicts={taskVerdicts}
                    focusKey={focusKey}
                    ghosts={pageGhosts}
                  />
                : <ImagePageSurface
                    surface={surface}
                    quarter={quarter}
                    pageData={pageData}
                    activeId={activeId}
                    selectedId={selectedId}
                    edit={edit}
                    onBeginRegionEdit={beginRegionEdit}
                    dragRect={dragRect}
                    zoom={zoom}
                    frameWidth={baseWidth}
                    readOnly={readOnly}
                    loading={loading}
                    onLoaded={ratio => {
                      setImageRatios(current => ({ ...current, [surface.filePath]: ratio }))
                      setPageMetrics(current => ({ ...current, [pageKey(surface.filePath, 1)]: { width: ratio * 1000, height: 1000, ratio } }))
                      setLoading(false)
                    }}
                    onError={() => { setError('Не удалось открыть файл'); setLoading(false) }}
                    onPointerDown={pointerDown}
                    onPointerMove={pointerMove}
                    onPointerUp={pointerUp}
                    onActivate={setActiveId}
                    taskVerdicts={taskVerdicts}
                    focusKey={focusKey}
                    ghosts={pageGhosts}
                  />
              }
            </div>
          })}
          {documentFooter}
        </div>}
      </div>
      {/*
        §248. Масштаб и поворот — плавающими кнопками в правом нижнем углу
        фото, как в макете, вместо полосы инструментов. Середина — текущий
        масштаб, нажатие на неё — «По ширине» (§211): режим остался, только
        без отдельной кнопки со словом.
      */}
      {calm && !error && (
        <div
          data-testid="review-float-tools"
          className="absolute bottom-3 right-3 z-20 flex items-center gap-0.5 rounded-xl border border-graphite-200 bg-white/95 p-1 shadow-[0_4px_14px_rgba(18,35,74,.14)]"
        >
          <FloatButton title="Уменьшить" disabled={zoom <= MIN_ZOOM} onClick={() => setManualZoom(z => z - ZOOM_STEP)}>−</FloatButton>
          <button
            type="button"
            data-testid="review-fit-width"
            aria-pressed={fitToWidth}
            onClick={applyFitToWidth}
            title="Вписать страницу в ширину"
            aria-label={`Масштаб ${Math.round(zoom * 100)}%, вписать в ширину`}
            className={cn(
              'h-8 min-w-12 rounded-lg px-1.5 text-xs font-bold tabular-nums transition-colors',
              fitToWidth ? 'text-graphite-400' : 'text-graphite-700 hover:bg-graphite-50',
            )}
          >
            <span data-testid="review-zoom-value">{Math.round(zoom * 100)}%</span>
          </button>
          <FloatButton title="Увеличить" disabled={zoom >= MAX_ZOOM} onClick={() => setManualZoom(z => z + ZOOM_STEP)}>+</FloatButton>
          {!readOnly && currentSurface && (
            <FloatButton
              title="Повернуть страницу на 90° по часовой стрелке"
              testId="review-rotate-current"
              disabled={!pagesLoaded}
              onClick={() => { void rotatePage(currentSurface.filePath, currentSurface.page) }}
            >
              <RotateCw size={15} />
            </FloatButton>
          )}
        </div>
      )}
      {/* Граница переезжает вслед за раскладкой: когда колонка комментариев
          стоит сбоку, черта сверху рисовала бы линию поперёк пустого места.
          §209: на экране проверки колонки нет вовсе — замечания показывает
          таблица заданий, и вторая их жизнь тут была бы тем самым дублем. */}
      {!notesInTaskList && (
        <aside className="flex min-h-0 flex-col overflow-hidden border-t border-slate-200 bg-white [@media(min-width:700px)_and_(max-height:600px)]:border-l [@media(min-width:700px)_and_(max-height:600px)]:border-t-0 lg:border-l lg:border-t-0">
          <div data-testid="review-rail-scroll-zone" className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {draft ? <CommentEditor draft={draft} setDraft={setDraft} onSave={saveDraft} onCancel={() => setDraft(null)} categories={LEGACY_CATEGORIES} taskNumbers={taskNumbers}/> : <CommentList regions={regions} readOnly={readOnly} activeId={activeId} onActivate={activateRegion} onHover={setActiveId} onDelete={deleteRegion} onClearAll={canClearMarks ? openClearDialog : undefined} clearDisabled={!hasAnyMarks(markCounts) && regions.length === 0}/>}
          </div>
        </aside>
      )}
      {/*
        §209. Черновик замечания на экране проверки — плавающая карточка над
        работой, а не колонка: колонки больше нет, а форма нужна ровно на те
        несколько секунд, пока выбирают тип и пишут текст.
      */}
      {notesInTaskList && draft && (
        // §239. Окно прижато к низу колонки и не выше её самой (`inset-0` +
        // `max-h-full`): раньше `max-h-[70%]` считался от блока без высоты и
        // не ограничивал ничего — высокое окно уходило верхом под панель
        // инструментов просмотра вместе с выбором «к заданию».
        <div
          data-testid="note-draft-panel"
          className="pointer-events-none absolute inset-0 z-30 flex items-end justify-end p-3 sm:p-4"
        >
          <div className="pointer-events-auto flex max-h-full w-full max-w-sm flex-col overflow-hidden rounded-2xl bg-white shadow-[0_8px_32px_rgba(15,23,42,.24)] outline outline-1 outline-black/10">
            <CommentEditor
              draft={draft}
              setDraft={setDraft}
              onSave={saveDraft}
              onCancel={() => { setDraft(null); setNoteTarget(null) }}
              categories={NOTE_CATEGORIES}
              taskNumbers={taskNumbers}
              compact
            />
          </div>
        </div>
      )}
      {clearDialog && (
        <ClearMarksDialog
          text={clearMarksPrompt(markCounts)}
          busy={clearing}
          onConfirm={() => { void confirmClearMarks() }}
          onCancel={() => setClearDialog(false)}
        />
      )}
    </div>
  </section>
}

export default SubmissionReviewer

function FloatButton({ disabled, title, onClick, testId, children }: { disabled?: boolean; title: string; onClick: () => void; testId?: string; children: React.ReactNode }) {
  return <button type="button" data-testid={testId} title={title} aria-label={title} disabled={disabled} onClick={onClick} className="flex h-8 w-8 items-center justify-center rounded-lg text-base font-extrabold text-graphite-600 transition-colors hover:bg-graphite-50 hover:text-graphite-900 disabled:pointer-events-none disabled:opacity-30">{children}</button>
}

function ToolButton({ disabled, title, onClick, children }: { disabled?: boolean; title: string; onClick: () => void; children: React.ReactNode }) {
  return <button type="button" title={title} aria-label={title} disabled={disabled} onClick={onClick} className="flex h-9 w-9 items-center justify-center rounded-full text-slate-600 transition-[transform,background-color,color] hover:bg-white active:scale-[0.96] disabled:pointer-events-none disabled:opacity-30">{children}</button>
}

/** Общие пропсы разметки: у PDF-страницы и картинки слой рамок одинаковый. */
type RegionLayerProps = {
  activeId: string | null
  selectedId: string | null
  edit: { id: string; rect: Rect } | null
  onBeginRegionEdit: (surface: DocumentSurface, region: Region, mode: 'move' | 'resize', handle: ResizeHandle | null, event: React.PointerEvent<SVGElement>) => void
  onActivate: (id: string | null) => void
  /** §226. Вердикты заданий — рамки красятся ими (`frameLookOf`). */
  taskVerdicts?: Readonly<Record<string, ReviewTaskVerdict>> | null
  /** §248. Ключ текущего задания: его рамки выделены, остальные приглушены. */
  focusKey?: string
  /** §248. Места находок ИИ текущего задания на ЭТОЙ странице — пунктиром. */
  ghosts?: readonly ShownGhost[]
}

function RegionLayer({ surface, quarter, pageData, readOnly, activeId, selectedId, edit, onBeginRegionEdit, onActivate, taskVerdicts, focusKey = '', ghosts = [] }: RegionLayerProps & {
  surface: DocumentSurface
  quarter: Quarter
  pageData: PageData
  readOnly: boolean
}) {
  // §211. Ручки правки должны остаться квадратными — значит соотношение
  // сторон берём у ПОВЁРНУТОЙ страницы, той, что сейчас на экране.
  const aspect = rotateRatio(surface.metrics?.ratio ?? 1 / 1.414, quarter)
  return <>{ghosts.map(ghost => {
    const rect = rotateRect(ghost.rect, quarter)
    return <rect
      key={`ghost-${ghost.id}`}
      data-testid={`ghost-region-${ghost.id}`}
      data-highlight={ghost.highlight ? 'true' : undefined}
      x={rect.x} y={rect.y} width={rect.w} height={rect.h}
      fill="#1f55e0" fillOpacity={ghost.highlight ? 0.16 : 0.06}
      stroke="#1f55e0" strokeWidth={ghost.highlight ? 0.006 : 0.004} strokeDasharray="0.012 0.008"
      pointerEvents="none"
    />
  })}{pageData.objects.map(mark => <Shape
    key={mark.id}
    mark={mark}
    emphasis={focusKey && isRegion(mark) ? (noteTaskKey(mark.task) === focusKey ? 'current' : 'dim') : null}
    active={mark.id === activeId}
    selected={!readOnly && mark.id === selectedId}
    aspect={aspect}
    look={isRegion(mark) ? frameLookOf(mark, taskVerdicts) : null}
    // §211. Хранимая рамка — в координатах исходной страницы; рисуется
    // всегда повёрнутая. Пока её тянут, сверху ложится жест — он уже в
    // экранных координатах.
    rectOverride={edit?.id === mark.id ? edit.rect : (isRegion(mark) ? rotateRect(mark.rect, quarter) : null)}
    onActivate={() => isRegion(mark) && onActivate(mark.id)}
    onBeginEdit={readOnly ? undefined : (mode, handle, event) => {
      if (isRegion(mark)) onBeginRegionEdit(surface, mark, mode, handle, event)
    }}
  />)}</>
}

/**
 * §226. Подписи над рамками: «3 · не отобран −7π/6». HTML, а не SVG: слой
 * рамок растянут `preserveAspectRatio="none"`, и текст в нём сплющился бы.
 * Клики сквозь подписи проходят к рамкам — подпись не перехватывает жест.
 * Рамка у самого верха страницы подписывается изнутри, иначе подпись срежет
 * край листа.
 */
function FrameLabels({ pageData, quarter, edit, taskVerdicts, focusKey = '', ghosts = [] }: {
  pageData: PageData
  quarter: Quarter
  edit: { id: string; rect: Rect } | null
  taskVerdicts?: Readonly<Record<string, ReviewTaskVerdict>> | null
  focusKey?: string
  ghosts?: readonly ShownGhost[]
}) {
  if (!taskVerdicts) return null
  const items = pageData.objects
    .filter(isRegion)
    .map(mark => ({ mark, look: frameLookOf(mark, taskVerdicts) }))
    .filter((item): item is { mark: Region; look: FrameLook } => item.look != null)
  if (items.length === 0 && ghosts.length === 0) return null
  return <div aria-hidden className="pointer-events-none absolute inset-0">
    {ghosts.map(ghost => {
      const rect = rotateRect(ghost.rect, quarter)
      const inside = rect.y < 0.035
      return <span
        key={`ghost-${ghost.id}`}
        data-testid={`ghost-label-${ghost.id}`}
        className="absolute max-w-[60%] truncate whitespace-nowrap rounded-t bg-primary-600 px-1.5 text-[11px] font-semibold leading-5 text-white"
        style={{
          left: `${rect.x * 100}%`,
          top: `${rect.y * 100}%`,
          transform: inside ? undefined : 'translateY(-100%)',
          borderRadius: inside ? '0 0 4px 0' : undefined,
        }}
      >
        ИИ · №{String(ghost.task ?? '').trim()}
      </span>
    })}
    {items.map(({ mark, look }) => {
      const rect = edit?.id === mark.id ? edit.rect : rotateRect(mark.rect, quarter)
      const inside = rect.y < 0.035
      const current = focusKey !== '' && noteTaskKey(mark.task) === focusKey
      const dim = focusKey !== '' && !current
      return <span
        key={mark.id}
        data-testid={`region-label-${mark.id}`}
        data-verdict={look.verdict}
        data-current={current ? 'true' : undefined}
        className={cn(
          'absolute max-w-[60%] truncate whitespace-nowrap rounded-t px-1.5 text-[11px] font-semibold leading-5 text-white',
          current && 'text-[12px] font-bold ring-2 ring-white',
          dim && 'opacity-50',
        )}
        style={{
          left: `${rect.x * 100}%`,
          top: `${rect.y * 100}%`,
          transform: inside ? undefined : 'translateY(-100%)',
          backgroundColor: look.color,
          borderRadius: inside ? '0 0 4px 0' : undefined,
        }}
      >
        {look.label}
      </span>
    })}
  </div>
}

function PdfPageSurface({
  surface,
  quarter,
  pdf,
  pageData,
  activeId,
  selectedId,
  edit,
  onBeginRegionEdit,
  dragRect,
  shouldRender,
  zoom,
  frameWidth,
  readOnly,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onActivate,
  taskVerdicts,
  focusKey,
  ghosts,
}: RegionLayerProps & {
  surface: DocumentSurface
  quarter: Quarter
  pdf: pdfjs.PDFDocumentProxy | null
  pageData: PageData
  dragRect: Rect | null
  shouldRender: boolean
  zoom: number
  frameWidth: number
  readOnly: boolean
  onPointerDown: (surface: DocumentSurface, event: React.PointerEvent<SVGSVGElement>) => void
  onPointerMove: (surface: DocumentSurface, event: React.PointerEvent<SVGSVGElement>) => void
  onPointerUp: (surface: DocumentSurface, event: React.PointerEvent<SVGSVGElement>) => void
  onActivate: (id: string | null) => void
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const renderTaskRef = useRef<pdfjs.RenderTask | null>(null)
  const width = frameWidth > 0 ? frameWidth * zoom : undefined
  // §211. Коробка страницы живёт по ПОВЁРНУТОМУ отношению сторон: на 90° и
  // 270° лист ложится набок, и прежняя пропорция обрезала бы его.
  const ratio = rotateRatio(surface.metrics?.ratio ?? 1 / 1.414, quarter)

  useEffect(() => {
    if (!pdf || !canvasRef.current || !surface.metrics || !shouldRender || !frameWidth) return
    let cancelled = false
    const metrics = surface.metrics
    pdf.getPage(surface.page).then(pdfPage => {
      if (cancelled || !canvasRef.current) return
      // Ширина коробки делится на ширину ПОВЁРНУТОЙ страницы: у лежащего
      // набок листа это его высота.
      const sideAlongWidth = quarter % 2 === 1 ? metrics.height : metrics.width
      const baseScale = Math.max(0.1, (frameWidth - 2) / sideAlongWidth)
      // `rotation` у pdf.js ЗАМЕНЯЕТ собственный угол страницы, а не
      // складывается с ним: складываем сами, иначе лежащий набок исходный
      // PDF при первом же нажатии встал бы «прямо», а не довернулся.
      const rotation = (pdfPage.rotate ?? 0) + rotationDegrees(quarter)
      const viewport = pdfPage.getViewport({ scale: baseScale * zoom, rotation })
      const dpr = window.devicePixelRatio || 1
      const renderViewport = pdfPage.getViewport({ scale: baseScale * zoom * dpr, rotation })
      const canvas = canvasRef.current
      canvas.width = renderViewport.width
      canvas.height = renderViewport.height
      canvas.style.width = `${viewport.width}px`
      canvas.style.height = `${viewport.height}px`
      renderTaskRef.current?.cancel()
      const task = pdfPage.render({ canvas, canvasContext: canvas.getContext('2d')!, viewport: renderViewport })
      renderTaskRef.current = task
      task.promise.catch((error: any) => error?.name !== 'RenderingCancelledException' && undefined)
    }).catch(() => undefined)
    return () => {
      cancelled = true
      renderTaskRef.current?.cancel()
    }
  }, [frameWidth, pdf, quarter, shouldRender, surface.metrics, surface.page, zoom])

  // §211. `maxWidth: 100%` здесь больше нет: он обрезал увеличенную страницу
  // по ширине колонки, и «+» показывал не увеличенную работу, а её левый
  // верхний угол. Теперь страница честно вылезает, а колонка прокручивается
  // вбок — за что и отвечает кнопка «По ширине», возвращающая всё на место.
  return <div className="mx-auto" style={{ width: width ? `${width}px` : undefined }}>
    <div className="relative overflow-hidden bg-white shadow-[0_2px_12px_rgba(15,23,42,.14)] outline outline-1 outline-black/10" style={{ aspectRatio: ratio }}>
      {shouldRender
        ? <canvas ref={canvasRef} className="block max-w-none" data-testid={`review-canvas-${surface.globalPage}`}/>
        : <div className="h-full w-full bg-white" data-testid={`review-placeholder-${surface.globalPage}`}/>}
      <svg
        viewBox="0 0 1 1"
        preserveAspectRatio="none"
        data-testid={`review-overlay-${surface.globalPage}`}
        className={cn('absolute inset-0 h-full w-full touch-none', readOnly ? 'cursor-default' : 'cursor-crosshair')}
        onPointerDown={event => onPointerDown(surface, event)}
        onPointerMove={event => onPointerMove(surface, event)}
        onPointerUp={event => onPointerUp(surface, event)}
        onPointerCancel={event => onPointerUp(surface, event)}
      >
        <RegionLayer surface={surface} quarter={quarter} pageData={pageData} readOnly={readOnly} activeId={activeId} selectedId={selectedId} edit={edit} onBeginRegionEdit={onBeginRegionEdit} onActivate={onActivate} taskVerdicts={taskVerdicts} focusKey={focusKey} ghosts={ghosts} />
        {dragRect && <rect x={dragRect.x} y={dragRect.y} width={dragRect.w} height={dragRect.h} fill={CATEGORIES.comment.color} fillOpacity={0.12} stroke={CATEGORIES.comment.color} strokeWidth={0.003} strokeDasharray="0.012 0.008"/>}
      </svg>
      <FrameLabels pageData={pageData} quarter={quarter} edit={edit} taskVerdicts={taskVerdicts} focusKey={focusKey} ghosts={ghosts} />
    </div>
  </div>
}

function ImagePageSurface({
  surface,
  quarter,
  pageData,
  activeId,
  selectedId,
  edit,
  onBeginRegionEdit,
  dragRect,
  zoom,
  frameWidth,
  readOnly,
  loading,
  onLoaded,
  onError,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onActivate,
  taskVerdicts,
  focusKey,
  ghosts,
}: RegionLayerProps & {
  surface: DocumentSurface
  quarter: Quarter
  pageData: PageData
  dragRect: Rect | null
  zoom: number
  frameWidth: number
  readOnly: boolean
  loading: boolean
  onLoaded: (ratio: number) => void
  onError: () => void
  onPointerDown: (surface: DocumentSurface, event: React.PointerEvent<SVGSVGElement>) => void
  onPointerMove: (surface: DocumentSurface, event: React.PointerEvent<SVGSVGElement>) => void
  onPointerUp: (surface: DocumentSurface, event: React.PointerEvent<SVGSVGElement>) => void
  onActivate: (id: string | null) => void
}) {
  const naturalRatio = surface.metrics?.ratio ?? 1 / 1.414
  const ratio = rotateRatio(naturalRatio, quarter)
  /**
   * §211. Повёрнутая фотография. Коробка уже имеет пропорцию лежащего набок
   * листа, а сама картинка внутри неё разворачивается `rotate()` вокруг
   * центра — поэтому на четверть оборота ей надо задать МЕНЯННЫЕ местами
   * стороны коробки: ширина в процентах от ширины коробки — это её высота, и
   * наоборот. Иначе повёрнутая картинка торчала бы за рамку страницы.
   */
  const rotatedStyle = quarter % 2 === 1
    ? { width: `${naturalRatio * 100}%`, height: `${100 / naturalRatio}%` }
    : { width: '100%', height: '100%' }
  return (
    <div className="mx-auto" style={{ width: frameWidth > 0 ? `${frameWidth * zoom}px` : undefined }}>
      <div className="relative overflow-hidden bg-white shadow-[0_2px_12px_rgba(15,23,42,.14)] outline outline-1 outline-black/10" style={{ aspectRatio: ratio }}>
        <img
          src={surface.url}
          alt="Работа ученика"
          draggable={false}
          data-testid={`review-image-${surface.globalPage}`}
          className={cn('select-none', quarter === 0 ? 'block h-auto w-full' : 'absolute left-1/2 top-1/2 block max-w-none')}
          style={quarter === 0 ? undefined : {
            ...rotatedStyle,
            transform: `translate(-50%, -50%) rotate(${rotationDegrees(quarter)}deg)`,
          }}
          onLoad={event => onLoaded(event.currentTarget.naturalWidth / event.currentTarget.naturalHeight)}
          onError={onError}
        />
        <svg
          viewBox="0 0 1 1"
          preserveAspectRatio="none"
          data-testid={`review-overlay-${surface.globalPage}`}
          className={cn('absolute inset-0 h-full w-full touch-none', readOnly ? 'cursor-default' : 'cursor-crosshair')}
          onPointerDown={event => onPointerDown(surface, event)}
          onPointerMove={event => onPointerMove(surface, event)}
          onPointerUp={event => onPointerUp(surface, event)}
          onPointerCancel={event => onPointerUp(surface, event)}
        >
          <RegionLayer surface={surface} quarter={quarter} pageData={pageData} readOnly={readOnly} activeId={activeId} selectedId={selectedId} edit={edit} onBeginRegionEdit={onBeginRegionEdit} onActivate={onActivate} taskVerdicts={taskVerdicts} focusKey={focusKey} ghosts={ghosts} />
          {dragRect && <rect x={dragRect.x} y={dragRect.y} width={dragRect.w} height={dragRect.h} fill={CATEGORIES.comment.color} fillOpacity={0.12} stroke={CATEGORIES.comment.color} strokeWidth={0.003} strokeDasharray="0.012 0.008" />}
        </svg>
        <FrameLabels pageData={pageData} quarter={quarter} edit={edit} taskVerdicts={taskVerdicts} focusKey={focusKey} ghosts={ghosts} />
        {loading && <div className="absolute inset-0 flex min-h-60 items-center justify-center bg-white"><Loader2 className="animate-spin text-slate-400"/></div>}
      </div>
    </div>
  )
}

function Shape({ mark, active, selected = false, aspect = 1 / 1.414, rectOverride = null, look = null, emphasis = null, onActivate, onBeginEdit }: {
  mark: Mark
  /**
   * §248. Рамка текущего задания — толще и заметнее, чужие приглушены: на
   * фото смотрят на одно задание. null — как было (экраны без текущего).
   */
  emphasis?: 'current' | 'dim' | null
  /** §226. Вид по вердикту задания; нет — цвет типа замечания, как раньше. */
  look?: FrameLook | null
  active: boolean
  selected?: boolean
  /** Отношение ширины страницы к высоте — нужно, чтобы ручки были квадратными. */
  aspect?: number
  /** Положение рамки прямо сейчас, пока её тянут (в объекте лежит ещё старое). */
  rectOverride?: Rect | null
  onActivate: () => void
  onBeginEdit?: (mode: 'move' | 'resize', handle: ResizeHandle | null, event: React.PointerEvent<SVGElement>) => void
}) {
  if (mark.type === 'region') {
    const category = categoryOf(mark.category)
    // §226. Рамка задания — цвет вердикта, заливки почти нет (её место — фото
    // под рамкой), «не сверено» пунктиром. Выделенная рамка пунктиром и так.
    const color = look?.color ?? category.color
    const lit = active || selected || emphasis === 'current'
    const fillOpacity = look ? (lit ? 0.14 : 0.04) : (lit ? 0.24 : 0.14)
    const dash = selected || look?.dashed ? '0.012 0.008' : undefined
    const rect = rectOverride ?? mark.rect
    const handleW = HANDLE_UNIT
    const handleH = HANDLE_UNIT * aspect
    // На узкой рамке серединные ручки слипаются с угловыми — тогда оставляем
    // только углы: восемь квадратиков на полоске в палец шириной не поймать.
    const showMidX = rect.w > handleW * 3.5
    const showMidY = rect.h > handleH * 3.5
    const handles: { handle: ResizeHandle; x: number; y: number }[] = [
      { handle: 'nw', x: rect.x, y: rect.y },
      { handle: 'ne', x: rect.x + rect.w, y: rect.y },
      { handle: 'se', x: rect.x + rect.w, y: rect.y + rect.h },
      { handle: 'sw', x: rect.x, y: rect.y + rect.h },
      ...(showMidX ? [
        { handle: 'n' as ResizeHandle, x: rect.x + rect.w / 2, y: rect.y },
        { handle: 's' as ResizeHandle, x: rect.x + rect.w / 2, y: rect.y + rect.h },
      ] : []),
      ...(showMidY ? [
        { handle: 'w' as ResizeHandle, x: rect.x, y: rect.y + rect.h / 2 },
        { handle: 'e' as ResizeHandle, x: rect.x + rect.w, y: rect.y + rect.h / 2 },
      ] : []),
    ]
    return <g opacity={emphasis === 'dim' && !active && !selected ? 0.45 : undefined}>
      <rect
        data-testid={`region-${mark.id}`}
        x={rect.x} y={rect.y} width={rect.w} height={rect.h}
        data-look={look?.verdict}
        data-emphasis={emphasis ?? undefined}
        data-dashed={look?.dashed ? 'true' : undefined}
        fill={color} fillOpacity={fillOpacity}
        stroke={color} strokeWidth={emphasis === 'current' ? 0.006 : active || selected ? 0.005 : 0.003}
        strokeDasharray={dash}
        className={cn('transition-opacity', selected ? 'cursor-move' : 'cursor-pointer')}
        onPointerEnter={onActivate}
        onPointerDown={event => {
          if (onBeginEdit) onBeginEdit('move', null, event)
          else { event.stopPropagation(); onActivate() }
        }}
      />
      {selected && handles.map(item => <rect
        key={item.handle}
        data-testid={`region-handle-${item.handle}`}
        x={item.x - handleW / 2} y={item.y - handleH / 2}
        width={handleW} height={handleH}
        fill="#ffffff" stroke={color} strokeWidth={1.5} vectorEffect="non-scaling-stroke"
        className={HANDLE_CURSOR[item.handle]}
        onPointerDown={event => onBeginEdit?.('resize', item.handle, event)}
      />)}
    </g>
  }
  if ('points' in mark) return <polyline points={mark.points.map(p => `${p.x},${p.y}`).join(' ')} fill="none" stroke={mark.color} strokeWidth={mark.width} strokeLinecap="round" strokeLinejoin="round" opacity={mark.type === 'highlight' ? .38 : 1}/>
  if (mark.type === 'stamp') return <text x={mark.x} y={mark.y} fill={mark.color} fontSize={mark.size} textAnchor="middle" dominantBaseline="middle" fontWeight="700">{mark.value}</text>
  return <text x={mark.x} y={mark.y} fill={mark.color} fontSize={mark.size} dominantBaseline="hanging">{mark.text}</text>
}

function CommentEditor({ draft, setDraft, onSave, onCancel, categories, taskNumbers = null, compact = false }: {
  draft: Draft
  setDraft: React.Dispatch<React.SetStateAction<Draft | null>>
  onSave: () => void
  onCancel: () => void
  /** §209. Из чего выбирать тип: три на экране проверки, пять в старых дверях. */
  categories: Category[]
  /**
   * §239. Номера заданий таблицы. Есть — у рамки маленький выбор «к заданию»:
   * ученик в разборе увидит замечание под этим заданием, а не в «Общих».
   * Пишется в то же поле `task`, что и «+ Заметка» (§209).
   */
  taskNumbers?: readonly string[] | null
  /**
   * §239. Плавающее окно над работой (экран проверки): всё в одну высоту
   * колонки — выбор задания в строке заголовка, три типа одним рядом, поле
   * ниже. Иначе на 1280×800 окно выше колонки, и его верх (с выбором задания)
   * уезжает под панель инструментов просмотра.
   */
  compact?: boolean
}) {
  const category = categoryOf(draft.category)
  const taskOptions = taskNumbers?.length
    ? (draft.task && !taskNumbers.includes(draft.task) ? [...taskNumbers, draft.task] : [...taskNumbers])
    : []
  const canSave = draft.category === 'praise' || draft.category === 'good' || draft.text.trim().length > 0
  const taskSelect = taskOptions.length > 0 ? (
    <label className="flex items-center gap-2 text-xs font-normal text-slate-500">
      <span className="shrink-0">к заданию</span>
      <select
        data-testid="comment-task-select"
        aria-label="К какому заданию замечание"
        value={draft.task ?? ''}
        onChange={event => {
          const value = event.target.value
          setDraft(current => current && { ...current, task: value || null })
        }}
        className="min-h-8 min-w-0 rounded-lg bg-slate-50 px-2 text-xs font-medium text-slate-800 ring-1 ring-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-500"
      >
        <option value="">—</option>
        {taskOptions.map(no => <option key={no} value={no}>№{no}</option>)}
      </select>
    </label>
  ) : null
  return <div data-testid="comment-editor" className="flex flex-1 min-h-0 flex-col" onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); onCancel() } }}>
    <div className={cn('flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain p-3', compact ? 'gap-2.5' : 'gap-3')}>
      <div>
        <div className={cn('flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-500', compact ? 'mb-2.5 min-h-8' : 'mb-1')}>
          <MessageSquare size={13} className="shrink-0 text-slate-400" />
          <span className="min-w-0 truncate">{draft.task ? `Замечание к заданию ${draft.task}` : 'Комментарий к области'}</span>
          {compact && taskSelect && <span className="ml-auto shrink-0 normal-case tracking-normal">{taskSelect}</span>}
        </div>
        {!compact && <div className="mb-3 text-xs text-slate-400">Выберите тип, затем напишите замечание.</div>}
        {!compact && taskSelect && <div className="mb-3">{taskSelect}</div>}
        <div className={cn('grid gap-2', compact && categories.length === 3 ? 'grid-cols-3' : 'grid-cols-2')}>
          {categories.map(value => {
            const item = categoryOf(value)
            return <button key={value} data-testid={`comment-category-${value}`} type="button" onClick={() => setDraft(current => current && { ...current, category: value })} className={cn('min-h-10 rounded-lg px-2 text-left text-xs font-medium transition-[transform,background-color,box-shadow] active:scale-[0.96]', draft.category === value ? `${item.bg} ring-2 ${item.ring}` : 'bg-slate-50 hover:bg-slate-100')}>
              <span className="mr-1 font-bold" style={{ color: item.color }}>{item.short}</span>{item.label}
            </button>
          })}
        </div>
      </div>
      {category.phrases.length > 0 && <div className="flex flex-wrap gap-2">
        {category.phrases.map(phrase => <button key={phrase} data-testid="comment-phrase-button" type="button" onClick={() => setDraft(current => current && { ...current, text: phrase })} className="rounded-lg bg-slate-100 px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-[transform,background-color] hover:bg-slate-200 active:scale-[0.96]">{phrase}</button>)}
      </div>}
      <textarea data-testid="comment-editor-text" autoFocus aria-label="Текст комментария" value={draft.text} onChange={event => setDraft(current => current && { ...current, text: event.target.value })} placeholder={draft.category === 'praise' ? 'Можно оставить пустым' : 'Введите комментарий'} className={cn('resize-none rounded-lg bg-slate-50 px-3 py-2 text-sm outline-none ring-1 ring-slate-200 transition-shadow focus:ring-2 focus:ring-blue-500', compact ? 'min-h-20' : 'min-h-28')}/>
    </div>
    <div className={cn('flex shrink-0 justify-end gap-2 border-t border-slate-100', compact ? 'px-3 py-2.5' : 'p-3')}>
      <button data-testid="comment-editor-cancel" type="button" onClick={onCancel} className="min-h-10 rounded-lg bg-slate-100 px-3 text-sm font-medium text-slate-700 transition-[transform,background-color] hover:bg-slate-200 active:scale-[0.96]">Отмена</button>
      <button data-testid="comment-editor-save" type="button" onClick={onSave} disabled={!canSave} className="min-h-10 rounded-lg bg-slate-900 px-3 text-sm font-medium text-white transition-[transform,background-color] hover:bg-slate-800 active:scale-[0.96] disabled:pointer-events-none disabled:opacity-40">Сохранить</button>
    </div>
  </div>
}

function CommentList({ regions, readOnly, activeId, onActivate, onHover, onDelete, onClearAll, clearDisabled }: {
  regions: RegionItem[]
  readOnly: boolean
  activeId: string | null
  /** Клик: перевести взгляд на рамку (и выделить её). */
  onActivate: (item: RegionItem) => void
  /**
   * §184. Наведение: ТОЛЬКО подсветить. Раньше здесь звался тот же обработчик,
   * что и на клике, — и документ уезжал под каждым комментарием, над которым
   * прошла мышь по дороге к нужному; заодно наведение выделяло рамку и
   * показывало ручки правки, хотя выделение задумано как действие клика.
   */
  onHover: (id: string) => void
  onDelete: (item: RegionItem) => void
  /** §156. «Очистить пометки» — все, чьи бы ни были, с подтверждением. Нет — кнопки нет. */
  onClearAll?: () => void
  /** Удалять нечего — кнопка неактивна, а не молча «успешно». */
  clearDisabled?: boolean
}) {
  /**
   * §199. Похвалы спрятаны по умолчанию: при проверке нужны ошибки, а
   * «Отлично!» на каждом верном задании оттесняло замечания вниз списка. Сами
   * находки `praise` никуда не деваются — они полезны ученику, речь только о
   * виде экрана проверки, поэтому переключателя нет в режиме чтения (там
   * список смотрит ученик).
   */
  const [showPraise, setShowPraise] = useState(false)
  const praiseCount = regions.filter(item => item.category === 'praise').length
  const hidePraise = !readOnly && !showPraise && praiseCount > 0
  const shown = hidePraise ? regions.filter(item => item.category !== 'praise') : regions

  const multiFile = new Set(shown.map(item => item.filePath)).size > 1
  return <div data-testid="comment-list" className="flex min-h-0 flex-1 flex-col">
    {/* §190. `shrink-0`: шапка списка — обычный флекс-элемент колонки, и там,
        где колонке не хватало высоты, её ужимало ниже собственного содержимого.
        Текст при этом никуда не девался, а наезжал на список под ней: на 390
        слово «Комментарии» срезало сверху, а «стрелками» ложилось на черту. */}
    <div className="flex min-h-14 shrink-0 items-center justify-between gap-2 border-b border-slate-200 px-3">
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2 text-sm font-semibold text-slate-800">
          <MessageSquare size={15} className="shrink-0 text-slate-400" />
          {/* Многоточие ставит тот, кто длинный (§183): на ряду-флексе
              `truncate` только режет по букве. */}
          <span className="truncate">Комментарии</span>
        </div>
        {readOnly
          ? <div className="mt-0.5 text-xs text-slate-400">Только просмотр</div>
          : (
            /*
              §207. Абзац про перетаскивание и стрелки ушёл под знак вопроса.
              Он верный, но читают его один раз, а висел он над списком всегда —
              и на узком экране съедал шесть строк из тех сорока пяти процентов
              высоты, ради которых список и открывают. Медиа-запрос, которым его
              прятали на телефоне, больше не нужен: свёрнутая подсказка занимает
              один значок на любом экране.
            */
            <HintNote
              label="Как работать с рамками"
              testId="reviewer-marks-hint"
              lines={[
                'Клик открывает место в работе. Рамку можно перетащить, растянуть за уголки или подвинуть стрелками.',
              ]}
            />
          )}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {!readOnly && onClearAll && (
          <button
            type="button"
            data-testid="clear-marks-button"
            onClick={onClearAll}
            disabled={clearDisabled}
            title="Удалить все пометки на работе: находки ИИ и рамки проверяющих"
            className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-slate-200 px-2 text-xs font-medium text-slate-600 transition-[transform,background-color,color] hover:border-red-200 hover:bg-red-50 hover:text-red-700 active:scale-[0.96] disabled:pointer-events-none disabled:opacity-40"
          >
            <Eraser size={13} />
            Очистить пометки
          </button>
        )}
        <div className="rounded-full bg-slate-100 px-2 py-1 text-xs font-medium tabular-nums text-slate-500">{shown.length}</div>
      </div>
    </div>
    {/* §199. Переключатель стоит отдельной строкой под шапкой, а не в ней:
        шапка списка и так тесная (§190 — там из-за нехватки ширины текст
        наезжал на черту), и третий элемент справа отнимал бы место у подсказки
        про перетаскивание. */}
    {!readOnly && praiseCount > 0 && <label
      data-testid="comment-list-praise-toggle"
      className="flex shrink-0 cursor-pointer items-center gap-2 border-b border-slate-100 px-3 py-1.5 text-xs text-slate-500"
    >
      <input
        type="checkbox"
        checked={showPraise}
        onChange={event => setShowPraise(event.target.checked)}
        aria-label="Показывать похвалы"
        className="h-3.5 w-3.5 shrink-0 accent-emerald-600"
      />
      <span className="min-w-0 truncate">Показывать похвалы</span>
      <span className="ml-auto shrink-0 tabular-nums text-slate-400">{praiseCount}</span>
    </label>}
    {shown.length ? <div className="min-h-0 flex-1 overflow-auto p-2">
      {shown.map(item => {
        const category = categoryOf(item.category)
        return <div data-testid="comment-list-item" key={item.id} onMouseEnter={() => onHover(item.id)} className={cn('group mb-2 rounded-xl p-2.5 ring-1 transition-[background-color,box-shadow,transform]', activeId === item.id ? `${category.bg} ${category.ring} ring-2 shadow-sm` : 'bg-white ring-slate-200 hover:bg-slate-50 hover:shadow-sm')}>
          <button type="button" onClick={() => onActivate(item)} className="block w-full text-left">
            <div className="mb-1 flex items-center gap-2 text-xs">
              <span className="rounded-full px-1.5 py-0.5 font-bold text-white" style={{ backgroundColor: category.color }}>{category.short}</span>
              <span className="font-medium text-slate-700">{category.label}</span>
              <span className="ml-auto rounded-full bg-slate-100 px-2 py-0.5 tabular-nums text-slate-500">стр. {item.globalPage}</span>
            </div>
            {multiFile && <div className="mb-1 text-[11px] text-slate-400">{item.fileLabel}, стр. {item.page}</div>}
            <div className="text-sm leading-5 text-slate-800">{item.text || '✓'}</div>
          </button>
          {!readOnly && <button type="button" aria-label="Удалить комментарий" title="Удалить комментарий" onClick={() => onDelete(item)} className="mt-2 flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 opacity-100 transition-[transform,background-color,color] hover:bg-red-50 hover:text-red-600 active:scale-[0.96] sm:opacity-0 sm:group-hover:opacity-100"><Trash2 size={15}/></button>}
        </div>
      })}
    </div> : <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-slate-100 text-slate-400">
        <MessageSquare size={18} />
      </div>
      {/* Список пуст, но пометки есть — значит все они похвалы и спрятаны
          переключателем. Сказать это словами обязательно: иначе «комментариев
          нет» прямо над числом «0» читается как потеря разбора. */}
      <div className="text-sm font-medium text-slate-600">{hidePraise ? 'Замечаний нет' : readOnly ? 'Комментариев пока нет' : 'Здесь появятся комментарии к работе'}</div>
      <div className="max-w-56 text-xs leading-5 text-slate-400">{hidePraise ? `Только похвалы: ${praiseCount}. Включите «Похвалы», чтобы увидеть их.` : readOnly ? 'Для этой попытки опубликованных комментариев не найдено.' : 'Выделите область на документе, чтобы привязать к ней комментарий.'}</div>
    </div>}
  </div>
}

/**
 * §156. Подтверждение «Очистить пометки». Удаление необратимо — это просьба
 * владельца, но именно поэтому подтверждение обязательно и с числом: текст
 * приходит готовым из clearMarksPrompt и называет, сколько находок ИИ и
 * рамок проверяющих исчезнет.
 */
function ClearMarksDialog({ text, busy, onConfirm, onCancel }: { text: string; busy: boolean; onConfirm: () => void; onCancel: () => void }) {
  return <div data-testid="clear-marks-dialog" data-review-keys="off" role="dialog" aria-modal="true" aria-labelledby="clear-marks-title" className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/40 p-4">
    <div className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl">
      <div className="flex items-start gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-red-50 text-red-600"><AlertCircle size={18} /></div>
        <div className="min-w-0">
          <div id="clear-marks-title" className="text-base font-semibold text-slate-900">Очистить пометки на работе?</div>
          <div data-testid="clear-marks-text" className="mt-1 text-sm leading-5 text-slate-600">{text}</div>
          <div className="mt-1 text-xs text-slate-400">Разбор ИИ — балл и текст — останется.</div>
        </div>
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <button data-testid="clear-marks-cancel" type="button" onClick={onCancel} disabled={busy} className="min-h-10 rounded-lg bg-slate-100 px-3 text-sm font-medium text-slate-700 transition-[transform,background-color] hover:bg-slate-200 active:scale-[0.96] disabled:opacity-50">Отмена</button>
        <button data-testid="clear-marks-confirm" type="button" onClick={onConfirm} disabled={busy} className="min-h-10 rounded-lg bg-red-600 px-3 text-sm font-medium text-white transition-[transform,background-color] hover:bg-red-700 active:scale-[0.96] disabled:opacity-50">{busy ? 'Удаляю…' : 'Удалить'}</button>
      </div>
    </div>
  </div>
}
