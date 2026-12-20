type Submission = {
  full_name: string | null
  task_title: string | null
  attempt_number: number
}

// Profiles use "Фамилия Имя Отчество". Do not forward account identifiers,
// patronymics, contact details or the database row to the push service.
function studentLabel(name: string | null) {
  const [surname, first] = (name ?? '').trim().split(/\s+/u)
  if (!/^\p{L}[\p{L}\p{M}'’-]{0,39}$/u.test(surname)) return ''
  const initial = first?.match(/^\p{L}/u)?.[0]
  return initial ? surname + ' ' + initial.toUpperCase() + '.' : surname
}

export function pushMessage(kind: string, tag: string, row?: Submission) {
  if (!row || (kind !== 'submitted' && kind !== 'resubmitted')) return { kind, tag }
  const student = studentLabel(row.full_name)
  const task = (row.task_title ?? '').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()
  const chars = Array.from(task)
  return {
    kind, tag,
    submission: {
      student,
      task: chars.length > 90 ? chars.slice(0, 89).join('') + '…' : task,
      number: row.attempt_number,
    },
  }
}
