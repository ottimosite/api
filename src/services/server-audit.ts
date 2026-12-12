import type { Audit, AuditResult, AuditIssue, Category, Severity, AuditStats, Effort, AuditCheckSummary, AuditCheckSummaryStatus } from '@ottimo/contracts'
import type { AuditJob } from './persistence'
import { calculateHealth } from '@ottimo/engine/core'
import { aggregateFindings } from '@ottimo/engine/core'
import { buildOptimizationActions } from '@ottimo/engine/core'
import { compareAudits, fingerprintFor } from '@ottimo/engine/core'
import type { RegressionRisk } from '@ottimo/engine/core'
import { buildWebsiteHealthModel } from '@ottimo/engine/core'
import { buildSiteIntelligence, summariseSearchVisibility, summariseSocial, summariseTechnology } from '@ottimo/engine/core'
import type { AuditEvidence, AuditFinding, AuditReport, AuditProgress } from '@ottimo/engine/core'

/**
 * Criteria whose observation comes from a file fetched once per origin,
 * not from each page: the collector caches the AI-readiness profile per
 * origin (collector.ts getAiReadiness) and attaches the same profile to
 * every page snapshot, so rules.ts emits these checks once per page
 * report with an identical outcome. Counting them per page would claim
 * e.g. "llms.txt passed on 10 of 10 pages" for a single fetch, so they
 * are aggregated from the first successful page's observation only —
 * pagesPassed is out of 1. sitemap-declared is NOT in this set: it also
 * reads each page's own sitemap link, so it can genuinely vary per page.
 * structured-data-* are per-page too (each page's own JSON-LD).
 */
const SITE_LEVEL_CRITERIA = new Set(['llms-txt-present', 'llms-txt-content', 'robots-ai-crawlers'])

/**
 * Passed-checks inventory (item 8): the engine's per-page checks,
 * aggregated to one entry per distinct criterion. One entry per
 * criterion, never per-page records.
 *
 * Semantics, defined once here:
 * - A page contributes at most one observation per criterion (the first
 *   if a report ever carried it twice). 'not_applicable' observations
 *   (e.g. structured-data-valid on a page with no JSON-LD) do not count
 *   — the check does not apply there — and a criterion observed only as
 *   'not_applicable' is omitted from the inventory entirely.
 * - status 'passed' ONLY when the check passed on every page where it
 *   ran measurably and never failed; 'failed' when it failed on any
 *   page (those checks already appear as findings — the inventory lists
 *   them with their counts, it does not hide them); 'mixed' when it
 *   passed on some pages and was unavailable on others; 'unavailable'
 *   when it never ran measurably on any page.
 */
export const aggregateCheckSummary = (reports: AuditReport[]): AuditCheckSummary[] => {
  const byKey = new Map<string, AuditCheckSummary>()
  const lensOrder: Category[] = ['performance', 'accessibility', 'seo', 'technical', 'ai']
  for (const report of reports) {
    const seenThisPage = new Set<string>()
    for (const check of report.checks) {
      const key = `${check.category}:${check.criterion}`
      if (seenThisPage.has(key)) continue
      seenThisPage.add(key)
      // A site-level check was measured once for the whole origin; the
      // first page's observation is the only one that counts.
      if (SITE_LEVEL_CRITERIA.has(check.criterion) && byKey.has(key)) continue
      let entry = byKey.get(key)
      if (!entry) {
        entry = { criterion: check.criterion, category: check.category, pagesPassed: 0, pagesFailed: 0, pagesUnavailable: 0, status: 'unavailable' }
        byKey.set(key, entry)
      }
      if (check.status === 'pass') entry.pagesPassed += 1
      else if (check.status === 'fail') entry.pagesFailed += 1
      else if (check.status === 'unavailable') entry.pagesUnavailable += 1
      // 'not_applicable' counts nowhere; see the doc comment above.
    }
  }
  // Axe rules only emit a check when they are violated (rules.ts), so
  // without this pass an axe criterion's denominator counted only the
  // pages it failed on. For every axe criterion seen failing (or
  // unavailable) somewhere, count the other pages from the collector's
  // recorded axe outcome: pass -> pagesPassed, incomplete ->
  // pagesUnavailable, inapplicable -> not counted (the rule does not
  // apply there). Pages where axe did not run, and audits recorded
  // before the outcome ids existed, contribute nothing — their stored
  // denominator stays as recorded rather than being guessed at.
  for (const entry of byKey.values()) {
    if (!entry.criterion.startsWith('axe-')) continue
    const ruleId = entry.criterion.slice('axe-'.length)
    for (const report of reports) {
      const counted = report.checks.some(check => check.category === entry.category && check.criterion === entry.criterion)
      if (counted) continue
      const accessibility = report.page?.accessibility
      if (!accessibility?.ran) continue
      if (accessibility.passes?.includes(ruleId)) entry.pagesPassed += 1
      else if (accessibility.incomplete?.includes(ruleId)) entry.pagesUnavailable += 1
    }
  }
  const summaries: AuditCheckSummary[] = []
  for (const entry of byKey.values()) {
    const total = entry.pagesPassed + entry.pagesFailed + entry.pagesUnavailable
    if (total === 0) continue
    const status: AuditCheckSummaryStatus = entry.pagesFailed > 0
      ? 'failed'
      : entry.pagesPassed > 0 && entry.pagesUnavailable === 0
        ? 'passed'
        : entry.pagesPassed > 0
          ? 'mixed'
          : 'unavailable'
    summaries.push({ ...entry, status })
  }
  return summaries.sort((a, b) => lensOrder.indexOf(a.category) - lensOrder.indexOf(b.category) || a.criterion.localeCompare(b.criterion))
}

interface ServerSiteAuditReport {
  run: AuditReport['run']
  requestedUrl: string
  finalUrl: string
  pages: Array<{ url: string; report: AuditReport }>
  discoveredUrls: string[]
  truncated: boolean
  discovery: {
    robotsFound: boolean
    sitemapFound: boolean
    sitemapPageCount: number
    sitemapDocuments: string[]
    sitemapUrls: string[]
    robots: { found: boolean; sitemaps: string[]; disallow: string[]; allow: string[] }
  }
  error?: AuditReport['error']
}

const categories: Category[] = ['performance', 'accessibility', 'seo', 'technical', 'ai']

const severity = (value: AuditReport['findings'][number]['severity']): Severity => value

const statsForPage = (report: AuditReport): AuditStats | undefined => {
  const page = report.page
  if (!page) return undefined
  return {
    htmlBytes: new TextEncoder().encode(page.html).length,
    imageCount: (page.html.match(/<img\b/gi) ?? []).length,
    linkCount: (page.html.match(/<a\b/gi) ?? []).length,
    title: page.title,
    language: page.language,
    performance: {
      ttfbMs: page.timing.ttfbMs, fcpMs: page.timing.fcpMs, lcpMs: page.timing.lcpMs,
      domContentLoadedMs: page.timing.domContentLoadedMs, cls: page.timing.cls, inpMs: page.timing.inpMs,
      inpSynthetic: page.timing.inpSynthetic, inpInteractions: page.timing.inpInteractions,
      mode: 'rendered-page',
    },
    discovery: {
      finalUrl: page.finalUrl, https: page.secureContext, robotsFound: false, sitemapFound: false,
      discoveredPageCount: 1, technologies: page.technology?.map(signal => signal.name) ?? [],
      technologySignals: page.technology, searchVisibility: page.searchVisibility, socialPresence: page.socialPresence,
      searchSummary: summariseSearchVisibility([page.searchVisibility]),
      technologySummary: summariseTechnology([page.technology]),
      socialSummary: summariseSocial([page.socialPresence]),
    },
    pageScope: 'single-page', source: 'live', technologySignals: page.technology,
    searchVisibility: page.searchVisibility, socialPresence: page.socialPresence,
  }
}

/**
 * Resource attribution, grouped by URL (Batch B, M4): one row per
 * resource across the pages it appears on, with its transfer summed, its
 * longest duration kept and its page count recorded — so one shared
 * chunk can no longer fill the largest/slowest lists five times over.
 * Sizes are honest: a row has a transfer only when at least one
 * occurrence carried a measured size. A defined 0 is not a measured
 * size (M4): the live worker's Chromium zeroes resource timing sizes,
 * and cross-origin rows without Timing-Allow-Origin are censored to 0
 * the same way, so 0/0 means unknown, never "0 B". `transferShare` is undefined
 * (not 0) when a row has no size, and `hasTransferSizes` is false when
 * the live worker captured no sizes at all — the panel then says
 * "size unavailable" instead of "0 B". `resourceCount` stays the
 * occurrence count: it is how many resource loads were observed.
 */
const resourcePerformanceFor = (reports: Array<{ report: AuditReport }>): NonNullable<AuditStats['resourcePerformance']> => {
  const occurrences = reports.flatMap(({ report }) => report.page?.resources.map(resource => ({ resource, pageUrl: report.page!.finalUrl })) ?? []).filter(({ resource }) => !resource.failed)
  const sizeOf = (resource: (typeof occurrences)[number]['resource']) =>
    (resource.transferSize ?? 0) > 0 ? resource.transferSize as number : resource.encodedBodySize ?? 0
  const hasSize = (resource: (typeof occurrences)[number]['resource']) =>
    (resource.transferSize ?? 0) > 0 || (resource.encodedBodySize ?? 0) > 0
  interface GroupedResource { url: string; type: string; transferBytes?: number; durationMs?: number; pageCount: number; pageUrl: string }
  const grouped = new Map<string, GroupedResource>()
  for (const { resource, pageUrl } of occurrences) {
    const current = grouped.get(resource.url)
    if (!current) {
      grouped.set(resource.url, {
        url: resource.url,
        type: resource.type || 'other',
        transferBytes: hasSize(resource) ? sizeOf(resource) : undefined,
        durationMs: resource.durationMs,
        pageCount: 1,
        pageUrl,
      })
    } else {
      if (hasSize(resource)) current.transferBytes = (current.transferBytes ?? 0) + sizeOf(resource)
      if (resource.durationMs !== undefined) current.durationMs = Math.max(current.durationMs ?? 0, resource.durationMs)
      current.pageCount += 1
    }
  }
  const rows = [...grouped.values()]
  const hasTransferSizes = occurrences.some(({ resource }) => hasSize(resource))
  const byTypeMap = new Map<string, { count: number; transferBytes?: number }>()
  for (const { resource } of occurrences) {
    const type = resource.type || 'other'
    const current = byTypeMap.get(type) ?? { count: 0, transferBytes: undefined }
    current.count += 1
    if (hasSize(resource)) current.transferBytes = (current.transferBytes ?? 0) + sizeOf(resource)
    byTypeMap.set(type, current)
  }
  const totalTransferBytes = occurrences.reduce((sum, item) => sum + sizeOf(item.resource), 0)
  const totalDurationMs = occurrences.reduce((sum, item) => sum + (item.resource.durationMs ?? 0), 0)
  const contributors = [...rows]
    .filter(row => (row.transferBytes ?? 0) > 0 || (row.durationMs ?? 0) > 0)
    .sort((a, b) => ((b.transferBytes ?? 0) + (b.durationMs ?? 0) * 10) - ((a.transferBytes ?? 0) + (a.durationMs ?? 0) * 10))
    .slice(0, 12)
    .map(row => {
      let host = 'unknown'
      try { host = new URL(row.url).host } catch { /* Keep an explicit unknown host. */ }
      return {
        pageUrl: row.pageUrl,
        url: row.url,
        type: row.type,
        host,
        transferBytes: row.transferBytes,
        durationMs: row.durationMs,
        pageCount: row.pageCount,
        transferShare: row.transferBytes !== undefined && totalTransferBytes > 0 ? Number((row.transferBytes / totalTransferBytes).toFixed(4)) : undefined,
        durationShare: row.durationMs !== undefined && totalDurationMs > 0 ? Number((row.durationMs / totalDurationMs).toFixed(4)) : undefined,
        evidence: 'measured' as const,
      }
    })

  return {
    resourceCount: occurrences.length,
    totalTransferBytes,
    hasTransferSizes,
    byType: [...byTypeMap.entries()].map(([type, value]) => ({ type, ...value })).sort((a, b) => (b.transferBytes ?? 0) - (a.transferBytes ?? 0)),
    largest: rows.filter(row => row.transferBytes !== undefined).sort((a, b) => (b.transferBytes ?? 0) - (a.transferBytes ?? 0)).slice(0, 8).map(row => ({ url: row.url, type: row.type, transferBytes: row.transferBytes, durationMs: row.durationMs, pageCount: row.pageCount })),
    slowest: rows.filter(row => row.durationMs !== undefined).sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0)).slice(0, 8).map(row => ({ url: row.url, type: row.type, transferBytes: row.transferBytes, durationMs: row.durationMs, pageCount: row.pageCount })),
    contributors,
  }
}

const measuredCategoriesFor = (report: AuditReport): Category[] => {
  const measured = new Set<Category>()
  for (const measurement of report.measurements) {
    if (measurement.status === 'measured' && categories.includes(measurement.category as Category)) measured.add(measurement.category as Category)
  }
  for (const check of report.checks) {
    if (check.status !== 'unavailable' && categories.includes(check.category as Category)) measured.add(check.category as Category)
  }
  return [...measured]
}

/**
 * Confidence is derived from the evidence the audit already carries for
 * the finding — never a fixed label. A finding whose supporting evidence
 * could not be resolved is the least certain thing the engine can report.
 * A direct observation of a specific thing (a DOM node, an axe violation,
 * a failed network resource, the document's own HTTP status) is certain;
 * a lab timing measurement varies run to run, and a server-fetched file
 * (robots.txt, llms.txt) is read, not observed in the browser, so those
 * diagnoses are less pinpointed.
 */
export const confidenceFor = (
  evidence: AuditEvidence | undefined,
): NonNullable<AuditIssue['confidence']> => {
  if (!evidence) return 'low'
  if (
    evidence.kind === 'dom' ||
    evidence.kind === 'accessibility' ||
    evidence.kind === 'network' ||
    evidence.kind === 'resource' ||
    (evidence.kind === 'http' && evidence.source === 'playwright')
  ) return 'high'
  return 'medium'
}

/**
 * Effort is derived from how many distinct places the fix touches, from
 * the finding's own scope. A site-level finding is fixed once, in one
 * site file or setting (robots.txt, sitemap, llms.txt), however many
 * pages it touches; a resource finding names one resource, so it is one
 * fix; a page finding is fixed once per affected page.
 */
export const effortFor = (
  finding: AuditFinding,
  affectedPages: number,
): Effort => {
  if (finding.scope === 'site' || finding.scope === 'resource') return 'low'
  if (affectedPages <= 1) return 'low'
  if (affectedPages <= 4) return 'medium'
  return 'high'
}

/**
 * Axe findings carry one selector per offending node, joined with ', '
 * (rules.ts), so a finding can name dozens of elements inline. Stored
 * evidence shows the first three and counts the rest, not a wall of
 * selectors — the full list stays with the engine, not the audit.
 */
const truncateSelectorList = (selector: string): string => {
  const selectors = selector.split(', ')
  if (selectors.length <= 3) return selector
  return `${selectors.slice(0, 3).join(', ')} +${selectors.length - 3} more elements`
}

export const toResult = (site: ServerSiteAuditReport): AuditResult => {
  const successfulPages = site.pages.filter(page => page.report.run.status === 'completed' && page.report.page)
  const failedPages = site.pages.filter(page => page.report.run.status === 'failed')

  if (!successfulPages.length) {
    throw new Error(site.error?.message ?? failedPages[0]?.report.error?.message ?? 'The audit engine could not complete the audit.')
  }

  const aggregated = aggregateFindings(successfulPages)
  const failedPageRecords = failedPages.map(page => ({
    url: page.url,
    code: page.report.error?.code ?? 'audit_failed',
    message: page.report.error?.message ?? 'The page audit could not be completed.',
  }))
  const partial = failedPageRecords.length > 0
  const issues: AuditIssue[] = aggregated.map(({ finding, fingerprint, affectedPages, affectedResources, occurrenceCount, evidenceIds }) => {
    const source = successfulPages
      .flatMap(page => page.report.evidence)
      .find(item => finding.evidenceIds.includes(item.id))
    return {
      id: `${finding.id}-${encodeURIComponent(fingerprint)}`,
      category: finding.category,
      severity: severity(finding.severity),
      title: finding.title,
      summary: finding.summary,
      impact: finding.impact,
      solution: finding.recommendation,
      effort: effortFor(finding, affectedPages.length),
      // Placeholder until the action queue is built below: one scale
      // (Batch B) means a finding's priority IS its action's
      // priorityScore, so the findings table and the action queue report
      // the same number. The severity map survives only as a fallback if
      // an action is ever missing — buildOptimizationActions maps every
      // issue 1:1, so that should not happen.
      priority: 0,
      status: 'open',
      criterion: finding.title,
      evidence: {
        status: source ? 'measured' as const : 'unavailable' as const,
        value: source?.value,
        unit: source?.unit,
        source: source?.source,
        details: source
          ? `${finding.summary} Affected pages: ${affectedPages.length}${source.selector ? ` Affected element: ${truncateSelectorList(source.selector)}` : ''}`
          : `The finding was recorded on ${affectedPages.length} page${affectedPages.length === 1 ? '' : 's'}, but its supporting evidence could not be resolved.`,
      },
      confidence: confidenceFor(source),
      affectedPages,
      affectedResources,
      occurrenceCount,
      evidenceCount: evidenceIds.length,
      fingerprint,
      standards: finding.category === 'accessibility' ? ['WCAG 2.2 AA'] : finding.category === 'performance' ? ['Core Web Vitals'] : finding.category === 'seo' ? ['Technical SEO'] : undefined,
    }
  })

  const actions = buildOptimizationActions(issues)
  // One scale (Batch B): a finding's priority is its action's
  // priorityScore, matched by issueId — the numbers then match by
  // construction, and the export (which sorts issues by priority) picks
  // the new value up automatically.
  const actionByIssueId = new Map(actions.map(action => [action.issueId, action]))
  for (const issue of issues) {
    const action = actionByIssueId.get(issue.id)
    if (action) issue.priority = action.priorityScore
  }
  const checkSummary = aggregateCheckSummary(successfulPages.map(page => page.report))
  const health = calculateHealth(successfulPages.map(page => page.report), site.finalUrl)
  const first = successfulPages[0].report
  const firstPage = first.page
  const scores = categories.map(category => {
    const item = health.categoryScores.find(candidate => candidate.category === category)
    return {
      category,
      score: item?.score,
      measurement: item?.score === undefined ? 'unavailable' as const : 'measured' as const,
    }
  })

  const siteIntelligence = buildSiteIntelligence({ pages: successfulPages.map(({ report }) => ({ url: report.page!.finalUrl, performance: statsForPage(report)?.performance, searchVisibility: report.page!.searchVisibility, technology: report.page!.technology, socialPresence: report.page!.socialPresence })) })
  const healthModel = buildWebsiteHealthModel({
    websiteUrl: site.finalUrl,
    pages: successfulPages.map(({ report }) => ({
      url: report.page!.finalUrl,
      title: report.page!.title,
      stats: statsForPage(report),
      measuredCategories: measuredCategoriesFor(report),
    })),
    issues,
    actions,
    generatedAt: site.run.completedAt,
    siteIntelligence,
  })
  const firstStats = statsForPage(first)
  const resourcePerformance = resourcePerformanceFor(successfulPages)

  return {
    score: health.score,
    health,
    partial,
    // Crawl coverage (issue #365): the engine's truncated flag and the
    // discovered/measured counts must survive into the saved result, or
    // the report cannot tell 10 measured of 10 discovered from 10 of 250.
    truncated: site.truncated,
    failedPages: failedPageRecords,
    scores,
    issues,
    actions,
    checkSummary,
    healthModel,
    durationMs: site.run.durationMs,
    standards: ['WCAG 2.2 AA', 'Core Web Vitals', 'Technical SEO'],
    stats: {
      ...firstStats,
      resourcePerformance,
      discovery: {
        ...firstStats?.discovery,
        finalUrl: site.finalUrl,
        https: site.finalUrl.startsWith('https:'),
        robotsFound: site.discovery.robotsFound,
        sitemapFound: site.discovery.sitemapFound,
        sitemapPageCount: site.discovery.sitemapPageCount,
        discoveredPageCount: site.discoveredUrls.length,
        measuredPageCount: successfulPages.length,
        technologies: summariseTechnology(successfulPages.map(page => page.report.page?.technology)).signals.map(signal => signal.name),
        technologySignals: summariseTechnology(successfulPages.map(page => page.report.page?.technology)).signals,
        searchVisibility: firstPage?.searchVisibility,
        socialPresence: firstPage?.socialPresence,
        searchSummary: summariseSearchVisibility(successfulPages.map(page => page.report.page?.searchVisibility)),
        technologySummary: summariseTechnology(successfulPages.map(page => page.report.page?.technology)),
        socialSummary: summariseSocial(successfulPages.map(page => page.report.page?.socialPresence)),
      },
      pageScope: 'site-crawl',
      source: 'live',
      technologySignals: firstPage?.technology,
      searchVisibility: firstPage?.searchVisibility,
      socialPresence: firstPage?.socialPresence,
    },
  }
}

/**
 * Wire the comparison into a completed audit (L6): when the website has
 * a previous completed audit, populate `comparison` from compareAudits
 * and fold regression risk into the stored action priorities — a
 * regressed finding at high/critical severity is high risk, any other
 * regressed finding medium, mirroring the mapping Recommendations used
 * to apply at render time. Actions are rebuilt with that risk and each
 * issue's priority is reset to its action's priorityScore, keeping the
 * one scale (Batch B): the stored numbers already include the
 * regression factor, so no reader recomputes them. Existing action
 * fields (lifecycle, dependencies, work) survive the rebuild — only
 * priority and priorityScore are replaced. With no previous audit (or
 * the same audit) the audit is returned unchanged and carries no
 * comparison. Verification weights are untouched: whether "reach 100"
 * needs different weights is Adrian's open question.
 */
export const applyAuditComparison = (audit: Audit, previous: Audit | undefined): Audit => {
  if (!previous || previous.id === audit.id) return audit
  const comparison = compareAudits(previous, audit)
  const regressionRiskByIssueId: Record<string, RegressionRisk> = {}
  for (const issue of audit.issues) {
    const change = comparison.changes.find(item => item.fingerprint === fingerprintFor(issue))
    if (!change || change.type !== 'regressed') continue
    regressionRiskByIssueId[issue.id] = change.currentSeverity === 'critical' || change.currentSeverity === 'high' ? 'high' : 'medium'
  }
  const existingByIssueId = new Map((audit.actions ?? []).map(action => [action.issueId, action]))
  const actions = buildOptimizationActions(audit.issues, { regressionRiskByIssueId })
    .map(rebuilt => {
      const existing = existingByIssueId.get(rebuilt.issueId)
      return existing ? { ...existing, priority: rebuilt.priority, priorityScore: rebuilt.priorityScore } : rebuilt
    })
    .sort((a, b) => b.priorityScore - a.priorityScore || a.title.localeCompare(b.title))
  const actionByIssueId = new Map(actions.map(action => [action.issueId, action]))
  const issues = audit.issues.map(issue => {
    const action = actionByIssueId.get(issue.id)
    return action ? { ...issue, priority: action.priorityScore } : issue
  })
  return { ...audit, comparison, issues, actions }
}

export interface AuditJobResponse {
  id: string
  websiteId: string
  state: 'audit_queued' | 'audit_running' | 'audit_ready' | 'audit_failed_retryable'
  createdAt: string
  updatedAt: string
  auditId?: string
  error?: { code: string; message: string; retryable: boolean }
  progress?: AuditProgress
}

export class AuthenticationRequiredError extends Error {
  constructor(message = 'Authentication is required.') {
    super(message)
    this.name = 'AuthenticationRequiredError'
  }
}

export class ServerAuditProvider {
  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(path, {
      ...init,
      headers: { 'content-type': 'application/json', ...init.headers },
    })

    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new Error(`Ottimo received an unreadable response (HTTP ${response.status}).`)
    }

    if (response.status === 401) {
      // A 401 is a dead session, not a broken audit: callers must route
      // the user to sign in and resume (issue #345, M10), never show an
      // audit-failure screen for it.
      const message = typeof payload === 'object' && payload !== null && 'error' in payload && typeof payload.error === 'object' && payload.error !== null && 'message' in payload.error
        ? String(payload.error.message)
        : 'Authentication is required.'
      throw new AuthenticationRequiredError(message)
    }

    if (!response.ok) {
      const message = typeof payload === 'object' && payload !== null && 'error' in payload && typeof payload.error === 'object' && payload.error !== null && 'message' in payload.error
        ? String(payload.error.message)
        : `The audit service returned HTTP ${response.status}.`
      throw new Error(message)
    }

    return payload as T
  }

  async listAudits(): Promise<{ audits: import('@ottimo/contracts').Audit[]; websites: import('@ottimo/contracts').Website[]; activeJobs: AuditJob[] }> {
    return this.request('/.netlify/functions/audits-list')
  }

  async startAudit(websiteId: string, selectedCategories: string[] = []): Promise<{ jobId: string; state: AuditJobResponse['state']; websiteId: string }> {
    return this.request('/.netlify/functions/audit-start', {
      method: 'POST',
      body: JSON.stringify({ websiteId, categories: selectedCategories }),
    })
  }

  /**
   * Start an audit for a URL that may not have a website record yet. The
   * server creates the record for this workspace when no website with that
   * canonical URL exists, honouring the audit setup promise.
   */
  async startAuditForUrl(url: string, selectedCategories: string[] = []): Promise<{ jobId: string; state: AuditJobResponse['state']; websiteId: string }> {
    return this.request('/.netlify/functions/audit-start', {
      method: 'POST',
      body: JSON.stringify({ url, categories: selectedCategories }),
    })
  }

  async addWebsite(name: string, url: string): Promise<{ website: import('@ottimo/contracts').Website }> {
    return this.request('/.netlify/functions/websites-add', {
      method: 'POST',
      body: JSON.stringify({ name, url }),
    })
  }

  /**
   * Remove a website from the workspace (S6). The server deletes only the
   * website record: the website's audits are kept and stay listed and
   * readable in the Audits list under their own URL.
   */
  async deleteWebsite(websiteId: string): Promise<{ deleted: boolean; websiteId: string }> {
    return this.request('/.netlify/functions/websites-delete', {
      method: 'POST',
      body: JSON.stringify({ websiteId }),
    })
  }

  /**
   * Rename a website (S6). Name-only: the URL is the canonical dedupe key,
   * so a URL change goes through remove + re-add.
   */
  async renameWebsite(websiteId: string, name: string): Promise<{ website: import('@ottimo/contracts').Website }> {
    return this.request('/.netlify/functions/websites-rename', {
      method: 'POST',
      body: JSON.stringify({ websiteId, name }),
    })
  }

  async getAuditStatus(jobId: string): Promise<AuditJobResponse> {
    return this.request('/.netlify/functions/audit-status?jobId=' + encodeURIComponent(jobId))
  }

  async getAudit(auditId: string): Promise<import('@ottimo/contracts').Audit> {
    return this.request('/.netlify/functions/audit-get?id=' + encodeURIComponent(auditId))
  }

  /**
   * Shareable report links (S12): one active link per audit, 30-day
   * expiry, revocable. The owner endpoints need the session (401s route
   * the user to sign in, as for every other provider call); the public
   * read is a separate function, getSharedAudit, below.
   */
  async createShare(auditId: string): Promise<{ url: string; expiresAt: string }> {
    return this.request('/.netlify/functions/audit-share-create', {
      method: 'POST',
      body: JSON.stringify({ auditId }),
    })
  }

  async getShareStatus(auditId: string): Promise<{ active: boolean; url?: string; expiresAt?: string }> {
    return this.request('/.netlify/functions/audit-share-create?auditId=' + encodeURIComponent(auditId))
  }

  async revokeShare(auditId: string): Promise<{ revoked: boolean }> {
    return this.request('/.netlify/functions/audit-share-revoke', {
      method: 'POST',
      body: JSON.stringify({ auditId }),
    })
  }

  /**
   * Persist an action edit (lifecycle transition and/or work context) to
   * the server copy of the audit. Action edits used to write to browser
   * localStorage only, so they never survived a different browser and
   * were invisible to anything reading the server audit.
   */
  async updateAction(
    auditId: string,
    actionId: string,
    changes: { lifecycleStatus?: string; owner?: string; implementationNotes?: string },
  ): Promise<{ audit: import('@ottimo/contracts').Audit }> {
    return this.request('/.netlify/functions/audit-action-update', {
      method: 'POST',
      body: JSON.stringify({ auditId, actionId, ...changes }),
    })
  }
}

/**
 * Public shared-report read (S12): no session — the token in the URL is
 * the only credential. Any failure surfaces as the server's plain
 * "link is not available" message, which SharedAuditView shows verbatim
 * for unknown, expired and revoked links alike.
 */
export async function getSharedAudit(token: string): Promise<{ audit: Audit; websiteName: string }> {
  const response = await fetch('/.netlify/functions/audit-share-get?token=' + encodeURIComponent(token))
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error('This shared report link is not available. It may have expired or been revoked.')
  }
  if (!response.ok) {
    const message = typeof payload === 'object' && payload !== null && 'error' in payload && typeof payload.error === 'object' && payload.error !== null && 'message' in payload.error
      ? String(payload.error.message)
      : 'This shared report link is not available. It may have expired or been revoked.'
    throw new Error(message)
  }
  return payload as { audit: Audit; websiteName: string }
}
