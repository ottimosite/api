import { describe, expect, it, vi } from 'vitest'

import { SupabaseWorkspaceRepository } from './supabase-tenant-repository'

function websiteRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'website-1',
    workspace_id: 'workspace-1',
    name: 'Example',
    url: 'https://example.com',
    created_by: 'user-1',
    created_at: '2026-09-20T00:00:00Z',
    ...overrides,
  }
}

function repository() {
  return new SupabaseWorkspaceRepository({
    url: 'https://example.supabase.co',
    secretKey: 'server-secret',
  })
}

describe('Supabase workspace repository website removal and rename (S6)', () => {

  it('refuses to delete a website outside the resolved workspace', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify([]), { status: 200 }))

    await expect(repository().deleteWebsite('workspace-1', 'website-2')).rejects.toThrow('WEBSITE_NOT_FOUND')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.supabase.co/rest/v1/websites?select=id,workspace_id,name,url,created_by,created_at&id=eq.website-2&workspace_id=eq.workspace-1&limit=1',
      expect.any(Object),
    )

    fetchMock.mockRestore()
  })

  it('deletes a website in the resolved workspace, scoped to that workspace', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify([websiteRow()]), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))

    await expect(repository().deleteWebsite('workspace-1', 'website-1')).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://example.supabase.co/rest/v1/websites?id=eq.website-1&workspace_id=eq.workspace-1',
      expect.objectContaining({ method: 'DELETE' }),
    )

    fetchMock.mockRestore()
  })

  it('fails closed when the website delete is rejected', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify([websiteRow()]), { status: 200 }))
      .mockResolvedValueOnce(new Response('failed', { status: 500 }))

    await expect(repository().deleteWebsite('workspace-1', 'website-1')).rejects.toThrow('WEBSITE_DELETE_FAILED')

    fetchMock.mockRestore()
  })

  it('rejects an empty or overlong website name without contacting the provider', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('unused', { status: 400 }))

    await expect(repository().renameWebsite('workspace-1', 'website-1', '   ')).rejects.toThrow('WEBSITE_NAME_INVALID')
    await expect(repository().renameWebsite('workspace-1', 'website-1', 'x'.repeat(161))).rejects.toThrow('WEBSITE_NAME_INVALID')
    expect(fetchMock).not.toHaveBeenCalled()

    fetchMock.mockRestore()
  })

  it('refuses to rename a website outside the resolved workspace', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify([]), { status: 200 }))

    await expect(repository().renameWebsite('workspace-1', 'website-2', 'Renamed')).rejects.toThrow('WEBSITE_NOT_FOUND')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fetchMock.mockRestore()
  })

  it('renames a website in the resolved workspace and returns the updated record', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify([websiteRow()]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([websiteRow({ name: 'Renamed' })]), { status: 200 }))

    await expect(repository().renameWebsite('workspace-1', 'website-1', '  Renamed  '))
      .resolves.toMatchObject({ id: 'website-1', name: 'Renamed', url: 'https://example.com' })
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://example.supabase.co/rest/v1/websites?id=eq.website-1&workspace_id=eq.workspace-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ name: 'Renamed' }),
      }),
    )

    fetchMock.mockRestore()
  })

  it('fails closed when the website rename returns no record', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify([websiteRow()]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }))

    await expect(repository().renameWebsite('workspace-1', 'website-1', 'Renamed')).rejects.toThrow('WEBSITE_RENAME_FAILED')

    fetchMock.mockRestore()
  })

})
