import { afterEach, describe, expect, it, vi } from 'vitest'
import { DurableRateLimiter } from './durable-rate-limit'

// assertServiceRoleKey accepts a JWT whose payload role is service_role,
// or a sb_secret_ key. Use the latter shape for tests.
const config = { url: 'https://example.supabase.co', secretKey: 'sb_secret_test' }

describe('DurableRateLimiter', () => {
  afterEach(() => vi.restoreAllMocks())

  it('consumes via the RPC with a hashed key, never the raw identity', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('true', { status: 200 }),
    )
    const limiter = new DurableRateLimiter(config)
    await expect(limiter.allow({
      bucket: 'auth-email', key: 'victim@example.com', maxRequests: 5, windowSeconds: 600,
    })).resolves.toBe(true)

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://example.supabase.co/rest/v1/rpc/consume_rate_limit')
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    expect(body.p_max_requests).toBe(5)
    expect(body.p_window_seconds).toBe(600)
    expect(String(body.p_bucket_key)).toMatch(/^[0-9a-f]{64}$/)
    expect(String(init.body)).not.toContain('victim@example.com')
  })

  it('reports the RPC verdict when the limit is exhausted', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('false', { status: 200 }))
    const limiter = new DurableRateLimiter(config)
    await expect(limiter.allow({
      bucket: 'auth-ip', key: '203.0.113.4', maxRequests: 5, windowSeconds: 600,
    })).resolves.toBe(false)
  })

  it('short-circuits allowAll so a rejected IP does not burn the email slot', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('false', { status: 200 }),
    )
    const limiter = new DurableRateLimiter(config)
    await expect(limiter.allowAll([
      { bucket: 'auth-ip', key: '203.0.113.4', maxRequests: 5, windowSeconds: 600 },
      { bucket: 'auth-email', key: 'victim@example.com', maxRequests: 5, windowSeconds: 600 },
    ])).resolves.toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('falls back to a process-local limit when the RPC is unavailable', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('missing', { status: 404 }))
    const limiter = new DurableRateLimiter(config)
    const check = { bucket: 'fallback-test', key: '203.0.113.9', maxRequests: 2, windowSeconds: 600 }
    await expect(limiter.allow(check)).resolves.toBe(true)
    await expect(limiter.allow(check)).resolves.toBe(true)
    await expect(limiter.allow(check)).resolves.toBe(false)
  })
})
