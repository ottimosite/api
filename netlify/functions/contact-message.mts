import { rateLimitKey } from '../../src/services/audit-safety'
import { DurableRateLimiter } from '../../src/services/durable-rate-limit'
import {
  ContactMessageError,
  saveContactMessage,
  validateContactMessage,
  type ContactMessageInput,
} from '../../src/services/contact-messages'

/**
 * Public contact form endpoint: POST /.netlify/functions/contact-message
 *
 * Accepts the /contact form with or without JavaScript: a JSON body from
 * the React form, or a url-encoded body from the plain HTML form in the
 * prerendered shell. JSON callers get a JSON answer; plain-form callers
 * are redirected back to /contact?sent=1 on success.
 *
 * Spam protection is durable rate limiting (5 submissions an hour per IP
 * and per email address, shared across function instances — Paladin F3;
 * the IP key is Netlify's verified header, not spoofable
 * x-forwarded-for) plus a honeypot
 * field (`company`): a filled honeypot is answered as if it succeeded and
 * nothing is stored, so a bot gets no signal. No CAPTCHA, no new secrets.
 *
 * Messages are stored in public.contact_messages (see the migration
 * 20261208235000_contact_messages.sql). Nothing is sent by email: there is
 * no SMTP credential in Netlify, and email notification of new messages is
 * a follow-up gated on the mail-provider decision (Resend). No email
 * address appears anywhere here — no mailto fallback, no address in the
 * copy, and the sender's address and message are never written to logs.
 */


const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  })

const htmlError = (status: number, message: string) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Message not sent — Ottimo</title></head>` +
      `<body><main><h1>Your message was not sent.</h1><p>${message}</p>` +
      `<p><a href="/contact">Back to the contact page</a></p></main></body></html>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
  )

const escapeHtml = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

async function readInput(request: Request): Promise<ContactMessageInput | null> {
  const contentType = request.headers.get('content-type') ?? ''
  try {
    if (contentType.includes('application/json')) {
      const body: unknown = await request.json()
      return typeof body === 'object' && body !== null ? (body as ContactMessageInput) : null
    }
    const text = await request.text()
    const params = new URLSearchParams(text)
    return {
      name: params.get('name') ?? undefined,
      email: params.get('email') ?? undefined,
      message: params.get('message') ?? undefined,
      company: params.get('company') ?? undefined,
    } as ContactMessageInput & { company?: unknown }
  } catch {
    return null
  }
}

export default async (request: Request) => {
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed.' })

  const supabaseUrl = process.env.SUPABASE_URL
  const secretKey = process.env.SUPABASE_SECRET_KEY

  const wantsJson = (request.headers.get('content-type') ?? '').includes('application/json')
  const fail = (status: number, message: string, retryAfterSeconds = 0) => {
    if (wantsJson) {
      return json(
        status,
        { error: message },
        retryAfterSeconds > 0 ? { 'retry-after': String(retryAfterSeconds) } : {},
      )
    }
    return htmlError(status, escapeHtml(message))
  }

  if (!supabaseUrl || !secretKey) return fail(503, 'Contact is not configured.')

  const input = await readInput(request)
  if (!input) return fail(400, 'That message could not be read. Please try again.')

  // Honeypot: a filled `company` field means a bot. Answer as if it worked
  // and store nothing, so the bot gets no signal either way.
  const company = (input as ContactMessageInput & { company?: unknown }).company
  if (typeof company === 'string' && company.trim() !== '') {
    return wantsJson
      ? json(200, { accepted: true })
      : new Response(null, { status: 303, headers: { location: '/contact?sent=1' } })
  }

  const validated = validateContactMessage(input)
  if (!validated.ok) return fail(400, validated.error)

  const allowed = await new DurableRateLimiter({ url: supabaseUrl, secretKey }).allowAll([
    { bucket: 'contact-ip', key: rateLimitKey(request), maxRequests: 5, windowSeconds: 3600 },
    { bucket: 'contact-email', key: validated.value.email.toLowerCase(), maxRequests: 5, windowSeconds: 3600 },
  ])
  if (!allowed) return fail(429, 'Too many messages. Please try again later.', 3600)

  try {
    await saveContactMessage({ url: supabaseUrl, secretKey }, validated.value)
  } catch (error) {
    if (error instanceof ContactMessageError && error.code === 'CONTACT_TABLE_MISSING') {
      return fail(503, 'The contact form is not set up yet. Please try again later.')
    }
    return fail(503, 'Your message could not be saved. Please try again later.')
  }

  return wantsJson
    ? json(200, { accepted: true })
    : new Response(null, { status: 303, headers: { location: '/contact?sent=1' } })
}
