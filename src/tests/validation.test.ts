import { describe, expect, it } from 'vitest'
import { isValidUrl, normaliseUrl } from '../lib/validation'

describe('validation', () => {
  it('accepts http and https', () => {
    expect(isValidUrl('https://example.com')).toBe(true)
    expect(isValidUrl('javascript:alert(1)')).toBe(false)
  })

  it('normalises a hostname', () => {
    expect(normaliseUrl('example.com')).toBe('https://example.com')
  })
})
