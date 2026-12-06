export type EvidenceKind = 'chat_interface' | 'assistant_phrase' | 'different_problem'
export interface IntegrityEvidence {
  kind: EvidenceKind
  page: number
  fileName: string
  quote: string
}

export interface IntegrityAssessment {
  level: 'no_signals' | 'review' | 'visible_ai_signals' | 'insufficient'
  evidence: IntegrityEvidence[]
}

export const INTEGRITY_PROMPT = [
  'Самостоятельность проверяй отдельно от оценки. Верни поле integrity_evidence: массив до 3 объектов {kind,page,quote}. Если явных признаков нет, верни [].',
  'chat_interface — в самой сдаче виден интерфейс ИИ-чата с ответом на задачу (например, ChatGPT, DeepSeek, Qwen, Gemini). В quote укажи дословный видимый заголовок или название интерфейса. assistant_phrase — в решении есть характерная реплика ассистента, например «как языковая модель», «как ИИ-ассистент», «если хочешь, могу показать», «let me know if you want». В quote приведи ровно прочитанную реплику.',
  'different_problem — решение явно использует условие другой задачи. Повторённое число, арифметическая ошибка или верная альтернативная запись этим признаком не считаются. В quote приведи короткий дословный фрагмент работы. Номер page — из метки «Страница #N». Цитаты бери только из изображения работы ученика, не из эталона, задания или критериев.',
  'Аккуратный текст, печатный PDF, смена почерка, одна формула, отсутствие шагов, высокий балл или стиль сами по себе не указывают на списывание. Если фрагмент не читается, не додумывай его. Не пиши выводы об авторстве в summary, tasks или findings и не меняй балл из-за integrity_evidence.',
]

const evidenceKinds = new Set<string>(['chat_interface', 'assistant_phrase', 'different_problem'])
const chatName = /chatgpt|deepseek|дипсик|qwen|gemini|claude|gigachat|giga\s*chat|yandexgpt|алиса ai/iu
const assistantPhrase = /как (?:языковая модель|ии[- ]ассистент|искусственный интеллект)|если (?:хочешь|хотите),? (?:я )?могу|let me know if you want|as an? (?:ai|language model)/iu

/** Model observations are advisory. Keep only recognizable evidence on supplied pages. */
export function assessIntegrity(
  raw: unknown,
  readable: boolean,
  pages: readonly { page: number; fileName: string }[],
  partial: boolean,
): IntegrityAssessment {
  const insufficient: IntegrityAssessment = { level: 'insufficient', evidence: [] }
  if (!readable || !Array.isArray(raw)) return insufficient
  const evidence: IntegrityEvidence[] = []
  const seen = new Set<string>()
  for (const value of raw) {
    if (!value || typeof value !== 'object') continue
    const { kind, page, quote } = value as Record<string, unknown>
    if (typeof kind !== 'string' || !evidenceKinds.has(kind) || typeof page !== 'number'
      || !Number.isInteger(page) || typeof quote !== 'string') continue
    const source = pages[page - 1]
    if (!source) continue
    const excerpt = quote.trim().slice(0, 180)
    if (excerpt.length < 3 || (kind === 'chat_interface' && !chatName.test(excerpt))
      || (kind === 'assistant_phrase' && !assistantPhrase.test(excerpt))) continue
    const fileName = source.fileName.slice(0, 180)
    const key = JSON.stringify([kind, fileName, source.page, excerpt.toLowerCase()])
    if (seen.has(key)) continue
    seen.add(key)
    evidence.push({ kind: kind as EvidenceKind, page: source.page, fileName, quote: excerpt })
    if (evidence.length === 3) break
  }
  const level = evidence.some(item => item.kind !== 'different_problem') ? 'visible_ai_signals'
    : evidence.length ? 'review'
    : partial || raw.length ? 'insufficient' : 'no_signals'
  return { level, evidence }
}
