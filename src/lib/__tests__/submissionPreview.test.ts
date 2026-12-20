import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import { pushMessage } from '../../../supabase/functions/student-push/preview'

const row = {
  full_name: '  Иванов   Иван Иванович  ', task_title: 'Законы\n Ньютона', attempt_number: 1,
  comment: 'private', score: 42, email: 'private@example.org',
}

function show(message: object) {
  const showNotification = vi.fn()
  const handlers: Record<string, (event: object) => void> = {}
  const self = {
    addEventListener(name: string, handler: (event: object) => void) { handlers[name] = handler },
    registration: { showNotification },
  }
  runInNewContext(readFileSync('pwa/worker.js','utf8'), { self, VERSION: 'test' })
  handlers.push({data: {json: () => message}, waitUntil: vi.fn()})
  return showNotification.mock.calls[0]
}

it.each([
  ['submitted', 1, 'Иванов И. · ДЗ на проверку'],
  ['resubmitted', 2, 'Иванов И. · Повторная сдача'],
] as const)('shows the submitter and assignment for %s', (kind, number, title) => {
  const payload = pushMessage(kind, 'uuid', { ...row, attempt_number: number })
  expect(payload).toEqual({kind, tag: 'uuid', submission: {student:'Иванов И.', task:'Законы Ньютона', number}})
  const [heading, options] = show(payload)
  expect(heading).toBe(title)
  expect(options.body).toBe('Попытка №' + number + ' · Законы Ньютона')
  expect(options.data).toEqual({homework:true, admin:true})
  expect(options.tag).toBe('homework-uuid')
})

it.each(['assigned', 'reviewed'])('keeps %s student notifications free of submission details', kind => {
  const payload = pushMessage(kind, 'uuid', row)
  expect(payload).toEqual({kind, tag:'uuid'})
  const [title, options] = show({...payload, submission: {student:'private',task:'private',number:7}})
  expect(title).toBe('Альмирон')
  expect(JSON.stringify(options)).not.toContain('private')
  expect(options.data.admin).toBe(false)
})

it('handles a missing profile, email instead of name, and older messages', () => {
  for (const full_name of [null, '   ', 'private@example.org', '+79999999999']) {
    const [title, options] = show(pushMessage('submitted', 'uuid', {...row, full_name, task_title:null}))
    expect(title).toBe('ДЗ на проверку')
    expect(options.body).toBe('Попытка №1')
  }
  expect(show({kind:'submitted',tag:'uuid'})[1].body).toBe('Новая работа ждёт проверки.')
})

it('preserves a single name and limits multiline titles without breaking Unicode', () => {
  const [title, options] = show(pushMessage('submitted', 'uuid', {
    ...row, full_name:'Алия', task_title:'\u202e' + '📚'.repeat(100),
  }))
  expect(title).toBe('Алия · ДЗ на проверку')
  expect(options.body).toBe('Попытка №1 · ' + '📚'.repeat(89) + '…')
})
