type Operation = 'check' | 'benchmark' | 'rewrite'
export type HomeworkAiPurpose = 'grade' | 'solution_pdf' | 'worksheet_pdf' | 'criteria_pdf' | 'comment'
export type HomeworkAiRetryReason = 'rate_limit_429' | 'pdf_text_unusable' | 'pdf_parser_error' | null
type RequestKind = 'text' | 'vision' | 'file_parser'

type UsageWrite = PromiseLike<{ error: { code?: string; message: string } | null }>
type UsageRpc = (name: string, args: Record<string, unknown>) => UsageWrite & { abortSignal?: (signal: AbortSignal) => UsageWrite }

type CompletionPayload = Record<string, unknown> & {
  usage?: Record<string, unknown>
  error?: { message?: unknown }
  choices?: { message?: { content?: unknown }; error?: unknown; finish_reason?: string; native_finish_reason?: string }[]
}

export interface HomeworkAiResponse {
  response: Response
  payload: CompletionPayload | null
  raw: string
  durationMs: number
}

class HomeworkAiBodyReadError extends Error {
  constructor(readonly response: Response, cause: unknown) {
    super('Не удалось прочитать ответ модели', { cause })
  }
}

export type HomeworkAiSend = (
  baseUrl: string, model: string, purpose: HomeworkAiPurpose, kind: RequestKind, init: RequestInit,
  retryReason?: HomeworkAiRetryReason,
) => Promise<HomeworkAiResponse>

const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null

export function homeworkAiUsageOptions(baseUrl: string) {
  return new URL(baseUrl).hostname === 'openrouter.ai' ? { usage: { include: true } } : {}
}

function nonnegative(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function tokenCount(value: unknown): number | null {
  const n = nonnegative(value)
  return n !== null && Number.isSafeInteger(n) ? n : null
}

function shortString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 250) : null
}

export async function sendHomeworkAi(baseUrl: string, init: RequestInit): Promise<HomeworkAiResponse> {
  const started = Date.now()
  const response = await fetch(`${baseUrl}/chat/completions`, init)
  const raw = await response.text().catch(cause => {
    if (response.ok) throw new HomeworkAiBodyReadError(response, cause)
    return ''
  })
  let payload: HomeworkAiResponse['payload'] = null
  try { payload = object(JSON.parse(raw)) } catch { /* a non-JSON provider error */ }
  return { response, payload, raw, durationMs: Date.now() - started }
}

export function createHomeworkAiUsage(
  rpc: UsageRpc,
  context: { operation: Operation; operationId: string; attemptId: string; jobId?: string; benchmarkRunId?: string },
): HomeworkAiSend {
  const calls = new Map<HomeworkAiPurpose, number>()

  async function write(name: string, args: Record<string, unknown>, id: string): Promise<boolean> {
    // The database methods are idempotent. Retry only the telemetry write.
    for (let retry = 0; retry < 2; retry++) {
      try {
        const request = rpc(name, args)
        const { error } = await (request.abortSignal?.(AbortSignal.timeout(3_000)) ?? request)
        if (!error) return true
        if (error.code && !/^(08|5|PGRST00)/.test(error.code)) {
          console.error('homework-ai usage write rejected', { name, id, code: error.code })
          return false
        }
      } catch { /* retry a transport failure without reissuing the model request */ }
    }
    console.error('homework-ai usage write unavailable', { name, id })
    return false
  }

  return async (baseUrl, model, purpose, kind, init, retryReason = null) => {
    const id = crypto.randomUUID()
    const provider = new URL(baseUrl).hostname
    const callNumber = (calls.get(purpose) ?? 0) + 1
    calls.set(purpose, callNumber)
    const start = { p_request: {
      id, operation_id: context.operationId, operation: context.operation,
      attempt_id: context.attemptId, job_id: context.jobId ?? null,
      benchmark_run_id: context.benchmarkRunId ?? null, purpose, call_number: callNumber,
      provider, requested_model: model,
    } }
    const recorded = await write('homework_ai_request_start', start, id)

    async function finish(data: Record<string, unknown>, estimateKind?: 'text' | 'vision') {
      if (recorded || await write('homework_ai_request_start', start, id)) {
        await write('homework_ai_request_finish', { p_id: id, p_response: data, p_estimate_kind: estimateKind ?? null }, id)
      }
    }

    let result: HomeworkAiResponse
    const sentAt = Date.now()
    try {
      result = await sendHomeworkAi(baseUrl, init)
    } catch (err) {
      const response = err instanceof HomeworkAiBodyReadError ? err.response : null
      await finish({
        status: 'transport_error', duration_ms: Date.now() - sentAt, retry_reason: retryReason,
        http_status: response?.status ?? null,
        provider_request_id: shortString(response?.headers.get('x-request-id')),
      })
      throw err
    }

    const { response, payload } = result
    const usage = object(payload?.usage)
    const generationId = shortString(payload?.id)
    const upstream = shortString(payload?.provider)?.toLowerCase() ?? null
    const servedModel = shortString(payload?.model)
    const choice = object(Array.isArray(payload?.choices) ? payload.choices[0] : null)
    const finishReason = shortString(choice?.finish_reason ?? choice?.native_finish_reason)
    const truncated = finishReason === 'length' || /^(?:max_tokens|length)$/i.test(String(choice?.native_finish_reason ?? ''))
    const status = !response.ok ? 'http_error'
      : (!choice || payload?.error || choice.error || finishReason === 'error' || (purpose === 'grade' && truncated)) ? 'provider_error' : 'success'
    const promptDetails = object(usage?.prompt_tokens_details ?? usage?.input_tokens_details)
    const completionDetails = object(usage?.completion_tokens_details ?? usage?.output_tokens_details)
    const details = [promptDetails, completionDetails]
    const extraMeter = details.some(detail => Object.values(detail ?? {}).some(value => (nonnegative(value) ?? 0) > 0))
    const estimateKind = kind !== 'file_parser' && servedModel && upstream && usage?.is_byok !== true && !extraMeter ? kind : undefined

    await finish({
      status, http_status: response.status, upstream_provider: upstream, model: servedModel,
      generation_id: generationId,
      provider_request_id: generationId ?? shortString(response.headers.get('x-request-id')),
      input_tokens: tokenCount(usage?.prompt_tokens ?? usage?.input_tokens), output_tokens: tokenCount(usage?.completion_tokens ?? usage?.output_tokens),
      cached_input_tokens: tokenCount(promptDetails?.cached_tokens),
      reasoning_tokens: tokenCount(completionDetails?.reasoning_tokens ?? usage?.reasoning_tokens),
      duration_ms: result.durationMs, retry_reason: retryReason, finish_reason: finishReason,
      cost_usd: provider === 'openrouter.ai' ? nonnegative(usage?.cost) : null,
    }, estimateKind)
    return result
  }
}
