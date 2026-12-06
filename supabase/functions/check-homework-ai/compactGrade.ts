/** Only used by the opt-in benchmark. Grading consumes the existing row format. */
export const COMPACT_GRADE_SYSTEM = 'Ты учитель физики и математики. Проверь решение, выкладки, формулы и единицы. Верни только JSON по заданному формату. Не выводи ход своих рассуждений и не переписывай условие. Причину ошибки сформулируй кратко и конкретно.'

export function compactGradeFormat(withPoints: boolean): string[] {
  return [
    'Формат JSON. tasks: строки [no,verdict,student_answer,expected_answer,note' + (withPoints ? ',points,max_points' : '') + '].',
    'Если у задания есть reasoning_issue, добавь его последним элементом строки tasks.',
    'findings: строки [task,page_index,[x,y,w,h],category,text]. summary — до двух коротких предложений по делу.',
    'Пример: {"readable":true,"summary":"Перепроверь перенос.","confidence":"high",'
      + '"tasks":[["3","wrong","0,82","0,78","Потерян знак"' + (withPoints ? ',0,1' : '') + ']],'
      + (withPoints ? '"grade_table":[],"max_total":null,' : '"suggested_score":4,')
      + '"findings":[["3",1,[0.12,0.34,0.4,0.06],"calc","Проверь знак при переносе."]]}',
  ]
}

const verdicts = new Set(['correct', 'wrong', 'partial', 'unchecked'])
const confidenceLevels = new Set(['high', 'medium', 'low'])
const categories = new Set(['calc', 'logic', 'format', 'praise', 'comment'])
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

export function decodeCompactGrade(raw: Record<string, unknown>, withPoints: boolean) {
  if (typeof raw.readable !== 'boolean' || typeof raw.summary !== 'string'
    || typeof raw.confidence !== 'string' || !confidenceLevels.has(raw.confidence)
    || !Array.isArray(raw.tasks) || !Array.isArray(raw.findings)) return null
  if (withPoints && (!Array.isArray(raw.grade_table) || (raw.max_total !== null && !finite(raw.max_total)))) return null
  if (!withPoints && raw.readable && !finite(raw.suggested_score)) return null

  const tasks: Record<string, unknown>[] = []
  for (const row of raw.tasks) {
    const baseLength = withPoints ? 7 : 5
    if (!Array.isArray(row) || (row.length !== baseLength && row.length !== baseLength + 1)) return null
    const [no, verdict, student_answer, expected_answer, note, points, max_points] = row
    if (typeof no !== 'string' || !no.trim() || !verdicts.has(verdict)
      || typeof student_answer !== 'string' || typeof expected_answer !== 'string' || typeof note !== 'string') return null
    if (withPoints && ((verdict === 'unchecked' ? points !== null : !finite(points)) || !finite(max_points))) return null
    const issue = row[baseLength]
    tasks.push({
      no, verdict, student_answer, expected_answer, note, ...(withPoints ? { points, max_points } : {}),
      ...(typeof issue === 'string' ? { reasoning_issue: issue } : {}),
    })
  }

  const findings: Record<string, unknown>[] = []
  for (const row of raw.findings) {
    if (!Array.isArray(row) || row.length !== 5) return null
    const [task, page_index, rect, category, text] = row
    if (typeof task !== 'string' || !Number.isSafeInteger(page_index) || !categories.has(category)
      || typeof text !== 'string' || !Array.isArray(rect) || rect.length !== 4 || !rect.every(finite)) return null
    const [x, y, w, h] = rect
    findings.push({ task, page_index, rect: { x, y, w, h }, category, text })
  }

  if (raw.readable ? tasks.length === 0 : tasks.length > 0 || findings.length > 0) return null
  return { ...raw, tasks, findings }
}
