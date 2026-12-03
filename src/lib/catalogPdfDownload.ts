import { getFontEmbedCSS, toCanvas } from 'html-to-image'
import { buildJpegPdf, CSS_DPI, PDF_DPI, type PdfJpegPage } from '@/lib/pdfWriter'
import { upgradeMathIn } from '@/lib/katexLoader'
import { fontSizeToCss, marginsToCss, printContentHeightMm } from '@/utils/variantPrintUtils'
import type { VariantPrintSettings } from '@/types/variantPrint'

const MM_TO_PX = CSS_DPI / 25.4

interface Block {
  element: HTMLElement
  top: number
  bottom: number
  task: boolean
}

function documentBlocks(root: HTMLElement): Block[] {
  const origin = root.getBoundingClientRect().top
  const tasks = root.querySelector('.print-tasks')
  return [...root.children].flatMap(element => element === tasks ? [...element.children] : [element])
    .filter((element): element is HTMLElement => element instanceof HTMLElement && !element.matches('.print-watermark, .catalog-sheet-header'))
    .map(element => {
      const { top, bottom } = element.getBoundingClientRect()
      return { element, top: top - origin, bottom: bottom - origin, task: element.matches('.print-task') }
    })
}

/** If one task exceeds a sheet, break between rendered lines and figures. */
function safeBreak(block: Block, limit: number, start: number) {
  const offset = block.element.getBoundingClientRect().top - block.top
  const rects = [...block.element.querySelectorAll('img, .katex')]
    .map(element => element.getBoundingClientRect())
  const walker = document.createTreeWalker(block.element, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (!text.textContent?.trim() || text.parentElement?.closest('.katex')) continue
    range.selectNodeContents(text)
    rects.push(...range.getClientRects())
  }
  let cut = limit
  for (;;) {
    const next = Math.floor(rects.reduce((earliest, rect) => {
      const top = rect.top - offset
      return top < cut && rect.bottom - offset > cut ? Math.min(earliest, top) : earliest
    }, cut))
    if (next === cut) return cut
    if (next <= start + 1) return limit
    cut = next
  }
}

function pageRanges(blocks: Block[], height: number, worksheet: boolean) {
  const sections = worksheet
    ? blocks.filter(block => block.task).map(({ top, bottom }) => ({ top, bottom }))
    : [{ top: 0, bottom: Math.max(0, ...blocks.map(block => block.bottom)) }]
  return sections.flatMap(section => {
    const pages: { top: number; bottom: number }[] = []
    let top = section.top
    while (section.bottom - top > 0.5) {
      let bottom = Math.min(section.bottom, top + height)
      const crossing = blocks.find(block => block.top < bottom && block.bottom > bottom)
      if (crossing) {
        bottom = crossing.task && crossing.top > top + 1 && crossing.bottom - crossing.top <= height
          ? crossing.top
          : safeBreak(crossing, bottom, top)
      }
      pages.push({ top, bottom })
      top = bottom
    }
    return pages
  })
}

async function canvasPage(canvas: HTMLCanvasElement, widthMm: number, heightMm: number): Promise<PdfJpegPage> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(value => value ? resolve(value) : reject(new Error('Не удалось подготовить страницу PDF')), 'image/jpeg', 0.94)
  })
  return {
    jpeg: new Uint8Array(await blob.arrayBuffer()),
    widthPx: canvas.width,
    heightPx: canvas.height,
    widthPt: widthMm * PDF_DPI / 25.4,
    heightPt: heightMm * PDF_DPI / 25.4,
  }
}

async function imageDataUrl(url: string): Promise<string> {
  if (url.startsWith('data:')) return url
  const response = await fetch(url)
  if (!response.ok) throw new Error('image')
  const blob = await response.blob()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

async function embedImages(root: HTMLElement, allowMissing: boolean) {
  const cache = new Map<string, Promise<string>>()
  await Promise.all([...root.querySelectorAll('img')].map(async img => {
    const url = img.currentSrc || img.src
    try {
      const data = cache.get(url) ?? imageDataUrl(url)
      cache.set(url, data)
      img.removeAttribute('srcset')
      img.src = await data
      await img.decode()
    } catch {
      if (!allowMissing) throw new Error('Не удалось загрузить рисунок для PDF. Повторите скачивание.')
      img.replaceWith(document.createTextNode(img.alt))
    }
  }))
}

export async function buildCatalogPdf(source: HTMLDivElement, settings: VariantPrintSettings, allowMissing = false): Promise<Blob> {
  await upgradeMathIn(source)
  await document.fonts.ready

  const landscape = settings.orientation === 'landscape'
  const [widthMm, heightMm] = landscape ? [297, 210] : [210, 297]
  const width = Math.round(widthMm * MM_TO_PX)
  const height = Math.round(heightMm * MM_TO_PX)
  const contentHeight = Math.floor(printContentHeightMm(settings.orientation, settings.margins) * MM_TO_PX)
  const stage = document.createElement('div')
  stage.setAttribute('aria-hidden', 'true')
  stage.style.cssText = 'position:fixed;left:-9999px;top:0;pointer-events:none'
  const sheet = document.createElement('div')
  sheet.className = 'print-preview-page catalog-download-sheet'
  sheet.dataset.compactFigures = 'true'
  sheet.dataset.catalogType = source.parentElement?.dataset.catalogType ?? 'standard'
  sheet.dataset.orientation = settings.orientation
  Object.assign(sheet.style, {
    width: `${width}px`, height: `${height}px`, minHeight: '0',
    padding: marginsToCss(settings.margins), fontSize: fontSizeToCss(settings.fontSize),
  })
  sheet.style.setProperty('--print-content-height', `${contentHeight}px`)
  const measure = source.cloneNode(true) as HTMLDivElement
  sheet.append(measure)
  stage.append(sheet)
  document.body.append(stage)

  try {
    await embedImages(measure, allowMissing)
    const blocks = documentBlocks(measure)
    const ranges = pageRanges(blocks, contentHeight, settings.mode === 'worksheet')
    const fontEmbedCSS = await getFontEmbedCSS(measure, { preferredFontFormat: 'woff2' })
    const pages: PdfJpegPage[] = []
    const watermark = measure.querySelector('.print-watermark')
    const header = measure.querySelector('.catalog-sheet-header')
    const footer = document.createElement('div')
    footer.className = 'catalog-download-footer'

    for (const [index, { top, bottom }] of ranges.entries()) {
      const content = document.createElement('div')
      content.className = 'print-document catalog-download-content'
      content.style.height = `${bottom - top}px`
      for (const block of blocks) {
        if (block.bottom <= top || block.top >= bottom) continue
        const clone = block.element.cloneNode(true) as HTMLElement
        Object.assign(clone.style, { position: 'absolute', top: `${block.top - top}px`, left: '0', right: '0', margin: '0' })
        content.append(clone)
      }
      footer.textContent = `${index + 1} / ${ranges.length}`
      sheet.replaceChildren(content, footer)
      if (header) sheet.prepend(header)
      if (watermark) sheet.prepend(watermark)
      const canvas = await toCanvas(sheet, { width, height, pixelRatio: 2, fontEmbedCSS, backgroundColor: '#fff' })
      pages.push(await canvasPage(canvas, widthMm, heightMm))
      canvas.width = 0
      canvas.height = 0
    }
    return new Blob([buildJpegPdf(pages) as BlobPart], { type: 'application/pdf' })
  } finally {
    stage.remove()
  }
}
