import { createSupabaseStorageAdapter } from '../../src/services/supabase-storage'
import { SupabaseRequestAuthenticator } from '../../src/services/supabase-auth'
import { SupabaseWorkspaceRepository, sqlWebsiteSource } from '../../src/services/supabase-tenant-repository'
import { TenantRepository } from '../../src/services/persistence'
import { canTransitionAction } from '@ottimo/engine/core'
import type { ActionLifecycleStatus } from '@ottimo/contracts'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

const LIFECYCLE_STATUSES: ActionLifecycleStatus[] = ['planned', 'in_progress', 'verification', 'resolved', 'failed', 'inconclusive']

/** The same allowed lifecycle pairs the recommendations UI offers. */
const ALLOWED_TRANSITIONS: Record<ActionLifecycleStatus, ActionLifecycleStatus[]> = {
  planned: ['in_progress'],
  in_progress: ['verification', 'planned'],
  verification: ['resolved', 'failed', 'inconclusive'],
  resolved: ['in_progress'],
  failed: ['in_progress'],
  inconclusive: ['in_progress'],
}

export default async (request: Request) => {
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed.' })

  const supabaseUrl = process.env.SUPABASE_URL
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY
  const secretKey = process.env.SUPABASE_SECRET_KEY
  if (!supabaseUrl || !publishableKey || !secretKey) return json(503, { error: 'Authentication is not configured.' })

  try {
    const input = await request.json() as { auditId?: unknown; actionId?: unknown; lifecycleStatus?: unknown; owner?: unknown; implementationNotes?: unknown }
    const auditId = typeof input.auditId === 'string' ? input.auditId : ''
    const actionId = typeof input.actionId === 'string' ? input.actionId : ''
    if (!auditId || !actionId) {
      return json(400, { error: { code: 'INVALID_ACTION_UPDATE', message: 'An audit id and an action id are required.' } })
    }

    const lifecycleStatus = typeof input.lifecycleStatus === 'string' ? input.lifecycleStatus : undefined
    if (lifecycleStatus !== undefined && !(LIFECYCLE_STATUSES as string[]).includes(lifecycleStatus)) {
      return json(400, { error: { code: 'INVALID_LIFECYCLE_STATUS', message: 'The lifecycle status is not recognised.' } })
    }
    const owner = typeof input.owner === 'string' ? input.owner : undefined
    const implementationNotes = typeof input.implementationNotes === 'string' ? input.implementationNotes : undefined
    if ((owner !== undefined && owner.length > 160) || (implementationNotes !== undefined && implementationNotes.length > 4000)) {
      return json(400, { error: { code: 'INVALID_ACTION_UPDATE', message: 'The work context is too long.' } })
    }
    if (lifecycleStatus === undefined && owner === undefined && implementationNotes === undefined) {
      return json(400, { error: { code: 'INVALID_ACTION_UPDATE', message: 'Nothing to update.' } })
    }

    const workspaceRepository = new SupabaseWorkspaceRepository({ url: supabaseUrl, secretKey })
    const authenticator = new SupabaseRequestAuthenticator(
      { url: supabaseUrl, publishableKey },
      userId => workspaceRepository.resolveTenant(userId),
    )
    const session = await authenticator.verify(request)
    if (!session) return json(401, { error: { code: 'AUTHENTICATION_REQUIRED', message: 'Authentication is required.' } })

    const repository = new TenantRepository(
      createSupabaseStorageAdapter({ url: supabaseUrl, secretKey }),
      sqlWebsiteSource(workspaceRepository),
    )
    const audit = await repository.getAudit(session, auditId)
    if (!audit) return json(404, { error: { code: 'AUDIT_NOT_FOUND', message: 'The audit was not found.' } })

    const actions = audit.actions ?? []
    const action = actions.find(item => item.id === actionId)
    if (!action) return json(404, { error: { code: 'ACTION_NOT_FOUND', message: 'The action was not found in this audit.' } })

    const nextStatus = lifecycleStatus as ActionLifecycleStatus | undefined
    if (nextStatus !== undefined && nextStatus !== action.lifecycleStatus) {
      if (!ALLOWED_TRANSITIONS[action.lifecycleStatus].includes(nextStatus)) {
        return json(400, { error: { code: 'INVALID_ACTION_TRANSITION', message: 'That lifecycle change is not allowed from the current state.' } })
      }
      if (!canTransitionAction(action, nextStatus, actions)) {
        return json(400, { error: { code: 'ACTION_TRANSITION_BLOCKED', message: 'A prerequisite action must be resolved first.' } })
      }
    }

    const updated = {
      ...audit,
      actions: actions.map(item => {
        if (item.id !== actionId) return item
        const next = { ...item }
        if (nextStatus !== undefined) {
          next.lifecycleStatus = nextStatus
          next.status = nextStatus === 'resolved' ? 'resolved' : nextStatus === 'in_progress' ? 'in_progress' : item.status
        }
        if (owner !== undefined || implementationNotes !== undefined) {
          next.work = {
            originatingFindingId: item.work?.originatingFindingId ?? item.issueId,
            originatingAuditId: item.work?.originatingAuditId ?? audit.id,
            evidenceLinks: item.work?.evidenceLinks ?? [],
            ...item.work,
            ...(owner !== undefined ? { owner } : {}),
            ...(implementationNotes !== undefined ? { implementationNotes } : {}),
          }
        }
        return next
      }),
    }

    // saveAudit enforces that the audit's website belongs to this
    // workspace, so an action can only be edited on the tenant's own audit.
    await repository.saveAudit(session, updated)
    return json(200, { audit: updated })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The action could not be updated.'
    const status = message === 'AUDIT_NOT_RELEASED' ? 409 : 500
    return json(status, { error: { code: message, message: 'The action could not be updated.' } })
  }
}
