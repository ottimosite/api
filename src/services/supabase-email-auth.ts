import { DurableRateLimiter, type RateLimitCheck } from './durable-rate-limit'
import { SlidingWindowRateLimiter } from './audit-safety'

export interface SupabaseEmailAuthConfig {
  url: string
  publishableKey: string
  /** When present, rate limiting is durable (shared across instances). */
  secretKey?: string
}

export interface AuthRateLimiter {
  allowAll(checks: RateLimitCheck[]): Promise<boolean>
}

export type { RateLimitCheck }

export interface EmailAuthResult {
  accepted: boolean
  providerStatus: number
}

export interface VerifiedSession {
  accessToken: string
  expiresIn: number
  userId: string
  emailConfirmedAt: string
}

export const AUTH_RATE_LIMIT = { maxRequests: 5, windowSeconds: 600 } as const

/**
 * The checks every email-sending auth path must pass: per IP and per
 * email address, in shared buckets so alternating between /start,
 * /signin and resend cannot multiply the allowance (Paladin F3: the old
 * limiter was process-local and IP-only, so distributed IPs could
 * email-bomb a victim and mint unconfirmed users without bound).
 */
export function authRateLimitChecks(ip: string, email: string): RateLimitCheck[] {
  return [
    { bucket: 'auth-ip', key: ip || 'anonymous', ...AUTH_RATE_LIMIT },
    { bucket: 'auth-email', key: email.trim().toLowerCase(), ...AUTH_RATE_LIMIT },
  ]
}

const memoryLimiters = new Map<string, SlidingWindowRateLimiter>()

/** Process-local fallback for environments without the secret key. */
export const memoryAuthRateLimiter: AuthRateLimiter = {
  async allowAll(checks) {
    for (const check of checks) {
      const id = `${check.bucket}:${check.maxRequests}:${check.windowSeconds}`
      let limiter = memoryLimiters.get(id)
      if (!limiter) {
        limiter = new SlidingWindowRateLimiter(check.maxRequests, check.windowSeconds * 1000)
        memoryLimiters.set(id, limiter)
      }
      if (!limiter.check(check.key).allowed) return false
    }
    return true
  },
}

export function authRateLimiterFor(config: SupabaseEmailAuthConfig): AuthRateLimiter {
  return config.secretKey
    ? new DurableRateLimiter({ url: config.url, secretKey: config.secretKey })
    : memoryAuthRateLimiter
}

function normaliseUrl(url: string): string {
  return url.replace(/\/+$/, '')
}

function isEmail(value: unknown): value is string {
  return typeof value === 'string' &&
    value.length >= 3 &&
    value.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

async function providerRequest(
  config: SupabaseEmailAuthConfig,
  path: string,
  body: unknown,
): Promise<Response> {
  return fetch(normaliseUrl(config.url) + path, {
    method: 'POST',
    headers: {
      apikey: config.publishableKey,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(body),
  })
}

export async function sendEmailVerification(
  config: SupabaseEmailAuthConfig,
  email: string,
): Promise<EmailAuthResult> {
  const normalisedEmail = email.trim().toLowerCase()
  if (!isEmail(normalisedEmail)) throw new Error('AUTH_EMAIL_INVALID')

  const response = await providerRequest(config, '/auth/v1/otp', {
    email: normalisedEmail,
    create_user: true,
  })

  // The caller deliberately treats provider failures as an opaque result so
  // that an existing account cannot be distinguished from a new/unknown one.
  return {
    accepted: response.ok,
    providerStatus: response.status,
  }
}

export async function requestEmailVerification(
  config: SupabaseEmailAuthConfig,
  email: string,
  ip = 'anonymous',
  rateLimiter: AuthRateLimiter = authRateLimiterFor(config),
): Promise<EmailAuthResult> {
  const normalised = email.trim().toLowerCase()
  if (!isEmail(normalised)) throw new Error('AUTH_EMAIL_INVALID')
  if (!(await rateLimiter.allowAll(authRateLimitChecks(ip, normalised)))) {
    return { accepted: false, providerStatus: 429 }
  }

  return sendEmailVerification(config, email)
}

export async function verifyEmailToken(
  config: SupabaseEmailAuthConfig,
  tokenHash: string,
  type: string,
): Promise<VerifiedSession> {
  if (!tokenHash || tokenHash.length > 2048) throw new Error('AUTH_TOKEN_INVALID')
  if (!['email', 'signup', 'magiclink'].includes(type)) throw new Error('AUTH_TYPE_INVALID')

  const response = await providerRequest(config, '/auth/v1/verify', {
    token_hash: tokenHash,
    type,
  })

  if (!response.ok) throw new Error('AUTH_VERIFICATION_FAILED')

  const payload = await response.json() as {
    access_token?: unknown
    expires_in?: unknown
    user?: {
      id?: unknown
      email_confirmed_at?: unknown
      confirmed_at?: unknown
    }
  }

  const accessToken = typeof payload.access_token === 'string' ? payload.access_token : ''
  const expiresIn = typeof payload.expires_in === 'number' ? payload.expires_in : 0
  const userId = typeof payload.user?.id === 'string' ? payload.user.id : ''
  const emailConfirmedAt = typeof payload.user?.email_confirmed_at === 'string'
    ? payload.user.email_confirmed_at
    : typeof payload.user?.confirmed_at === 'string'
      ? payload.user.confirmed_at
      : ''

  if (!accessToken || expiresIn <= 0 || !userId || !emailConfirmedAt) {
    throw new Error('AUTH_VERIFICATION_INCOMPLETE')
  }

  return { accessToken, expiresIn, userId, emailConfirmedAt }
}

export function clientIp(request: Request): string {
  const netlifyIp = request.headers.get('x-nf-client-connection-ip')?.trim()
  if (netlifyIp) return netlifyIp

  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  return forwarded || 'anonymous'
}
