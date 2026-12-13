import { afterEach, describe, expect, it, vi } from 'vitest'
import handler from '../../netlify/functions/admin-audit-requests.mts'

const ADMIN_ID = '11111111-1111-1111-1111-111111111111'
const REQUEST_ID = '22222222-2222-2222-2222-222222222222'

function makeToken(): string {
  const header = btoa(JSON.stringify({ alg: 'none', typ: 'JWT' }))
  const payload = btoa(JSON.stringify({ sub: ADMIN_ID, session_id: 'session-1', exp: Math.floor(Date.now() / 1000) + 3600 }))
  return `${header}.${payload}.signature`
}

function request(method = 'GET', body?: unknown): Request {
  return new Request('https://ottimo.test/.netlify/functions/admin-audit-requests', {
    method,
    headers: {
      cookie: `ottimo_auth=${makeToken()}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

function setup(role: 'admin' | 'client' = 'admin', decisionResponse: Response = Response.json({ id: REQUEST_ID, status: 'queued' })) {
  vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co')
  vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'publishable-key')
  vi.stubEnv('SUPABASE_SECRET_KEY', 'service-role-key')
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input)
    if (url.includes('/auth/v1/user')) return Response.json({ id: ADMIN_ID, email_confirmed_at: '2026-01-01T00:00:00Z' })
    if (url.includes('/rest/v1/account_roles')) return Response.json([{ user_id: ADMIN_ID, role }])
    if (url.includes('/rest/v1/paid_audit_requests')) {
      return Response.json([{ id: REQUEST_ID, status: 'paid', target_url: 'https://example.com', max_pages: 9 }])
    }
    if (url.includes('/rest/v1/rpc/decide_paid_audit_request')) return decisionResponse
    return Response.json([])
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('admin-audit-requests function', () => {
  it('only lists paid requests awaiting approval for an administrator', async () => {
    const fetchMock = setup()
    const response = await handler(request())
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ requests: [{ id: REQUEST_ID, status: 'paid' }] })
    expect(String(fetchMock.mock.calls.at(-1)?.[0])).toContain('status=eq.paid')
  })

  it('denies a customer account from reading or deciding requests', async () => {
    setup('client')
    const response = await handler(request('POST', { requestId: REQUEST_ID, decision: 'approve' }))
    expect(response.status).toBe(403)
  })

  it('records an approval through the atomic admin decision function', async () => {
    const fetchMock = setup()
    const response = await handler(request('POST', { requestId: REQUEST_ID, decision: 'approve' }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ id: REQUEST_ID, status: 'queued' })
    const rpc = fetchMock.mock.calls.find(call => String(call[0]).includes('/rpc/decide_paid_audit_request'))
    expect(JSON.parse(String((rpc?.[1] as RequestInit).body))).toEqual({
      target_request_id: REQUEST_ID,
      decision: 'approve',
      actor_user_id: ADMIN_ID,
      reason: null,
    })
  })

  it('returns conflict if the request has already left the approval queue', async () => {
    setup('admin', Response.json({ message: 'REQUEST_NOT_AWAITING_APPROVAL' }, { status: 400 }))
    const response = await handler(request('POST', { requestId: REQUEST_ID, decision: 'reject', reason: 'Outside scope.' }))
    expect(response.status).toBe(409)
  })
})
