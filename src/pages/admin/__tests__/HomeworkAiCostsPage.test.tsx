import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'
import { HomeworkAiCostsPage } from '../HomeworkAiCostsPage'

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }))
vi.mock('@/lib/supabase', () => ({ supabase: { rpc } }))

const attempt = '10000000-0000-4000-8000-000000000001'
const check = '10000000-0000-4000-8000-000000000002'
const report = {
  totals: {
    today_usd: 0.007, week_usd: 0.011, month_usd: 0.023, total_usd: 0.049, average_check_usd: 0.01,
    today_estimated_usd: null, week_estimated_usd: null, month_estimated_usd: 0.001, total_estimated_usd: 0.001,
    successful_usd: 0.022, unsuccessful_usd: 0.001, failed_checks_usd: 0.005,
    today_unknown: 1, week_unknown: 1, month_unknown: 1, unknown_cost: 1, unknown_tokens: 1,
    input_tokens: 123, output_tokens: 15, estimated_requests: 1, pending_requests: 0, requests: 2, checks: 1,
  },
  days: [{ day: '2026-12-04', cost_usd: 0.007, requests: 2, average_check_usd: 0.01 }], models: [],
  checks: [{ operation_id: check, attempt_id: attempt, homework_title: 'Баллистика', started_at: '2026-12-04T00:00:00Z',
    cost_usd: 0.01, status: 'failed', requests: 2, unknown_cost: 1, estimated: false }],
  recent: [{ id: 'row', operation_id: check, attempt_id: attempt, homework_title: 'Баллистика', operation: 'check', purpose: 'grade',
    call_number: 2, provider: 'openrouter.ai', upstream_provider: null, provider_request_id: 'gen-1', model: 'test/model',
    started_at: '2026-12-04T21:01:00Z', status: 'http_error', http_status: 402, job_status: 'failed',
    cost_usd: null, cost_source: null, input_tokens: null, output_tokens: null, is_retry: true, high_tokens: false }],
  high_token_threshold: 50000,
}

beforeEach(() => {
  rpc.mockReset()
  rpc.mockReturnValue({ abortSignal: async () => ({ data: report, error: null }) })
})

it('показывает фактическую и расчётную оплату, статус, время по Москве и фильтрует цепочку одной проверки', async () => {
  render(<MemoryRouter><HomeworkAiCostsPage /></MemoryRouter>)
  expect(await screen.findByText('≈ $0.023')).toBeInTheDocument()
  expect(screen.getAllByText('По тарифу $0.001 · Запросов без стоимости · 1')).toHaveLength(2)
  expect(screen.getByText('Ошибка HTTP 402')).toBeInTheDocument()
  expect(screen.getByText(/05\.12\.2026.*00:01/)).toBeInTheDocument()
  expect(screen.getByText('Нет данных')).toBeInTheDocument()

  fireEvent.change(screen.getByLabelText('Показывать'), { target: { value: 'paid_errors' } })
  await waitFor(() => expect(rpc).toHaveBeenLastCalledWith('homework_ai_cost_report', expect.objectContaining({ p_filter: 'paid_errors' })))
  fireEvent.click(await screen.findByRole('button', { name: 'test/model' }))
  await waitFor(() => expect(rpc).toHaveBeenLastCalledWith('homework_ai_cost_report', expect.objectContaining({ p_operation_id: check })))
})

it('отклоняет некорректный ID работы в форме до вызова API', async () => {
  render(<MemoryRouter><HomeworkAiCostsPage /></MemoryRouter>)
  await screen.findByText('Ошибка HTTP 402')
  fireEvent.change(screen.getByLabelText('Найти работу по ID'), { target: { value: 'bad-id' } })
  fireEvent.click(screen.getByRole('button', { name: 'Найти' }))
  expect(screen.getByRole('alert')).toHaveTextContent('Введите полный идентификатор работы')
  expect(rpc).toHaveBeenCalledTimes(1)
  fireEvent.change(screen.getByLabelText('Найти работу по ID'), { target: { value: attempt } })
  fireEvent.click(screen.getByRole('button', { name: 'Найти' }))
  await waitFor(() => expect(rpc).toHaveBeenLastCalledWith('homework_ai_cost_report', expect.objectContaining({ p_attempt_id: attempt })))
})
