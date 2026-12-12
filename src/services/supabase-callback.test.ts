import { describe, expect, it } from 'vitest'
import { parseSupabaseHashCallback, parseSupabaseHashError } from './supabase-callback'

function token(): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify({ sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')
  return header + '.' + body + '.signature'
}

describe('Supabase verification hash callback', () => {
  it('parses the signup verification link Supabase appends to the Site URL', () => {
    const result = parseSupabaseHashCallback(
      `#access_token=${token()}&expires_in=3600&token_type=bearer&type=signup`,
    )
    expect(result).not.toBeNull()
    expect(result?.type).toBe('signup')
    expect(result?.expiresInSeconds).toBe(3600)
    expect(result?.accessToken.split('.')).toHaveLength(3)
  })

  it('parses the magic-link sign-in hash', () => {
    const result = parseSupabaseHashCallback(
      `#access_token=${token()}&expires_in=3600&token_type=bearer&type=magiclink`,
    )
    expect(result?.type).toBe('magiclink')
  })

  it('accepts a hash without an explicit token type', () => {
    const result = parseSupabaseHashCallback(`#access_token=${token()}&expires_in=3600`)
    expect(result).not.toBeNull()
    expect(result?.expiresInSeconds).toBe(3600)
  })

  it('ignores hashes without a verification token', () => {
    expect(parseSupabaseHashCallback('')).toBeNull()
    expect(parseSupabaseHashCallback('#start')).toBeNull()
    expect(parseSupabaseHashCallback('?access_token=abc')).toBeNull()
    expect(parseSupabaseHashCallback(`#access_token=${token()}&token_type=basic`)).toBeNull()
  })

  it('rejects malformed tokens instead of passing them to the server', () => {
    expect(parseSupabaseHashCallback('#access_token=not-a-jwt&token_type=bearer')).toBeNull()
    expect(parseSupabaseHashCallback('#access_token=two.parts&token_type=bearer')).toBeNull()
  })
})

describe('Supabase verification hash error', () => {
  it('parses the expired-link error Supabase appends to the Site URL', () => {
    const result = parseSupabaseHashError('#error=access_denied&error_code=otp_expired&error_description=Email link is invalid or has expired.')
    expect(result).not.toBeNull()
    expect(result?.error).toBe('access_denied')
    expect(result?.errorCode).toBe('otp_expired')
    expect(result?.errorDescription).toBe('Email link is invalid or has expired.')
  })

  it('parses an error hash without an error code', () => {
    const result = parseSupabaseHashError('#error=access_denied')
    expect(result).not.toBeNull()
    expect(result?.error).toBe('access_denied')
    expect(result?.errorCode).toBe('')
  })

  it('ignores hashes without an error', () => {
    expect(parseSupabaseHashError('')).toBeNull()
    expect(parseSupabaseHashError('#start')).toBeNull()
    expect(parseSupabaseHashError(`#access_token=${token()}&expires_in=3600&type=magiclink`)).toBeNull()
  })
})
