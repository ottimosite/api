import { runSiteAudit } from '../../src/services/site-audit-runner'
import { applyAuditComparison, toResult } from '../../src/services/server-audit'
import { recordAuditAttempt } from '../../src/services/audit-usage'
import { createSupabaseStorageAdapter } from '../../src/services/supabase-storage'
import { SupabaseWorkspaceRepository, sqlWebsiteSource } from '../../src/services/supabase-tenant-repository'
import { TenantRepository, type AuditJob } from '../../src/services/persistence'
import { transitionLifecycle } from '../../src/services/account-lifecycle'
import { auditCategories, auditJobError } from '../../src/services/audit-jobs'
import type { AuditCategory } from '@ottimo/contracts'

const sameSecret = (provided: string | null, expected: string): boolean => {
  if (!provided || provided.length !== expected.length) return false
  let difference = 0
  for (let index = 0; index < expected.length; index += 1) {
    difference |= provided.charCodeAt(index) ^ expected.charCodeAt(index)
  }
  return difference === 0
}

export default async (request: Request) => {
  if (request.method !== 'POST') return new Response('Method not allowed.', { status: 405 })

  const workerSecret = process.env.OTTIMO_AUDIT_WORKER_SECRET
  if (!workerSecret || !sameSecret(request.headers.get('x-ottimo-worker-secret'), workerSecret)) {
    console.warn('[audit-site-background] rejected invocation: worker secret mismatch')
    return new Response('Not found.', { status: 404 })
  }

  const supabaseUrl = process.env.SUPABASE_URL
  const secretKey = process.env.SUPABASE_SECRET_KEY
  if (!supabaseUrl || !secretKey) {
    console.error('[audit-site-background] audit worker is not configured')
    return new Response('Audit worker is not configured.', { status: 503 })
  }

  let input: {
    jobId?: string
    userId?: string
    tenantId?: string
    websiteId?: string
    categories?: AuditCategory[]
  }
  try {
    input = await request.json() as typeof input
  } catch {
    return new Response('Invalid worker payload.', { status: 400 })
  }

  if (!input.jobId || !input.userId || !input.tenantId || !input.websiteId) {
    return new Response('Invalid worker payload.', { status: 400 })
  }

  const principal = { userId: input.userId, tenantId: input.tenantId }
  const workspaceRepository = new SupabaseWorkspaceRepository({ url: supabaseUrl, secretKey })
  // The save-time WEBSITE_ACCESS_DENIED check in TenantRepository.saveAudit
  // reads the same SQL website source as audits-list: the tenant_state
  // websites envelope is never written, so checking against it rejected
  // every completed audit.
  const storage = createSupabaseStorageAdapter({ url: supabaseUrl, secretKey })
  const repository = new TenantRepository(
    storage,
    sqlWebsiteSource(workspaceRepository),
  )
  console.log(`[audit-site-background] starting job ${input.jobId} for website ${input.websiteId}`)
  const job = await repository.getAuditJob(principal, input.jobId)
  if (!job || job.websiteId !== input.websiteId) {
    console.warn(`[audit-site-background] job ${input.jobId} not found or website mismatch`)
    return new Response('Not found.', { status: 404 })
  }
  if (job.state === 'audit_ready') {
    console.log(`[audit-site-background] job ${job.id} already complete; ignoring duplicate invocation`)
    return new Response(null, { status: 202 })
  }
  if (job.state === 'audit_running') {
    // A duplicate invocation (for example a second audit-start while the
    // first worker is still running) must not re-run the start_audit
    // transition — from audit_running it would throw and mark the live
    // job as failed.
    console.log(`[audit-site-background] job ${job.id} already running; ignoring duplicate invocation`)
    return new Response(null, { status: 202 })
  }

  const website = await workspaceRepository.findWebsite(input.tenantId, input.websiteId)
  if (!website) {
    console.warn(`[audit-site-background] website ${input.websiteId} not found for job ${job.id}`)
    const failed = { ...job, ...auditJobError(new Error('WEBSITE_NOT_FOUND')) }
    await repository.saveAuditJob(principal, failed)
    return new Response(null, { status: 202 })
  }

  try {
    let lifecycle = await repository.getLifecycle(principal)
    if (!lifecycle) throw new Error('LIFECYCLE_NOT_INITIALIZED')

    if (lifecycle.audit === 'audit_ready') {
      await repository.saveAuditJob(principal, { ...job, state: 'audit_ready', updatedAt: new Date().toISOString(), auditId: job.auditId ?? job.id })
      return new Response(null, { status: 202 })
    }

    if (job.state === 'audit_failed_retryable') {
      lifecycle = transitionLifecycle(lifecycle, 'retry_audit')
      await repository.saveLifecycle(principal, lifecycle)
    }

    let runningJob: AuditJob
    if (lifecycle.audit === 'audit_running') {
      // A previous invocation already moved the lifecycle to running but
      // its job write did not land; resume the engine instead of failing
      // the start_audit transition.
      console.log(`[audit-site-background] job ${job.id} resuming: lifecycle already running`)
      runningJob = { ...job, state: 'audit_running', updatedAt: lifecycle.updatedAt }
      await repository.saveAuditJob(principal, runningJob)
    } else {
      lifecycle = transitionLifecycle(lifecycle, 'start_audit')
      await repository.saveLifecycle(principal, lifecycle)
      runningJob = { ...job, state: 'audit_running', updatedAt: lifecycle.updatedAt }
      await repository.saveAuditJob(principal, runningJob)
    }
    console.log(`[audit-site-background] job ${job.id} running`)

    const categories = Array.isArray(input.categories) && input.categories.length
      ? input.categories.filter(category => auditCategories.includes(category))
      : auditCategories
    const report = await runSiteAudit(website.url, categories, {
      maxPages: 10,
      // Real progress for the run page: the engine reports each page
      // as it lands, and the worker writes it into the job so the
      // 2-second audit-status poll carries it. Best-effort — a failed
      // progress write is logged and the run continues.
      onProgress: async (progress) => {
        try {
          await repository.saveAuditJob(principal, { ...runningJob, progress, updatedAt: new Date().toISOString() })
        } catch (progressError) {
          console.error(`[audit-site-background] job ${job.id} could not save progress`, progressError)
        }
      },
    })
    console.log(`[audit-site-background] job ${job.id} engine finished: status ${report.run.status}, duration ${report.run.durationMs}ms`)
    if (report.run.status !== 'completed') {
      throw new Error(report.error?.message ?? 'The audit engine could not complete the audit.')
    }

    const result = toResult(report)
    // Comparison wiring (L6) happens here, at completion, not in
    // persistence.saveAudit: that path also serves action-update
    // re-saves, where recomputing would wipe lifecycle edits. The
    // previous audit is the latest saved audit for this website other
    // than this job's own. Best-effort like usage metering below: a
    // failed lookup saves the audit without a comparison rather than
    // failing a completed run.
    let previousAudit
    try {
      const previousAudits = await repository.listAuditsForWebsite(principal, website.id)
      previousAudit = previousAudits
        .filter(candidate => candidate.id !== job.id && candidate.createdAt < job.createdAt)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
    } catch (comparisonError) {
      console.error(`[audit-site-background] job ${job.id} could not load the previous audit for comparison`, comparisonError)
    }
    await repository.saveAudit(principal, applyAuditComparison({
      id: job.id,
      websiteId: website.id,
      url: website.url,
      createdAt: job.createdAt,
      ...result,
    }, previousAudit))

    const completedLifecycle = transitionLifecycle(lifecycle, 'complete_audit')
    await repository.saveLifecycle(principal, completedLifecycle)
    await repository.saveAuditJob(principal, {
      ...runningJob,
      state: 'audit_ready',
      updatedAt: completedLifecycle.updatedAt,
      auditId: job.id,
      error: undefined,
    })
    console.log(`[audit-site-background] job ${job.id} completed, audit ${job.id} saved`)

    // M6 metering, Paladin F6: the attempt counts whether the run
    // completed, came back partial or failed. audit-start already
    // recorded this job id at queue time; recording again here is the
    // same idempotent slot and covers jobs queued before that landed.
    // Best-effort: the audit is already saved and delivered, so a
    // usage-write failure must not fail the run.
    try {
      await recordAuditAttempt(storage, input.tenantId, job.id, new Date(job.createdAt))
    } catch (usageError) {
      console.error(`[audit-site-background] job ${job.id} could not record monthly usage`, usageError)
    }

    return new Response(null, { status: 202 })
  } catch (error) {
    // Marking the job failed must not mask the original error: if the
    // failure write itself fails (as happened in the 21:05 retest, where
    // the job stayed queued after the worker crashed), log it and still
    // surface the original error.
    console.error(`[audit-site-background] job ${job.id} failed`, error)
    const failedAt = new Date().toISOString()
    try {
      const failed = { ...job, ...auditJobError(error, failedAt) }
      await repository.saveAuditJob(principal, failed)

      const lifecycle = await repository.getLifecycle(principal)
      if (lifecycle?.audit === 'audit_running') {
        await repository.saveLifecycle(principal, transitionLifecycle(lifecycle, 'fail_audit_retryable', failedAt))
      }
    } catch (markError) {
      console.error(`[audit-site-background] job ${job.id} could not be marked failed`, markError)
    }

    throw error
  }
}

export const config = {
  background: true,
}
