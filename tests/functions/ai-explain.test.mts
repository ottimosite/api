import { afterEach, describe, expect, it, vi } from 'vitest'
import handler from '../../netlify/functions/ai-explain.mts'

function token(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return header + '.' + body + '.signature'
}

function stubEnv(withKey: boolean) {
  vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co')
  vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'public-key')
  vi.stubEnv('SUPABASE_SECRET_KEY', 'secret-key')
  vi.stubEnv('OPENROUTER_API_KEY', withKey ? 'sk-or-test' : '')
  vi.stubEnv('OPENROUTER_MODEL', '')
}

const context = {
  auditId: 'audit-1',
  websiteId: 'site-1',
  findingIds: ['issue-1'],
  actionIds: [],
  findings: [{
    id: 'issue-1', title: 'Slow LCP', summary: 'Observed LCP is above the target.',
    severity: 'high', category: 'performance', affectedPageCount: 1, affectedResources: [],
  }],
  evidence: [{
    id: 'finding:audit-1:issue-1', kind: 'measurement', sourceId: 'issue-1',
    status: 'measured', value: 2800, unit: 'ms', source: 'browser',
  }],
}

function signedRequest(): Request {
  return new Request('https://ottimo.test/.netlify/functions/ai-explain', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: `ottimo_auth=${token({ sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 3600 })}`,
    },
    body: JSON.stringify({ context }),
  })
}

function mockUpstream(openRouterReply?: string) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    if (url.includes('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: 'user-1', email_confirmed_at: '2026-09-24T22:00:00Z' }), { status: 200 })
    }
    if (url.includes('/rest/v1/workspace_members?select=workspace_id')) {
      return new Response(JSON.stringify([{ workspace_id: 'workspace-1' }]), { status: 200 })
    }
    if (url.includes('/rest/v1/workspaces?select=')) {
      return new Response(JSON.stringify([{
        id: 'workspace-1', name: 'My Ottimo workspace', created_by: 'user-1', created_at: '2026-09-20T00:00:00Z',
      }]), { status: 200 })
    }
    if (url.includes('/rest/v1/rpc/consume_rate_limit')) {
      return new Response('true', { status: 200 })
    }
    if (url.includes('/rest/v1/tenant_state')) {
      const key = decodeURIComponent(url)
      if (key.includes('/lifecycle')) {
        return new Response(JSON.stringify([{ value: {
          schemaVersion: 1, tenantId: 'workspace-1', updatedAt: '2026-09-24T00:00:00Z',
          data: { account: 'verified' },
        } }]), { status: 200 })
      }
      if (key.includes('/audits')) {
        return new Response(JSON.stringify([{ value: {
          schemaVersion: 1, tenantId: 'workspace-1', updatedAt: '2026-09-24T00:00:00Z',
          data: [{
            id: 'audit-1', websiteId: 'site-1',
            issues: [{ id: 'issue-1', title: 'Slow LCP', summary: 'Observed LCP is above the target.', severity: 'high', category: 'performance' }],
          }],
        } }]), { status: 200 })
      }
    }
    if (url.includes('openrouter.ai')) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: openRouterReply ?? '' } }],
      }), { status: 200 })
    }
    return new Response('unexpected request: ' + url, { status: 500 })
  })
}

describe('ai-explain function', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('rejects unsupported methods', async () => {
    const response = await handler(new Request('https://ottimo.test', { method: 'GET' }))
    expect(response.status).toBe(405)
  })

  it('requires a signed-in user', async () => {
    stubEnv(true)
    mockUpstream()
    const response = await handler(new Request('https://ottimo.test/.netlify/functions/ai-explain', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ context }),
    }))
    expect(response.status).toBe(401)
  })

  it('answers AI_NOT_CONFIGURED until the OpenRouter key is added, without calling upstream', async () => {
    stubEnv(false)
    const fetchMock = mockUpstream()
    const response = await handler(signedRequest())
    expect(response.status).toBe(503)
    expect((await response.json()).error.code).toBe('AI_NOT_CONFIGURED')
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('openrouter.ai'))).toBe(false)
  })

  it('returns the validated explanation when the key is configured', async () => {
    stubEnv(true)
    mockUpstream(JSON.stringify({
      explanation: { text: 'Observed LCP is 2800 ms, above the target.', evidenceIds: ['finding:audit-1:issue-1'] },
      nextStep: { text: 'Reduce render-blocking work, then re-audit the page.' },
    }))
    const response = await handler(signedRequest())
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.analysis.explanation.text).toMatch(/2800 ms/)
    expect(body.analysis.nextStep.kind).toBe('proposal')
  })

  it('rejects a finding that does not belong to the caller workspace (F7)', async () => {
    stubEnv(true)
    const fetchMock = mockUpstream()
    const forged = new Request('https://ottimo.test/.netlify/functions/ai-explain', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: signedRequest().headers.get('cookie') ?? '' },
      body: JSON.stringify({ context: { ...context, auditId: 'someone-elses-audit' } }),
    })
    const response = await handler(forged)
    expect(response.status).toBe(404)
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('openrouter.ai'))).toBe(false)
  })

  it('rejects model output that breaks the evidence safeguards', async () => {
    stubEnv(true)
    mockUpstream(JSON.stringify({
      explanation: { text: 'This is costing you conversions.', evidenceIds: ['finding:audit-1:issue-1'] },
      nextStep: { text: 'Fix it.' },
    }))
    const response = await handler(signedRequest())
    expect(response.status).toBe(502)
    expect((await response.json()).error.code).toBe('AI_OUTPUT_REJECTED')
  })
})
