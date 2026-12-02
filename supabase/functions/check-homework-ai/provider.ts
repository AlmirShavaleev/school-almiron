export class ProviderError extends Error {
  constructor(readonly status: number) {
    const reason = status === 402 ? 'Недостаточно средств или исчерпан бюджет ключа. Проверьте баланс и лимит OpenRouter перед повтором.'
      : status === 429 ? 'Достигнут лимит запросов. Повторите проверку позже.'
      : status === 408 ? 'Истекло время ожидания. Проверьте состояние запроса у поставщика перед повтором.'
      : 'Поставщик модели не завершил проверку. Проверьте его состояние перед повтором.'
    super(`ИИ-проверка (HTTP ${status}). ${reason}`)
  }
}

export interface HomeworkVolume { pages: number; numberedTasks: number; materialChars: number; criteria: boolean }

// Gemini bills reasoning and visible JSON against the same output allowance.
// Reserve room above the observed ~8k p95, scaling to the original cap for long work.
export function homeworkTokenLimit(modelCap: number, volume: HomeworkVolume): number {
  const content = Math.max(volume.pages * 768, volume.numberedTasks * 384)
  return Math.min(modelCap, 8192 + content + Math.ceil(volume.materialChars / 16) + (volume.criteria ? 1024 : 0))
}
