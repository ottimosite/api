import { describe, expect, it, vi, afterEach } from 'vitest'
import {
  ContactMessageError,
  saveContactMessage,
  validateContactMessage,
} from './contact-messages'

const config = { url: 'https://example.supabase.co', secretKey: 'service-role-key' }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('validateContactMessage', () => {
  it('accepts a full message and trims the fields', () => {
    expect(validateContactMessage({
      name: '  Ada  ',
      email: '  ada@example.com ',
      message: '  The audit failed on my shop.  ',
    })).toEqual({
      ok: true,
      value: { name: 'Ada', email: 'ada@example.com', message: 'The audit failed on my shop.' },
    })
  })

  it('accepts a message with no name', () => {
    expect(validateContactMessage({ email: 'ada@example.com', message: 'The audit failed on my shop.' }))
      .toEqual({ ok: true, value: { name: null, email: 'ada@example.com', message: 'The audit failed on my shop.' } })
  })

  it('rejects a missing or malformed email address', () => {
    for (const email of ['', 'not-an-email', 'ada@', '@example.com', 'ada@example']) {
      expect(validateContactMessage({ email, message: 'The audit failed on my shop.' }))
        .toEqual({ ok: false, error: 'Enter a valid email address.' })
    }
  })

  it('rejects a message that is too short or too long', () => {
    expect(validateContactMessage({ email: 'ada@example.com', message: 'Too short' }))
      .toEqual({ ok: false, error: 'Your message is too short — tell us a little more about what happened.' })
    expect(validateContactMessage({ email: 'ada@example.com', message: 'x'.repeat(2001) }))
      .toEqual({ ok: false, error: 'Your message is too long — keep it under 2,000 characters.' })
  })

  it('rejects a name over 100 characters', () => {
    expect(validateContactMessage({ name: 'x'.repeat(101), email: 'ada@example.com', message: 'The audit failed on my shop.' }))
      .toEqual({ ok: false, error: 'Your name is too long.' })
  })
})

describe('saveContactMessage', () => {
  it('inserts the message with the service-role key and stores nothing else', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 201 }))
    await saveContactMessage(config, { name: 'Ada', email: 'ada@example.com', message: 'The audit failed on my shop.' })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.supabase.co/rest/v1/contact_messages',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ name: 'Ada', email: 'ada@example.com', message: 'The audit failed on my shop.' }),
      }),
    )
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>
    expect(headers.apikey).toBe('service-role-key')
    expect(headers.authorization).toBe('Bearer service-role-key')
    expect(headers.Prefer).toBe('return=minimal')
  })

  it('reports a missing table plainly instead of pretending the message was saved', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"code":"PGRST205"}', { status: 404 }))
    await expect(saveContactMessage(config, { name: null, email: 'ada@example.com', message: 'The audit failed on my shop.' }))
      .rejects.toMatchObject({ code: 'CONTACT_TABLE_MISSING' } satisfies Partial<ContactMessageError>)
  })

  it('reports any other storage failure as a save failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"message":"permission denied"}', { status: 403 }))
    await expect(saveContactMessage(config, { name: null, email: 'ada@example.com', message: 'The audit failed on my shop.' }))
      .rejects.toMatchObject({ code: 'CONTACT_MESSAGE_SAVE_FAILED' } satisfies Partial<ContactMessageError>)
  })

  it('refuses a non-service-role key before any network call', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
    const body = Buffer.from(JSON.stringify({ role: 'anon' })).toString('base64url')
    await expect(saveContactMessage(
      { url: config.url, secretKey: `${header}.${body}.signature` },
      { name: null, email: 'ada@example.com', message: 'The audit failed on my shop.' },
    )).rejects.toThrow('SUPABASE_SECRET_KEY_NOT_SERVICE_ROLE')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
