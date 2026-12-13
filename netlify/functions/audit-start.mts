import { createSupabaseStorageAdapter } from '../../src/services/supabase-storage'
import { SupabaseRequestAuthenticator } from '../../src/services/supabase-auth'
import { SupabaseWorkspaceRepository } from '../../src/services/supabase-tenant-repository'
import { queueAuditJob, normaliseAuditCategories, createAuditRepository, findActiveAuditJob, isStaleAuditJob, recoverStaleAuditJob, STALE_AUDIT_JOB_MS } from '../../src/services/audit-jobs'
import { transitionLifecycle } from '../../src/services/account-lifecycle'
import { canonicaliseUrl } from '../../src/lib/validation'
import { DurableRateLimiter } from '../../src/services/durable-rate-limit'
import { clientIp } from '../../src/services/supabase-email-auth'
import { getMonthlyAuditCount, recordAuditAttempt, secondsUntilNextMonth } from '../../src/services/audit-usage'
import {
  getWorkspacePlan,
  monthlyLimitMessageFor,
  planLimitsFor,
  websiteLimitMessageFor,
} from '../../src/services/billing-plans'

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
})

// M6 metering + Paladin F3/F6: durable per-IP burst guard (30 starts an
// hour, shared across instances) on top of the per-tenant monthly cap.
// Attempts — including failed and partial runs — count against that cap
// (recordAuditAttempt at queue time below).

export default async (request: Request) => {
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed.' })

  const supabaseUrl = process.env.SUPABASE_URL
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY
  const secretKey = process.env.SUPABASE_SECRET_KEY
  const workerSecret = process.env.OTTIMO_AUDIT_WORKER_SECRET
  if (!supabaseUrl || !publishableKey || !secretKey || !workerSecret) {
    return json(503, { error: { code: 'AUDIT_SERVICE_NOT_CONFIGURED', message: 'Audit service is not configured.' } })
  }

  // Burst guard on the calling IP, keyed by Netlify's verified client
  // IP so x-forwarded-for spoofing cannot dodge it. Runs before auth so
  // a script hammering the endpoint is stopped cheaply.
  const burstAllowed = await new DurableRateLimiter({ url: supabaseUrl, secretKey }).allow({
    bucket: 'audit-start-ip', key: clientIp(request), maxRequests: 30, windowSeconds: 3600,
  })
  if (!burstAllowed) {
    return json(
      429,
      {
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many audit requests from this connection. Please wait a few minutes and try again.',
        },
      },
      { 'retry-after': '3600' },
    )
  }

  try {
    const input = await request.json() as { websiteId?: string; url?: string; categories?: unknown }
    const hasWebsiteId = typeof input.websiteId === 'string' && input.websiteId.trim()
    const hasUrl = typeof input.url === 'string' && input.url.trim()
    if (!hasWebsiteId && !hasUrl) {
      return json(400, { error: { code: 'INVALID_WEBSITE', message: 'A websiteId or a URL is required.' } })
    }

    const workspaceRepository = new SupabaseWorkspaceRepository({ url: supabaseUrl, secretKey })
    const authenticator = new SupabaseRequestAuthenticator(
      { url: supabaseUrl, publishableKey },
      userId => workspaceRepository.resolveTenant(userId),
    )
    const session = await authenticator.verify(request)
    if (!session) return json(401, { error: { code: 'AUTHENTICATION_REQUIRED', message: 'Authentication is required.' } })

    // M5 billing: the workspace's plan decides its caps — M6's numbers are
    // the free tier. The storage adapter is created here, before the
    // website resolution, because the bare-URL path enforces the site cap
    // and the monthly cap below both read through it.
    const storage = createSupabaseStorageAdapter({ url: supabaseUrl, secretKey })
    const billing = await getWorkspacePlan(storage, session.tenantId)
    const limits = planLimitsFor(billing.plan)

    // A website id must already belong to the workspace. A bare URL honours
    // the audit setup promise — "A website record will be created
    // automatically when you run the audit" — by creating the record for
    // this workspace when no website with that canonical URL exists yet
    // (createWebsite dedupes by canonical URL, so a re-audit reuses it).
    let website: Awaited<ReturnType<typeof workspaceRepository.findWebsite>>
    if (hasWebsiteId) {
      website = await workspaceRepository.findWebsite(session.tenantId, input.websiteId as string)
      if (!website) return json(404, { error: { code: 'WEBSITE_NOT_FOUND', message: 'The requested website is not available.' } })
    } else {
      const canonicalUrl = canonicaliseUrl(input.url as string)
      if (!canonicalUrl) return json(400, { error: { code: 'INVALID_WEBSITE', message: 'A valid http(s) URL is required.' } })
      // M6 metering (M5: plan-aware): a bare URL auto-creates a website
      // record, so the per-plan site cap has to be enforced here too, not
      // just in websites-add. A URL the workspace already has is a
      // re-audit, not a new site: the existing record is reused and the
      // cap never fires for it — the cap counts distinct sites only.
      const existingWebsites = await workspaceRepository.listWebsites(session.tenantId)
      const existing = existingWebsites.find(site => canonicaliseUrl(site.url) === canonicalUrl)
      if (existing) {
        website = existing
      } else {
        if (existingWebsites.length >= limits.maxWebsitesPerWorkspace) {
          return json(429, { error: { code: 'WEBSITE_LIMIT_REACHED', message: websiteLimitMessageFor(limits) } })
        }
        website = await workspaceRepository.createWebsite(
          session.tenantId,
          session.userId,
          new URL(canonicalUrl).hostname.slice(0, 160),
          canonicalUrl,
        )
      }
    }

    const repository = createAuditRepository(storage)
    const now = new Date()
    const nowIso = now.toISOString()

    // Idempotency: a resubmitted audit — for example when the run page
    // remounts — must not queue a duplicate. A fresh active job for this
    // website is returned as-is; a stale one is recovered first so a
    // fresh audit can be queued (queueAuditJob uses retry_audit from the
    // failed state the recovery leaves behind).
    const activeJob = await findActiveAuditJob(repository, session, website.id)
    if (activeJob) {
      if (isStaleAuditJob(activeJob, now)) {
        console.log(`[audit-start] recovering stale audit job ${activeJob.id} for website ${website.id}`)
        await recoverStaleAuditJob(repository, session, activeJob, nowIso)
      } else {
        console.log(`[audit-start] reusing active audit job ${activeJob.id} for website ${website.id}`)
        return json(202, { jobId: activeJob.id, state: activeJob.state, websiteId: website.id })
      }
    } else {
      // No latest-job pointer for this website. The tenant lifecycle may
      // still be stuck queued/running from a job queued before the pointer
      // existed (or for another website): recover it by age so a fresh
      // audit is not blocked behind a dead job forever, and refuse only
      // while a genuinely recent audit is still in flight.
      const lifecycle = await repository.getLifecycle(session)
      if (lifecycle && (lifecycle.audit === 'audit_queued' || lifecycle.audit === 'audit_running')) {
        if (now.getTime() - new Date(lifecycle.updatedAt).getTime() > STALE_AUDIT_JOB_MS) {
          console.log(`[audit-start] recovering stale audit lifecycle for tenant ${session.tenantId}`)
          await repository.saveLifecycle(session, transitionLifecycle(lifecycle, 'fail_audit_retryable', nowIso))
        } else {
          return json(409, { error: { code: 'AUDIT_ALREADY_RUNNING', message: 'An audit is already running for this workspace.' } })
        }
      }
    }

    // M6 metering (M5: the cap is the workspace's plan limit), revised
    // by Paladin F6: attempts count, not just completed audits. A
    // failing target burns up to 300s of worker per run; counting only
    // completed non-partial audits made function-minute exhaustion
    // cheap. The attempt is recorded at queue time below (idempotent on
    // job id, so the worker's completion record is the same slot and a
    // retry of the same job is not charged twice). Checked here, after
    // active-job reuse, so resubmitting a running audit still returns
    // 202 instead of a cap error.
    const usedThisMonth = await getMonthlyAuditCount(storage, session.tenantId)
    if (limits.auditsPerMonth !== null && usedThisMonth >= limits.auditsPerMonth) {
      return json(
        429,
        { error: { code: 'AUDIT_MONTHLY_LIMIT_REACHED', message: monthlyLimitMessageFor(limits) } },
        { 'retry-after': String(secondsUntilNextMonth()) },
      )
    }

    const { job } = await queueAuditJob(repository, session, website.id, normaliseAuditCategories(input.categories), nowIso)
    await recordAuditAttempt(storage, session.tenantId, job.id, now)
    console.log(`[audit-start] queued audit job ${job.id} for website ${website.id}`)

    const origin = process.env.URL ?? new URL(request.url).origin
    const invocation = await fetch(origin.replace(/\/+$/, '') + '/.netlify/functions/audit-site-background', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-ottimo-worker-secret': workerSecret,
      },
      body: JSON.stringify({
        jobId: job.id,
        userId: session.userId,
        tenantId: session.tenantId,
        websiteId: website.id,
        categories: normaliseAuditCategories(input.categories),
      }),
    })
    console.log(`[audit-start] worker invocation for job ${job.id} returned HTTP ${invocation.status}`)

    if (!invocation.ok) {
      console.error(`[audit-start] worker invocation failed for job ${job.id}: HTTP ${invocation.status}`)
      const failedAt = new Date().toISOString()
      const failed = { ...job, state: 'audit_failed_retryable' as const, updatedAt: failedAt, error: { code: 'AUDIT_WORKER_UNAVAILABLE', message: 'The audit worker could not be started.', retryable: true } }
      await repository.saveAuditJob(session, failed)
      const lifecycle = await repository.getLifecycle(session)
      if (lifecycle?.audit === 'audit_queued') {
        await repository.saveLifecycle(session, transitionLifecycle(lifecycle, 'fail_audit_retryable', failedAt))
      }
      return json(503, { error: { code: 'AUDIT_WORKER_UNAVAILABLE', message: 'The audit worker could not be started.' } })
    }

    return json(202, {
      jobId: job.id,
      state: 'audit_queued',
      websiteId: website.id,
    })
  } catch (error) {
    console.error('[audit-start] failed to queue audit', error)
    const message = error instanceof Error ? error.message : 'The audit could not be queued.'
    const status = message === 'AUTHENTICATION_REQUIRED' ? 401
      : message.startsWith('LIFECYCLE_') ? 409
      : 500
    return json(status, { error: { code: message, message: 'The audit could not be queued.' } })
  }
}
