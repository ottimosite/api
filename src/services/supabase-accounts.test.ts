import { afterEach, describe, expect, it, vi } from 'vitest'
import { SupabaseAccountRepository } from './supabase-accounts'

const WORKSPACE_ID = '11111111-1111-1111-1111-111111111111'
const OTHER_WORKSPACE_ID = '22222222-2222-2222-2222-222222222222'

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

describe('SupabaseAccountRepository.listAccounts', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('derives the latest audit from the tenant_state envelope, never public.audits', async () => {
    const requestedUrls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = String(input)
      requestedUrls.push(url)
      if (url.includes('/auth/v1/admin/users')) {
        return jsonResponse({
          users: [
            { id: 'user-1', email: 'one@example.com', email_confirmed_at: '2026-12-01T00:00:00.000Z', created_at: '2026-12-01T00:00:00.000Z' },
            { id: 'user-2', email: 'two@example.com', email_confirmed_at: null, created_at: '2026-12-02T00:00:00.000Z' },
          ],
        })
      }
      if (url.includes('/rest/v1/account_roles')) return jsonResponse([{ user_id: 'user-1', role: 'admin' }])
      if (url.includes('/rest/v1/workspace_members')) {
        return jsonResponse([
          { user_id: 'user-1', workspace_id: WORKSPACE_ID },
          { user_id: 'user-2', workspace_id: OTHER_WORKSPACE_ID },
        ])
      }
      if (url.includes('/rest/v1/workspaces')) {
        return jsonResponse([
          { id: WORKSPACE_ID, name: 'One', created_at: '2026-12-01T00:00:00.000Z' },
          { id: OTHER_WORKSPACE_ID, name: 'Two', created_at: '2026-12-02T00:00:00.000Z' },
        ])
      }
      if (url.includes('/rest/v1/websites')) return jsonResponse([{ id: 'site-1', workspace_id: WORKSPACE_ID }])
      if (url.includes('/rest/v1/tenant_state')) {
        return jsonResponse([
          {
            tenant_id: WORKSPACE_ID,
            value: {
              tenantId: WORKSPACE_ID,
              data: [
                { id: 'audit-old', createdAt: '2026-12-10T10:00:00.000Z' },
                { id: 'audit-new', createdAt: '2026-12-11T10:00:00.000Z', partial: true },
                { id: 'audit-broken', createdAt: 'not-a-date' },
              ],
            },
          },
          {
            // Mismatched envelope: not this workspace's data, must be ignored.
            tenant_id: OTHER_WORKSPACE_ID,
            value: {
              tenantId: WORKSPACE_ID,
              data: [{ id: 'audit-foreign', createdAt: '2026-12-11T12:00:00.000Z' }],
            },
          },
        ])
      }
      return new Response('unexpected request: ' + url, { status: 500 })
    }))

    const accounts = await new SupabaseAccountRepository({
      url: 'https://example.supabase.co',
      secretKey: 'secret-key',
    }).listAccounts()

    expect(requestedUrls.some(url => url.includes('/rest/v1/audits'))).toBe(false)
    expect(requestedUrls.some(url => url.includes('/rest/v1/tenant_state') && url.includes('storage_key=like.tenant/*/audits'))).toBe(true)
    expect(accounts).toMatchObject([
      {
        userId: 'user-1',
        websiteCount: 1,
        latestAudit: { status: 'partial', createdAt: '2026-12-11T10:00:00.000Z' },
      },
      { userId: 'user-2', websiteCount: 0, latestAudit: null },
    ])
  })
})
