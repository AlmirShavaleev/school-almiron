import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { TopicHomeworkStudent } from '@/components/courseProgram/TopicHomeworkStudent'
import type {
  TopicHomeworkAttemptRow,
  TopicHomeworkAttemptStatus,
  TopicHomeworkFileRow,
  TopicHomeworkReviewRow,
  TopicHomeworkRow,
} from '@/lib/topicHomework'

const startAttempt = vi.fn()
const submitAttempt = vi.fn()
const uploadAttemptFiles = vi.fn()
const removeAttemptFile = vi.fn()
const reorderAttemptFiles = vi.fn()

let homework: TopicHomeworkRow | null = null
let files: TopicHomeworkFileRow[] = []
let attempts: TopicHomeworkAttemptRow[] = []
let attemptFiles: any[] = []
let reviews: TopicHomeworkReviewRow[] = []
let loading = false
let submissionRestriction = { loading: false, message: null as string | null, error: false }

vi.mock(import('@/lib/storage'), async (importOriginal) => ({
  ...await importOriginal(),
  getSignedFileUrl: vi.fn().mockResolvedValue('https://example.test/signed-homework-image'),
}))

vi.mock('@/hooks/useTopicHomework', () => ({
  useTopicHomework: () => ({
    homework, files, attempts, attemptFiles, reviews, loading, error: null,
    submissionRestriction, reload: vi.fn(),
    createHomework: vi.fn(), updateHomework: vi.fn(), uploadHomeworkFile: vi.fn(),
    startAttempt, uploadAttemptFiles, removeAttemptFile, reorderAttemptFiles, submitAttempt,
  }),
}))

const TOPIC = 'f0000000-0000-0000-0000-000000000001'

const hw = (): TopicHomeworkRow => ({
  id: 'hw1', topic_id: TOPIC, title: 'ДЗ по кинематике',
  instructions: 'Решите 5 задач', is_published: true, created_by: 'teacher',
  due_at: null, grade_scale: null,
  created_at: '', updated_at: '',
})

const attempt = (n: number, status: TopicHomeworkAttemptStatus): TopicHomeworkAttemptRow => ({
  id: 'att-' + n, homework_id: 'hw1', student_id: 'stu', attempt_number: n, status,
  submitted_at: status === 'draft' ? null : '2026-07-26T10:00:00Z',
  created_at: '2026-07-26T09:00:00Z', updated_at: '2026-07-26T10:00:00Z',
})

beforeEach(() => {
  homework = hw()
  files = []
  attempts = []
  attemptFiles = []
  reviews = []
  loading = false
  submissionRestriction = { loading: false, message: null, error: false }
  startAttempt.mockReset().mockResolvedValue('att-new')
  submitAttempt.mockReset().mockResolvedValue(undefined)
  uploadAttemptFiles.mockReset().mockResolvedValue([])
  removeAttemptFile.mockReset().mockResolvedValue(undefined)
  reorderAttemptFiles.mockReset().mockResolvedValue(undefined)
})

const renderStudent = () => render(<TopicHomeworkStudent topicId={TOPIC} />)

describe('ДЗ ученику — просмотр', () => {
  it('показывает название и инструкцию', () => {
    renderStudent()
    expect(screen.getByText('ДЗ по кинематике')).toBeInTheDocument()
    expect(screen.getByText('Решите 5 задач')).toBeInTheDocument()
  })

  it('даёт скачать PDF задания', () => {
    files = [{
      id: 'f1', homework_id: 'hw1', storage_path: `${TOPIC}/zadanie.pdf`,
      original_filename: 'zadanie.pdf', mime_type: 'application/pdf',
      size_bytes: 2048, position: 0, created_at: '',
    }]
    renderStudent()
    expect(screen.getByText('zadanie.pdf')).toBeInTheDocument()
    expect(screen.getByText('(2 КБ)')).toBeInTheDocument()
  })

  it('если ДЗ не пришло из БД — блок не рисуется вовсе', () => {
    homework = null
    const { container } = renderStudent()
    expect(container.firstChild).toBeNull()
  })
})

describe('ДЗ ученику — цикл сдачи', () => {
  it('в режиме ручной сдачи показывает сообщение и скрывает загрузку и отправку', () => {
    submissionRestriction = {
      loading: false,
      message: 'Выполненные задания необходимо передавать преподавателю лично для проверки. Сдача работ через Альмирон для вашего аккаунта временно недоступна.',
      error: false,
    }
    attempts = [attempt(1, 'draft')]

    renderStudent()

    expect(screen.getByTestId('hw-manual-submission-notice')).toHaveTextContent('Автоматическая сдача ЦДЗ отключена.')
    expect(screen.getByTestId('hw-manual-submission-notice')).toHaveTextContent('передавать преподавателю лично')
    expect(screen.queryByTestId('hw-attempt-file-input')).not.toBeInTheDocument()
    expect(screen.queryByTestId('hw-submit-attempt')).not.toBeInTheDocument()
    expect(screen.queryByText('Загрузить работу')).not.toBeInTheDocument()
    expect(startAttempt).not.toHaveBeenCalled()
  })

  it('без попыток предлагает загрузить работу', async () => {
    renderStudent()
    fireEvent.click(screen.getByText('Загрузить работу'))
    await waitFor(() => expect(startAttempt).toHaveBeenCalled())
  })

  it('в черновике можно приложить файл и отправить', async () => {
    attempts = [attempt(1, 'draft')]
    attemptFiles = [{ id: 'af1', attempt_id: 'att-1', storage_path: 'att-1/scan.jpg', file_name: 'scan.jpg', mime_type: null, size_bytes: null, position: 0, created_at: '' }]
    renderStudent()

    // §239. Черновик собирается здесь же, в «Историю попыток» он не попадает:
    // там только отправленные.
    expect(screen.getByTestId('hw-attempt-file-input')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Отправить на проверку'))
    await waitFor(() => expect(submitAttempt).toHaveBeenCalledWith('att-1'))
  })

  it('пустой черновик отправить нельзя — кнопка заблокирована', () => {
    attempts = [attempt(1, 'draft')]
    renderStudent()
    expect(screen.getByText('Отправить на проверку').closest('button')).toBeDisabled()
  })

  it('пикер принимает несколько файлов сразу — точный список форматов, не image/* (§173)', () => {
    attempts = [attempt(1, 'draft')]
    renderStudent()
    const input = screen.getByLabelText('Файлы работы') as HTMLInputElement
    expect(input.multiple).toBe(true)
    const accept = input.accept.split(',')
    expect(accept).not.toContain('image/*')
    expect(accept).toEqual(expect.arrayContaining(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf', '.jpg', '.pdf']))
  })

  it('выбор нескольких фото сразу уходит одним вызовом с индикатором загрузки', async () => {
    attempts = [attempt(1, 'draft')]
    let resolveUpload: (v: unknown) => void = () => {}
    uploadAttemptFiles.mockImplementation(
      () => new Promise(resolve => { resolveUpload = resolve }),
    )
    renderStudent()

    const photo1 = new File(['a'], 'photo1.jpg', { type: 'image/jpeg' })
    const photo2 = new File(['b'], 'photo2.jpg', { type: 'image/jpeg' })
    fireEvent.change(screen.getByLabelText('Файлы работы'), { target: { files: [photo1, photo2] } })

    await waitFor(() =>
      expect(uploadAttemptFiles).toHaveBeenCalledWith('att-1', [photo1, photo2], expect.any(Function)),
    )
    // Индикатор загрузки: имя каждого файла + кнопка «Отправить» заблокирована,
    // пока сдача не завершена — иначе можно нажать «Отправить» на середине загрузки.
    expect(screen.getByText('photo1.jpg')).toBeInTheDocument()
    expect(screen.getByText('photo2.jpg')).toBeInTheDocument()
    expect(screen.getByText('Загрузка…')).toBeInTheDocument()
    expect(screen.getByText('Отправить на проверку').closest('button')).toBeDisabled()

    resolveUpload([])
    await waitFor(() => expect(screen.queryByText('Загрузка…')).not.toBeInTheDocument())
  })

  it('после отправки показывает «Отправлено» и ждёт проверки', () => {
    attempts = [attempt(1, 'submitted')]
    renderStudent()
    expect(screen.getAllByText('Отправлено').length).toBeGreaterThan(0)
    expect(screen.getByText(/ждёт проверки/)).toBeInTheDocument()
    expect(screen.queryByText('Отправить на проверку')).not.toBeInTheDocument()
  })

  it('после возврата предлагает сдать заново и показывает комментарий', async () => {
    attempts = [attempt(1, 'returned_for_revision')]
    reviews = [{
      id: 'r1', attempt_id: 'att-1', reviewer_id: 'teacher',
      decision: 'returned_for_revision', comment: 'Задача 3 решена неверно',
      score: null,
      created_at: '2026-07-26T11:00:00Z',
    }]
    renderStudent()

    // §239. Пересдача — в итоге разбора, это тот же поток новой попытки.
    expect(screen.getByTestId('attempt-feedback')).toHaveAttribute('data-state', 'returned')
    expect(screen.getByText(/На доработке/)).toBeInTheDocument()
    expect(screen.getByText('Задача 3 решена неверно')).toBeInTheDocument()
    expect(screen.queryByTestId('hw-start-attempt')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('Исправить и сдать заново'))
    await waitFor(() => expect(startAttempt).toHaveBeenCalled())
  })

  it('после принятия кнопки новой сдачи нет', () => {
    attempts = [attempt(1, 'returned_for_revision'), attempt(2, 'accepted')]
    renderStudent()

    expect(screen.getAllByText('Принято').length).toBeGreaterThan(0)
    expect(screen.queryByText('Сдать заново')).not.toBeInTheDocument()
    expect(screen.queryByText('Загрузить работу')).not.toBeInTheDocument()
  })

  it('пока есть незавершённая попытка, второй сдачи не предлагает', () => {
    attempts = [attempt(1, 'submitted')]
    renderStudent()
    expect(screen.queryByText('Сдать заново')).not.toBeInTheDocument()
  })
})

describe('ДЗ ученику — история попыток', () => {
  it('показывает все попытки от новой к старой', () => {
    attempts = [attempt(1, 'returned_for_revision'), attempt(2, 'accepted')]
    renderStudent()

    const items = screen.getAllByText(/Попытка №\d/).map(el => el.textContent)
    expect(items[0]).toBe('Попытка №2')
    expect(items[items.length - 1]).toBe('Попытка №1')
  })

  it('история не теряется после пересдачи', () => {
    attempts = [attempt(1, 'returned_for_revision'), attempt(2, 'draft')]
    renderStudent()
    // §239. Пока новая попытка собирается, разбор возвращённой остаётся на
    // экране — по нему и исправляют; кнопки второй пересдачи в нём нет.
    expect(screen.getByTestId('attempt-feedback')).toBeInTheDocument()
    expect(screen.getAllByText(/Попытка №1/).length).toBeGreaterThan(0)
    expect(screen.queryByTestId('hw-resubmit')).not.toBeInTheDocument()
    expect(screen.getByText(/Новая попытка уже начата/)).toBeInTheDocument()
  })
})

describe('ДЗ ученику — способы приложить работу', () => {
  beforeEach(() => {
    attempts = [attempt(1, 'draft')]
  })

  it('показывает зону перетаскивания и подсказку про Ctrl+V', () => {
    // Владелец: «модалка загрузки ДЗ у ученика очень неудобно сделана».
    // Скриншот уже лежит в буфере — сохранять его файлом ради загрузки лишнее.
    renderStudent()
    expect(screen.getByTestId('hw-dropzone')).toBeInTheDocument()
    expect(screen.getByText(/Ctrl\+V/)).toBeInTheDocument()
  })

  it('принимает файлы перетаскиванием', async () => {
    renderStudent()
    const photo = new File(['x'], 'фото.png', { type: 'image/png' })

    fireEvent.drop(screen.getByTestId('hw-dropzone'), { dataTransfer: { files: [photo] } })

    await waitFor(() =>
      expect(uploadAttemptFiles).toHaveBeenCalledWith('att-1', [photo], expect.any(Function)))
  })

  it('принимает скриншот из буфера и даёт ему понятное имя', async () => {
    renderStudent()
    const shot = new File(['x'], 'image.png', { type: 'image/png' })

    fireEvent.paste(document, { clipboardData: { files: [shot] } })

    await waitFor(() => expect(uploadAttemptFiles).toHaveBeenCalled())
    const sent = uploadAttemptFiles.mock.calls[0][1] as File[]
    expect(sent[0].name).toBe('Снимок экрана 1.png')
  })

  it('неподходящий файл отклоняет с понятным сообщением и не грузит', async () => {
    renderStudent()

    fireEvent.drop(screen.getByTestId('hw-dropzone'), {
      dataTransfer: { files: [new File(['x'], 'архив.zip', { type: 'application/zip' })] },
    })

    expect(await screen.findByText(/\(\.zip\) не откроется у преподавателя/)).toBeInTheDocument()
    expect(uploadAttemptFiles).not.toHaveBeenCalled()
  })

  it('вставку в поле ввода не перехватывает — там печатают текст', () => {
    renderStudent()
    const field = document.createElement('textarea')
    document.body.appendChild(field)

    fireEvent.paste(field, {
      clipboardData: { files: [new File(['x'], 'image.png', { type: 'image/png' })] },
    })

    expect(uploadAttemptFiles).not.toHaveBeenCalled()
    field.remove()
  })
})

/**
 * Порядок страниц (§113).
 *
 * До этой правки под кнопкой отправки было написано «порядок можно менять
 * перетаскиванием», а обработчиков перетаскивания не существовало ни одного.
 * Тесты держат оба способа и, главное, номера страниц: они и есть
 * подтверждение, что перестановка случилась.
 */
describe('ДЗ ученику — порядок страниц', () => {
  const page = (n: number) => ({
    id: `af${n}`, attempt_id: 'att-1', storage_path: `att-1/page-${n}.jpg`,
    file_name: `page-${n}.jpg`, mime_type: 'image/jpeg', size_bytes: 10,
    position: n - 1, created_at: '',
  })

  beforeEach(() => {
    attempts = [attempt(1, 'draft')]
    attemptFiles = [page(1), page(2), page(3)]
  })

  /** Прямоугольники в jsdom нулевые — расставляем плитки в ряд руками. */
  function layOutThumbs() {
    for (const el of screen.getAllByTestId('hw-page-thumb')) {
      const index = Number((el as HTMLElement).dataset.pageIndex)
      ;(el as HTMLElement).getBoundingClientRect = () => ({
        left: index * 100, right: index * 100 + 80, top: 0, bottom: 112,
        width: 80, height: 112, x: index * 100, y: 0, toJSON: () => ({}),
      }) as DOMRect
    }
  }

  it('стрелки — настоящие кнопки с понятной подписью', () => {
    renderStudent()

    expect(screen.getByLabelText('Сдвинуть страницу 2 влево').tagName).toBe('BUTTON')
    expect(screen.getByLabelText('Сдвинуть страницу 2 вправо').tagName).toBe('BUTTON')
    // У крайних двигать некуда — кнопка есть, но заблокирована.
    expect(screen.getByLabelText('Сдвинуть страницу 1 влево')).toBeDisabled()
    expect(screen.getByLabelText('Сдвинуть страницу 3 вправо')).toBeDisabled()
  })

  it('стрелка влево переставляет страницу и отдаёт новый порядок', async () => {
    renderStudent()

    fireEvent.click(screen.getByLabelText('Сдвинуть страницу 2 влево'))

    await waitFor(() => expect(reorderAttemptFiles).toHaveBeenCalledWith('att-1', ['af2', 'af1', 'af3']))
  })

  it('стрелка вправо двигает в другую сторону', async () => {
    renderStudent()

    fireEvent.click(screen.getByLabelText('Сдвинуть страницу 1 вправо'))

    await waitFor(() => expect(reorderAttemptFiles).toHaveBeenCalledWith('att-1', ['af2', 'af1', 'af3']))
  })

  it('перетаскивание пальцем за ручку меняет порядок и номера сразу', async () => {
    renderStudent()
    layOutThumbs()

    const handles = screen.getAllByTestId('hw-page-handle')
    // Тянем третью страницу на место первой.
    fireEvent.pointerDown(handles[2], { pointerId: 1, pointerType: 'touch', clientX: 200, clientY: 50 })
    fireEvent.pointerMove(screen.getAllByTestId('hw-page-thumb')[2], {
      pointerId: 1, pointerType: 'touch', clientX: 10, clientY: 50,
    })

    // Ещё до отпускания видно будущий порядок: страницы переставлены, а
    // номера пересчитаны по новому месту — это и есть подтверждение.
    const thumbs = screen.getAllByTestId('hw-page-thumb') as HTMLElement[]
    expect(thumbs.map(el => el.dataset.fileId)).toEqual(['af3', 'af1', 'af2'])
    expect(thumbs.map(el => el.dataset.pageNumber)).toEqual(['1', '2', '3'])

    fireEvent.pointerUp(screen.getAllByTestId('hw-page-thumb')[0], {
      pointerId: 1, pointerType: 'touch', clientX: 10, clientY: 50,
    })

    await waitFor(() => expect(reorderAttemptFiles).toHaveBeenCalledWith('att-1', ['af3', 'af1', 'af2']))
  })

  it('мышью тянется вся плитка, а не только ручка', async () => {
    renderStudent()
    layOutThumbs()

    const thumbs = screen.getAllByTestId('hw-page-thumb')
    fireEvent.pointerDown(thumbs[0], { pointerId: 2, pointerType: 'mouse', clientX: 10, clientY: 50 })
    fireEvent.pointerMove(thumbs[0], { pointerId: 2, pointerType: 'mouse', clientX: 210, clientY: 50 })
    fireEvent.pointerUp(thumbs[0], { pointerId: 2, pointerType: 'mouse', clientX: 210, clientY: 50 })

    await waitFor(() => expect(reorderAttemptFiles).toHaveBeenCalledWith('att-1', ['af2', 'af3', 'af1']))
  })

  it('касание плитки мимо ручки прокрутку не отнимает — перетаскивание не начинается', () => {
    renderStudent()
    layOutThumbs()

    const thumbs = screen.getAllByTestId('hw-page-thumb')
    fireEvent.pointerDown(thumbs[0], { pointerId: 3, pointerType: 'touch', clientX: 10, clientY: 50 })
    fireEvent.pointerMove(thumbs[0], { pointerId: 3, pointerType: 'touch', clientX: 210, clientY: 50 })
    fireEvent.pointerUp(thumbs[0], { pointerId: 3, pointerType: 'touch', clientX: 210, clientY: 50 })

    expect(reorderAttemptFiles).not.toHaveBeenCalled()
  })

  it('крестик удаления перетаскивание не запускает', () => {
    renderStudent()
    layOutThumbs()

    fireEvent.pointerDown(screen.getByLabelText('Убрать страницу 1'), {
      pointerId: 4, pointerType: 'mouse', clientX: 10, clientY: 10,
    })
    fireEvent.pointerMove(screen.getAllByTestId('hw-page-thumb')[0], {
      pointerId: 4, pointerType: 'mouse', clientX: 210, clientY: 50,
    })
    fireEvent.pointerUp(screen.getAllByTestId('hw-page-thumb')[0], {
      pointerId: 4, pointerType: 'mouse', clientX: 210, clientY: 50,
    })

    expect(reorderAttemptFiles).not.toHaveBeenCalled()
  })

  it('ошибку записи показывает человеку, а не откатывает молча', async () => {
    reorderAttemptFiles.mockRejectedValue(new Error('Не удалось сохранить порядок страниц'))
    renderStudent()

    fireEvent.click(screen.getByLabelText('Сдвинуть страницу 2 влево'))

    expect(await screen.findByText('Не удалось сохранить порядок страниц')).toBeInTheDocument()
  })

  it('подпись обещает ровно то, что экран умеет', () => {
    renderStudent()
    expect(screen.getByText(/порядок меняется стрелками ← → или перетаскиванием/)).toBeInTheDocument()
  })

  it('на одной странице переставлять нечего — обещания нет', () => {
    attemptFiles = [page(1)]
    renderStudent()
    expect(screen.queryByText(/порядок меняется/)).not.toBeInTheDocument()
  })
})

/**
 * §159. Мобильный пакет 2: сдача ДЗ с телефона.
 *
 * «Телефон» определяется по вводу (`pointer: coarse`), не по ширине окна —
 * jsdom по умолчанию отдаёт `matches: false` для любого `matchMedia`, и это
 * ровно то, на чём держались все тесты выше: они ничего не мокали и остались
 * зелёными без единой правки — coarse-ветка для них просто не существует.
 */
function mockCoarsePointer(matches: boolean) {
  const listeners = new Set<(e: MediaQueryListEvent) => void>()
  const mql = {
    matches,
    media: '(pointer: coarse)',
    addEventListener: (_: string, fn: any) => listeners.add(fn),
    removeEventListener: (_: string, fn: any) => listeners.delete(fn),
    addListener: (fn: any) => listeners.add(fn),
    removeListener: (fn: any) => listeners.delete(fn),
    dispatchEvent: () => true,
    onchange: null,
  }
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue(mql))
  return mql
}

describe('ДЗ ученику — мобильный экран (§159)', () => {
  const page = (n: number) => ({
    id: `af${n}`, attempt_id: 'att-1', storage_path: `att-1/page-${n}.jpg`,
    file_name: `page-${n}.jpg`, mime_type: 'image/jpeg', size_bytes: 10,
    position: n - 1, created_at: '',
  })

  beforeEach(() => {
    attempts = [attempt(1, 'draft')]
    mockCoarsePointer(true)
  })

  it('вместо дропзоны — две кнопки, обещаний про перетаскивание и Ctrl+V нет', () => {
    renderStudent()
    expect(screen.getByTestId('hw-camera-button')).toBeInTheDocument()
    expect(screen.getByTestId('hw-gallery-button')).toBeInTheDocument()
    expect(screen.queryByTestId('hw-dropzone')).not.toBeInTheDocument()
    expect(screen.queryByText(/Ctrl\+V/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Перетащите/)).not.toBeInTheDocument()
  })

  it('кнопка «Снять фото» — прямой вход в камеру устройства', () => {
    renderStudent()
    const input = screen.getByLabelText('Снять фото страницы') as HTMLInputElement
    expect(input.type).toBe('file')
    expect(input.accept).toBe('image/*')
    expect(input.getAttribute('capture')).toBe('environment')
  })

  it('на десктопе (fine pointer) кнопок камеры нет — дропзона как раньше', () => {
    mockCoarsePointer(false)
    renderStudent()
    expect(screen.queryByTestId('hw-camera-button')).not.toBeInTheDocument()
    expect(screen.getByTestId('hw-dropzone')).toBeInTheDocument()
  })

  it('ручка перетаскивания скрыта, стрелки — 44px, подпись без «перетаскиванием»', () => {
    attemptFiles = [page(1), page(2)]
    renderStudent()

    // Ручка есть в разметке (номер страницы виден), но не интерактивна —
    // pointerdown по ней ничего не запускает.
    fireEvent.pointerDown(screen.getAllByTestId('hw-page-handle')[0], {
      pointerId: 9, pointerType: 'touch', clientX: 10, clientY: 10,
    })
    fireEvent.pointerMove(screen.getAllByTestId('hw-page-thumb')[0], {
      pointerId: 9, pointerType: 'touch', clientX: 300, clientY: 10,
    })
    fireEvent.pointerUp(screen.getAllByTestId('hw-page-thumb')[0], {
      pointerId: 9, pointerType: 'touch', clientX: 300, clientY: 10,
    })
    expect(reorderAttemptFiles).not.toHaveBeenCalled()

    const left = screen.getAllByLabelText(/Сдвинуть страницу \d влево/)[0]
    expect(left.className).toMatch(/h-11 w-11/)
    const del = screen.getAllByLabelText(/Убрать страницу \d/)[0]
    expect(del.className).toMatch(/h-11 w-11/)

    expect(screen.getByText(/порядок меняется стрелками ← →/)).toBeInTheDocument()
    expect(screen.queryByText(/или перетаскиванием/)).not.toBeInTheDocument()
  })

  it('кнопка «Отправить на проверку» — на всю ширину', () => {
    attemptFiles = [page(1)]
    renderStudent()
    expect(screen.getByText('Отправить на проверку').closest('button')?.className).toMatch(/w-full/)
  })

  it('HEIC с айфона не отклоняется — уходит на загрузку как есть', async () => {
    renderStudent()
    const heic = new File(['x'], 'IMG_0001.heic', { type: 'image/heic' })
    fireEvent.change(screen.getByLabelText('Выбрать файлы работы'), { target: { files: [heic] } })

    await waitFor(() => expect(uploadAttemptFiles).toHaveBeenCalledWith('att-1', [heic], expect.any(Function)))
    expect(screen.queryByTestId('hw-rejected-files')).not.toBeInTheDocument()
  })

  /**
   * Главный сценарий задачи: съёмка тетради постранично. Камера — вход
   * одноразовый по природе (одно фото на нажатие), поэтому второе нажатие
   * обязано ДОПИСАТЬ страницу в конец, а не заменить первую — и кнопка
   * съёмки обязана остаться на месте (её узел в DOM идёт ПЕРЕД сеткой
   * миниатюр, а не после: миниатюры растут вниз под ней, кнопке некуда
   * «уехать» при появлении новых страниц).
   */
  it('снял — снял ещё раз: вторая страница дописывается, кнопка не двигается', async () => {
    const { rerender } = renderStudent()
    const cameraInput = () => screen.getByLabelText('Снять фото страницы') as HTMLInputElement

    const shot1 = new File(['1'], 'photo1.jpg', { type: 'image/jpeg' })
    fireEvent.change(cameraInput(), { target: { files: [shot1] } })
    await waitFor(() => expect(uploadAttemptFiles).toHaveBeenCalledTimes(1))
    expect(uploadAttemptFiles).toHaveBeenNthCalledWith(1, 'att-1', [shot1], expect.any(Function))

    // Сервер вернул первую страницу — перерисовываем с ней, как в жизни.
    attemptFiles = [page(1)]
    rerender(<TopicHomeworkStudent topicId={TOPIC} />)

    // Кнопка съёмки видна и стоит ПЕРЕД сеткой — не съехала вниз за страницей.
    const order = Array.from(document.querySelectorAll('[data-testid="hw-camera-button"], [data-testid="hw-page-grid"]'))
      .map(el => el.getAttribute('data-testid'))
    expect(order).toEqual(['hw-camera-button', 'hw-page-grid'])
    expect(screen.getAllByTestId('hw-page-thumb')).toHaveLength(1)

    const shot2 = new File(['2'], 'photo2.jpg', { type: 'image/jpeg' })
    fireEvent.change(cameraInput(), { target: { files: [shot2] } })
    await waitFor(() => expect(uploadAttemptFiles).toHaveBeenCalledTimes(2))
    // Второй вызов несёт ТОЛЬКО новый снимок — дописывание, а не пересборка
    // всего списка заново (иначе первая страница ушла бы вторым вызовом ещё раз).
    expect(uploadAttemptFiles).toHaveBeenNthCalledWith(2, 'att-1', [shot2], expect.any(Function))

    attemptFiles = [page(1), page(2)]
    rerender(<TopicHomeworkStudent topicId={TOPIC} />)

    expect(screen.getAllByTestId('hw-page-thumb')).toHaveLength(2)
    expect(screen.getByTestId('hw-camera-button')).toBeInTheDocument()
  })
})

/**
 * §173. Файлы, которые платформа не покажет, не принимаются.
 *
 * Ученик сдал восемь `.dng` (Apple ProRAW) через `image/*` — форма приняла
 * молча, у преподавателя пусто. Гейт по формату стоит в `uploadPicked` ДО
 * вызова хука (а значит, до сжатия и до Storage): отклонённый файл не
 * считается «выбранным», остальная пачка грузится, а рядом с объяснением —
 * «Сфотографировать», тот же вход в камеру, что у кнопки «Снять фото».
 */
describe('ДЗ ученику — файлы не того формата (§173)', () => {
  const RAW_HINT = /Выключи RAW в камере \(Настройки → Камера → Форматы\) или сфотографируй заново/

  beforeEach(() => {
    attempts = [attempt(1, 'draft')]
  })

  it('DNG по MIME из галереи: объяснение про RAW, в загрузку не уходит', async () => {
    mockCoarsePointer(true)
    renderStudent()
    const dng = new File(['raw'], 'IMG_0001.DNG', { type: 'image/x-adobe-dng' })
    fireEvent.change(screen.getByLabelText('Выбрать файлы работы'), { target: { files: [dng] } })

    const box = await screen.findByTestId('hw-rejected-files')
    expect(box).toHaveTextContent('Этот формат (.dng) не откроется у преподавателя.')
    expect(box).toHaveTextContent(RAW_HINT)
    expect(box).toHaveTextContent('IMG_0001.DNG')
    // Не «выбран»: ни вызова загрузки, ни строки прогресса, ни «Загрузка…».
    expect(uploadAttemptFiles).not.toHaveBeenCalled()
    expect(screen.queryByText('Загрузка…')).not.toBeInTheDocument()
    // Кнопка отправки остаётся заблокированной: страниц по-прежнему нет.
    expect(screen.getByText('Отправить на проверку').closest('button')).toBeDisabled()
  })

  it('DNG при пустом MIME (по расширению) — тот же отказ на десктопной дропзоне', async () => {
    mockCoarsePointer(false)
    renderStudent()
    const dng = new File(['raw'], 'IMG_0002.dng', { type: '' })
    fireEvent.drop(screen.getByTestId('hw-dropzone'), { dataTransfer: { files: [dng] } })

    const box = await screen.findByTestId('hw-rejected-files')
    expect(box).toHaveTextContent('Этот формат (.dng) не откроется у преподавателя.')
    expect(uploadAttemptFiles).not.toHaveBeenCalled()
  })

  it('пачка «два JPG + один DNG»: два загружены, один отклонён с объяснением', async () => {
    mockCoarsePointer(true)
    renderStudent()
    const a = new File(['a'], 'IMG_0010.jpg', { type: 'image/jpeg' })
    const dng = new File(['raw'], 'IMG_0011.dng', { type: 'image/x-adobe-dng' })
    const b = new File(['b'], 'IMG_0012.jpg', { type: 'image/jpeg' })
    fireEvent.change(screen.getByLabelText('Выбрать файлы работы'), { target: { files: [a, dng, b] } })

    await waitFor(() => expect(uploadAttemptFiles).toHaveBeenCalledTimes(1))
    expect(uploadAttemptFiles).toHaveBeenCalledWith('att-1', [a, b], expect.any(Function))
    const box = await screen.findByTestId('hw-rejected-files')
    expect(box).toHaveTextContent(RAW_HINT)
    expect(box).toHaveTextContent('Не приложено: IMG_0011.dng')
    expect(box).not.toHaveTextContent('IMG_0010.jpg')
  })

  it('восемь DNG — одно объяснение, а не восемь', async () => {
    mockCoarsePointer(true)
    renderStudent()
    const files = Array.from({ length: 8 }, (_, i) => new File(['raw'], `IMG_${i}.dng`, { type: 'image/x-adobe-dng' }))
    fireEvent.change(screen.getByLabelText('Выбрать файлы работы'), { target: { files } })

    await screen.findByTestId('hw-rejected-files')
    expect(screen.getAllByText(/Этот формат \(\.dng\) не откроется/)).toHaveLength(1)
    expect(uploadAttemptFiles).not.toHaveBeenCalled()
  })

  it('JPG / PNG / WebP / HEIC / PDF — путь как раньше, объяснения нет', async () => {
    mockCoarsePointer(true)
    renderStudent()
    const ok = [
      new File(['1'], 'a.jpg', { type: 'image/jpeg' }),
      new File(['2'], 'b.png', { type: 'image/png' }),
      new File(['3'], 'c.webp', { type: 'image/webp' }),
      new File(['4'], 'd.heic', { type: 'image/heic' }),
      new File(['5'], 'e.pdf', { type: 'application/pdf' }),
    ]
    fireEvent.change(screen.getByLabelText('Выбрать файлы работы'), { target: { files: ok } })

    await waitFor(() => expect(uploadAttemptFiles).toHaveBeenCalledWith('att-1', ok, expect.any(Function)))
    expect(screen.queryByTestId('hw-rejected-files')).not.toBeInTheDocument()
  })

  it('«Сфотографировать» рядом с объяснением — вход в камеру, снимок дописывается как обычно', async () => {
    mockCoarsePointer(true)
    renderStudent()
    fireEvent.change(screen.getByLabelText('Выбрать файлы работы'), {
      target: { files: [new File(['raw'], 'IMG_0001.dng', { type: 'image/x-adobe-dng' })] },
    })
    await screen.findByTestId('hw-rejected-files')

    const retake = screen.getByLabelText('Сфотографировать заново') as HTMLInputElement
    expect(retake.type).toBe('file')
    expect(retake.accept).toBe('image/*')
    expect(retake.getAttribute('capture')).toBe('environment')
    // Те же атрибуты, что у «Снять фото» — это один и тот же вход в камеру.
    const camera = screen.getByLabelText('Снять фото страницы') as HTMLInputElement
    expect([retake.accept, retake.getAttribute('capture')]).toEqual([camera.accept, camera.getAttribute('capture')])

    const shot = new File(['jpg'], 'IMG_0002.jpg', { type: 'image/jpeg' })
    fireEvent.change(retake, { target: { files: [shot] } })
    await waitFor(() => expect(uploadAttemptFiles).toHaveBeenCalledWith('att-1', [shot], expect.any(Function)))
    // Удачный снимок закрывает объяснение — оно было про прошлый выбор.
    await waitFor(() => expect(screen.queryByTestId('hw-rejected-files')).not.toBeInTheDocument())
  })

  it('на десктопе (fine pointer) «Сфотографировать» тоже есть — там кнопки камеры нет', async () => {
    mockCoarsePointer(false)
    renderStudent()
    fireEvent.drop(screen.getByTestId('hw-dropzone'), {
      dataTransfer: { files: [new File(['raw'], 'IMG_0001.dng', { type: 'image/x-adobe-dng' })] },
    })
    await screen.findByTestId('hw-rejected-files')
    expect(screen.getByLabelText('Сфотографировать заново')).toBeInTheDocument()
    expect(screen.queryByTestId('hw-camera-button')).not.toBeInTheDocument()
  })
})

describe('Домашнее задание с фото по номерам', () => {
  it('показывает условие выбранного номера и три способа приложить решение под условием на странице', () => {
    homework = { ...hw(), photo_task_numbers: ['14.1', '14.2'] }
    render(<TopicHomeworkStudent topicId={TOPIC} worksheetMaterials={[
      { id: 'm1', kind: 'text', title: 'Задание №14.1', content: 'Условие первого номера', position: 0, isVisible: true, section: 'worksheet_homework' },
      { id: 'm2', kind: 'text', title: 'Задание №14.2', content: 'Условие второго номера', position: 1, isVisible: true, section: 'worksheet_homework' },
      { id: 'm3', kind: 'text', title: '№14.3', content: 'Остальное условие', position: 2, isVisible: true, section: 'worksheet_homework' },
    ]} />)

    const first = within(screen.getByRole('article', { name: 'Задание №14.1' }))
    expect(first.getByText('Условие первого номера')).toHaveClass('text-lg', 'sm:text-xl')
    expect(first.getByLabelText('Прикрепить PDF для задания №14.1')).toHaveAttribute('accept', 'application/pdf,.pdf')
    expect(first.getByLabelText('Прикрепить фото для задания №14.1')).toHaveAttribute('multiple')
    expect(first.getByLabelText('Сфотографировать решение для задания №14.1')).toHaveAttribute('capture', 'environment')
    expect(screen.getByText('Остальное условие')).toBeInTheDocument()

    const secondButton = screen.getByRole('button', { name: 'Задание №14.2' })
    fireEvent.click(secondButton)
    expect(secondButton).toHaveAttribute('aria-current', 'step')
    const second = within(screen.getByRole('article', { name: 'Задание №14.2' }))
    expect(second.getByText('Условие второго номера')).toBeInTheDocument()
    expect(second.getByLabelText('Прикрепить фото для задания №14.2')).toBeInTheDocument()
    expect(screen.queryByText('Условие первого номера')).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Назад' }))
    expect(screen.getByRole('article', { name: 'Задание №14.1' })).toBeInTheDocument()
  })

  it('сохраняет первое фото в новом черновике и ждёт явной сдачи', async () => {
    homework = { ...hw(), photo_task_numbers: ['2', '4'] }
    const onSubmitted = vi.fn()
    const { rerender } = render(<TopicHomeworkStudent topicId={TOPIC} onSubmitted={onSubmitted} />)
    const submit = screen.getByRole('button', { name: 'Сдать работу' })
    expect(submit).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: 'Задание №2' }))
    const photo = new File(['solution'], 'solution.jpg', { type: 'image/jpeg' })
    fireEvent.change(screen.getByLabelText('Прикрепить фото для задания №2'), {
      target: { files: [photo] },
    })
    await waitFor(() => expect(uploadAttemptFiles).toHaveBeenCalledWith('att-new', [photo], expect.any(Function), '2'))
    expect(startAttempt).toHaveBeenCalledWith(false)
    expect(submitAttempt).not.toHaveBeenCalled()

    expect(onSubmitted).not.toHaveBeenCalled()

    // Данные, возвращённые сервером при повторном входе в урок.
    attempts = [{ ...attempt(1, 'draft'), photo_task_numbers: ['2', '4'] }]
    attemptFiles = [{
      id: 'photo-2', attempt_id: 'att-1', storage_path: 'att-1/solution.jpg', file_name: 'solution.jpg',
      mime_type: 'image/jpeg', photo_task_number: '2', size_bytes: 8, position: 0, created_at: '',
    }]
    rerender(<TopicHomeworkStudent topicId={TOPIC} onSubmitted={onSubmitted} />)
    expect(screen.getByText('1 из 2 номеров')).toBeInTheDocument()
    expect(screen.getByRole('article', { name: 'Задание №2' })).toBeInTheDocument()
    fireEvent.click(submit)
    expect(screen.getByRole('dialog')).toHaveTextContent('Без решения: 1 задание из 2.')
    fireEvent.click(screen.getByRole('button', { name: 'Продолжить решать' }))
    expect(submitAttempt).not.toHaveBeenCalled()

    attemptFiles = [...attemptFiles, { ...attemptFiles[0], id: 'photo-4', photo_task_number: '4', position: 1 }]
    rerender(<TopicHomeworkStudent topicId={TOPIC} onSubmitted={onSubmitted} />)
    expect(submit).toBeEnabled()
    fireEvent.click(submit)
    await waitFor(() => expect(submitAttempt).toHaveBeenCalledExactlyOnceWith('att-1', false))
    expect(onSubmitted).toHaveBeenCalledTimes(1)

    attempts = [{ ...attempts[0], status: 'submitted' }]
    rerender(<TopicHomeworkStudent topicId={TOPIC} />)
    expect(screen.getByText('Работа сдана')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Задание №2, решение приложено' }))
    expect(screen.getByRole('article', { name: 'Задание №2' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Прикрепить фото для задания №2')).not.toBeInTheDocument()
  })

  it('отправляет неполную работу только после подтверждения', async () => {
    homework = { ...hw(), photo_task_numbers: ['2', '4'] }
    const { rerender } = renderStudent()
    fireEvent.click(screen.getByRole('button', { name: 'Сдать работу' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('Без решения: 2 задания из 2.')
    expect(submitAttempt).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Всё равно сдать' }))
    await waitFor(() => expect(submitAttempt).toHaveBeenCalledExactlyOnceWith('att-new', true))

    attempts = [{ ...attempt(1, 'submitted'), photo_task_numbers: ['2', '4'] }]
    rerender(<TopicHomeworkStudent topicId={TOPIC} />)
    fireEvent.click(screen.getByRole('button', { name: 'Задание №2' }))
    expect(screen.getByText('Решение не приложено')).toBeInTheDocument()
  })

  it('сохраняет PDF в черновике выбранного номера', async () => {
    homework = { ...hw(), photo_task_numbers: ['2'] }
    const { rerender } = renderStudent()
    const pdf = new File(['solution'], 'solution.pdf', { type: 'application/pdf' })
    fireEvent.change(screen.getByLabelText('Прикрепить PDF для задания №2'), {
      target: { files: [pdf] },
    })
    await waitFor(() => expect(uploadAttemptFiles).toHaveBeenCalledWith('att-new', [pdf], expect.any(Function), '2'))
    expect(submitAttempt).not.toHaveBeenCalled()

    attempts = [{ ...attempt(1, 'draft'), photo_task_numbers: ['2'] }]
    attemptFiles = [{
      id: 'pdf-2', attempt_id: 'att-1', storage_path: 'att-1/solution.pdf', file_name: 'solution.pdf',
      mime_type: 'application/pdf', photo_task_number: '2', size_bytes: 8, position: 0, created_at: '',
    }]
    rerender(<TopicHomeworkStudent topicId={TOPIC} />)
    expect(screen.getByText('1 из 1 номеров')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'solution.pdf' })).toBeInTheDocument()
  })
})
