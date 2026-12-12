import { assertServiceRoleKey } from './supabase-tenant-repository'

/**
 * Public contact messages, sent from the /contact form.
 *
 * Messages come from unauthenticated visitors, so they are stored in their
 * own table (public.contact_messages) rather than tenant_state, whose
 * tenant_id is NOT NULL and references a workspace a visitor has none of.
 * The function writes with the service-role key; the browser never reads
 * this table, and Adrian reads new messages in the Supabase table editor.
 * Nothing here sends email: there is no SMTP credential in Netlify, and
 * email notification of new messages is a follow-up gated on the
 * mail-provider decision (Resend).
 */

export interface ContactMessageInput {
  name?: unknown
  email?: unknown
  message?: unknown
}

export interface ContactMessage {
  name: string | null
  email: string
  message: string
}

export const CONTACT_MESSAGE_MAX_NAME = 100
export const CONTACT_MESSAGE_MAX_MESSAGE = 2000
export const CONTACT_MESSAGE_MIN_MESSAGE = 10

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export type ContactMessageValidation =
  | { ok: true; value: ContactMessage }
  | { ok: false; error: string }

export function validateContactMessage(input: ContactMessageInput): ContactMessageValidation {
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (name.length > CONTACT_MESSAGE_MAX_NAME) {
    return { ok: false, error: 'Your name is too long.' }
  }
  const email = typeof input.email === 'string' ? input.email.trim() : ''
  if (!email || email.length > 254 || !EMAIL_PATTERN.test(email)) {
    return { ok: false, error: 'Enter a valid email address.' }
  }
  const message = typeof input.message === 'string' ? input.message.trim() : ''
  if (message.length < CONTACT_MESSAGE_MIN_MESSAGE) {
    return { ok: false, error: 'Your message is too short — tell us a little more about what happened.' }
  }
  if (message.length > CONTACT_MESSAGE_MAX_MESSAGE) {
    return { ok: false, error: 'Your message is too long — keep it under 2,000 characters.' }
  }
  return { ok: true, value: { name: name || null, email, message } }
}

export class ContactMessageError extends Error {
  constructor(
    public readonly code: 'CONTACT_TABLE_MISSING' | 'CONTACT_MESSAGE_SAVE_FAILED',
    message: string,
  ) {
    super(message)
    this.name = 'ContactMessageError'
  }
}

export interface ContactMessageStoreConfig {
  url: string
  secretKey: string
}

/**
 * Stores one validated contact message. Throws ContactMessageError with
 * CONTACT_TABLE_MISSING when the contact_messages table does not exist yet
 * (the migration has not been applied) so the caller can say so plainly
 * instead of pretending the message was saved.
 */
export async function saveContactMessage(
  config: ContactMessageStoreConfig,
  value: ContactMessage,
): Promise<void> {
  assertServiceRoleKey(config.secretKey)
  const response = await fetch(config.url.replace(/\/+$/, '') + '/rest/v1/contact_messages', {
    method: 'POST',
    headers: {
      apikey: config.secretKey,
      authorization: 'Bearer ' + config.secretKey,
      accept: 'application/json',
      'content-type': 'application/json',
      Prefer: 'return=minimal',
    },
    body: JSON.stringify({ name: value.name, email: value.email, message: value.message }),
  })
  if (response.ok) return
  if (response.status === 404) {
    throw new ContactMessageError(
      'CONTACT_TABLE_MISSING',
      'The contact form is not set up yet.',
    )
  }
  throw new ContactMessageError(
    'CONTACT_MESSAGE_SAVE_FAILED',
    'Your message could not be saved. Please try again later.',
  )
}
