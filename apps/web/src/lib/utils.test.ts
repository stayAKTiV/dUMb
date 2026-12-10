import { describe, expect, it } from 'vitest'

import { cn } from './utils.ts'

describe('cn', () => {
  it('joins class names', () => {
    expect(cn('a', 'b')).toBe('a b')
  })

  it('drops falsy values', () => {
    expect(cn('a', false, null, undefined, '', 'b')).toBe('a b')
  })

  it('lets later Tailwind classes win over earlier conflicting ones', () => {
    expect(cn('p-2', 'p-4')).toBe('p-4')
  })

  it('resolves conditional objects', () => {
    expect(cn({ a: true, b: false })).toBe('a')
  })
})
