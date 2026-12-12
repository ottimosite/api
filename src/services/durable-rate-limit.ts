import { SlidingWindowRateLimiter } from './audit-safety'
import { assertServiceRoleKey } from './supabase-tenant-repository'

/**
 * Durable rate limiting (Paladin F3/S19, 2026-12-11).
 *
 * The in-memory limiters reset on cold start and multiply per function
 * instance, so an attacker spread across instances (or simply waiting for
 * a cold start) was never really limited, and nothing limited per email
 * address at all. This limiter keeps its counters in Postgres
 * (public.rate_limit_buckets, consumed atomically by the
 * consume_rate_limit RPC) so every instance shares one count, keyed by
 * both IP and email where an email is involved.
 *
 * Keys are SHA-256 hashed before they leave the function: the table holds
 * no raw email addresses or IPs.
 *
 * If the RPC is unreachable (for example in the window between the code
 * deploy and the migration applying on merge), the check falls back to a
 * process-local sliding window with the same limits rather than failing
 * open or taking sign-in down with it. The fallback is logged.
 */

export interface RateLimitCheck {
  /** Bucket name, e.g. 'auth-email'. Distinct limits need distinct buckets. */
  bucket: string
  /** The identity being limited (IP, email, tenant id, ...). Hashed. */
  key: string
  maxRequests: number
  windowSeconds: number
}

const fallbackLimiters = new Map<string, SlidingWindowRateLimiter>()

function fallbackAllow(check: RateLimitCheck): boolean {
  const id = `${check.bucket}:${check.maxRequests}:${check.windowSeconds}`
  let limiter = fallbackLimiters.get(id)
  if (!limiter) {
    limiter = new SlidingWindowRateLimiter(check.maxRequests, check.windowSeconds * 1000)
    fallbackLimiters.set(id, limiter)
  }
  return limiter.check(check.key).allowed
}

async function hashKey(bucket: string, key: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${bucket}:${key}`))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

export class DurableRateLimiter {
  constructor(private readonly config: { url: string; secretKey: string }) {
    assertServiceRoleKey(config.secretKey)
  }

  /** True when this request is within the limit (and consumes one slot). */
  async allow(check: RateLimitCheck): Promise<boolean> {
    try {
      const response = await fetch(`${this.config.url.replace(/\/+$/, '')}/rest/v1/rpc/consume_rate_limit`, {
        method: 'POST',
        headers: {
          apikey: this.config.secretKey,
          authorization: `Bearer ${this.config.secretKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          p_bucket_key: await hashKey(check.bucket, check.key),
          p_max_requests: check.maxRequests,
          p_window_seconds: check.windowSeconds,
        }),
      })
      if (!response.ok) throw new Error(`consume_rate_limit answered ${response.status}`)
      return (await response.json()) === true
    } catch (error) {
      console.error(
        '[rate-limit] durable limiter unavailable, using process-local fallback:',
        error instanceof Error ? error.message : 'unknown error',
      )
      return fallbackAllow(check)
    }
  }

  /**
   * Every check must pass. Checks run in order and short-circuit, so a
   * request rejected by the IP limit does not also burn the email slot.
   */
  async allowAll(checks: RateLimitCheck[]): Promise<boolean> {
    for (const check of checks) {
      if (!(await this.allow(check))) return false
    }
    return true
  }
}
