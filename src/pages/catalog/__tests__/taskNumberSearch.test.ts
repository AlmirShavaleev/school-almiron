import { describe, expect, it } from 'vitest'
import { isTaskNumberQuery, parseTaskNumbers } from '../CatalogPage'

describe('catalog task number search', () => {
  it('preserves short exam section numbers and topic names', () => {
    expect(isTaskNumberQuery('1')).toBe(false)
    expect(isTaskNumberQuery('27')).toBe(false)
    expect(isTaskNumberQuery('Кинематика')).toBe(false)
  })
  it('recognizes catalog numbers and explicit short IDs', () => {
    expect(isTaskNumberQuery('16661')).toBe(true)
    expect(isTaskNumberQuery('#12')).toBe(true)
    expect(isTaskNumberQuery('16661, 167210')).toBe(true)
  })
  it('deduplicates numbers and preserves input order', () => {
    expect(parseTaskNumbers('16661, #167210; 16661\n96179')).toEqual([16661, 167210, 96179])
  })
  it('rejects text and unsafe or nonpositive IDs', () => {
    expect(parseTaskNumbers('16661 abc')).toEqual([])
    expect(parseTaskNumbers('#0')).toEqual([])
    expect(parseTaskNumbers('99999999999999999999')).toEqual([])
  })
})
