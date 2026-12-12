import { describe, expect, it, vi, afterEach } from 'vitest'
import contactMessage from '../../netlify/functions/contact-message.mts'

function stubEnv(): void {
  vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co')
  vi.stubEnv('SUPABASE_SECRET_KEY', 'service-role-key')
}

function jsonRequest(body: unknown, ip: string): Request {
  return new Request('https://ottimo-site.netlify.app/.netlify/functions/contact-message', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify(body),
  })
}

function formRequest(params: Record<string, string>, ip: string): Request {
  return new Request('https://ottimo-site.netlify.app/.netlify/functions/contact-message', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip },
    body: new URLSearchParams(params).toString(),
  })
}

const valid = { name: 'Ada', email: 'ada@example.com', message: 'The audit failed on my shop.' }

// Durable rate limiter RPC: stateful per hashed bucket key, honouring
// the max the caller passes, like consume_rate_limit in Postgres.
function mockFetchWithRateLimit() {
  const counts = new Map<string, number>()
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    if (url.includes('/rest/v1/rpc/consume_rate_limit')) {
      const body = JSON.parse(String(init?.body)) as { p_bucket_key: string; p_max_requests: number }
      const next = (counts.get(body.p_bucket_key) ?? 0) + 1
      counts.set(body.p_bucket_key, next)
      return new Response(String(next <= body.p_max_requests), { status: 200 })
    }
    return new Response(null, { status: 201 })
  })
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('contact-message function', () => {
  it('stores a valid JSON message and accepts it', async () => {
    stubEnv()
    const fetchMock = mockFetchWithRateLimit()
    const response = await contactMessage(jsonRequest(valid, '203.0.113.1'))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ accepted: true })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.supabase.co/rest/v1/contact_messages',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('rejects an invalid email as JSON without storing anything', async () => {
    stubEnv()
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const response = await contactMessage(jsonRequest({ ...valid, email: 'not-an-email' }, '203.0.113.2'))
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Enter a valid email address.' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers a filled honeypot as if it succeeded and stores nothing', async () => {
    stubEnv()
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const response = await contactMessage(jsonRequest({ ...valid, company: 'ACME Ltd' }, '203.0.113.3'))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ accepted: true })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rate-limits a single IP after five submissions an hour', async () => {
    stubEnv()
    mockFetchWithRateLimit()
    for (let i = 0; i < 5; i++) {
      const response = await contactMessage(jsonRequest(valid, '203.0.113.4'))
      expect(response.status).toBe(200)
    }
    const limited = await contactMessage(jsonRequest(valid, '203.0.113.4'))
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBeTruthy()
    expect(await limited.json()).toEqual({ error: 'Too many messages. Please try again later.' })
  })

  it('says plainly when the contact table has not been set up yet', async () => {
    stubEnv()
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
      String(input).includes('/rpc/consume_rate_limit')
        ? new Response('true', { status: 200 })
        : new Response('{"code":"PGRST205"}', { status: 404 }))
    const response = await contactMessage(jsonRequest(valid, '203.0.113.5'))
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'The contact form is not set up yet. Please try again later.' })
  })

  it('redirects a valid plain-form submission back to the contact page', async () => {
    stubEnv()
    const fetchMock = mockFetchWithRateLimit()
    const response = await contactMessage(formRequest(
      { name: 'Ada', email: 'ada@example.com', message: 'The audit failed on my shop.', company: '' },
      '203.0.113.6',
    ))
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('/contact?sent=1')
    // Two rate-limit RPCs (IP + email) and the insert.
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('answers an invalid plain-form submission with an HTML error page and no email address', async () => {
    stubEnv()
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const response = await contactMessage(formRequest(
      { email: 'not-an-email', message: 'The audit failed on my shop.' },
      '203.0.113.7',
    ))
    expect(response.status).toBe(400)
    const html = await response.text()
    expect(html).toContain('Enter a valid email address.')
    expect(html).toContain('href="/contact"')
    expect(html).not.toContain('mailto:')
    expect(html).not.toContain('@')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects non-POST methods', async () => {
    stubEnv()
    const response = await contactMessage(new Request(
      'https://ottimo-site.netlify.app/.netlify/functions/contact-message',
      { method: 'GET' },
    ))
    expect(response.status).toBe(405)
  })

  it('reports missing configuration instead of accepting the message', async () => {
    vi.stubEnv('SUPABASE_URL', '')
    vi.stubEnv('SUPABASE_SECRET_KEY', '')
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const response = await contactMessage(jsonRequest(valid, '203.0.113.9'))
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'Contact is not configured.' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
