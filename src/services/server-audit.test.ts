import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyAuditComparison, AuthenticationRequiredError, ServerAuditProvider, toResult } from './server-audit'
import type { Audit, AuditIssue } from '@ottimo/contracts'
import type { ServerSiteAuditReport } from './site-audit-runner'
import type { AuditCheck, AuditCategory, AuditEvidence, AuditFinding, AuditReport, PageSnapshot, ResourceSnapshot } from '@ottimo/engine/core'

const check = (id: string, category: AuditCategory): AuditCheck => ({
  id,
  category,
  criterion: `${id} criterion`,
  status: 'pass',
  message: 'Passed',
  evidenceIds: [],
})

const page = (url: string, title: string): PageSnapshot => ({
  requestedUrl: url,
  finalUrl: url,
  status: 200,
  statusText: 'OK',
  contentType: 'text/html',
  redirectChain: [],
  html: '<!doctype html><title>Test</title><h1>Hello</h1>',
  title,
  language: 'en',
  secureContext: true,
  timing: { ttfbMs: 100, fcpMs: 500, lcpMs: 1200, domContentLoadedMs: 400, loadMs: 1000 },
  resources: [],
  requestFailures: [],
  accessibility: { violations: [] },
})

const report = (url: string, checks: AuditCheck[], status: 'completed' | 'failed' = 'completed', error?: AuditReport['error']): AuditReport => ({
  engineVersion: 'test',
  run: {
    id: `run-${url}`,
    status,
    startedAt: '2026-09-25T20:00:00.000Z',
    completedAt: '2026-09-25T20:00:01.000Z',
    durationMs: 1000,
  },
  page: status === 'completed' ? page(url, 'Test') : undefined,
  measurements: [],
  checks,
  findings: [],
  evidence: [],
  error,
})

const resource = (url: string, type: string, overrides: Partial<ResourceSnapshot> = {}): ResourceSnapshot => ({ url, type, ...overrides })

const reportWithResources = (url: string, checks: AuditCheck[], resources: ResourceSnapshot[]): AuditReport => {
  const base = report(url, checks)
  return { ...base, page: base.page ? { ...base.page, resources } : undefined }
}

const evidence = (
  id: string,
  kind: AuditEvidence['kind'],
  source: AuditEvidence['source'],
  selector?: string,
): AuditEvidence => ({
  id,
  category: 'seo',
  kind,
  description: 'Test evidence',
  source,
  url: 'https://example.com',
  selector,
  observedAt: '2026-09-25T20:00:00.000Z',
})

const finding = (overrides: Partial<AuditFinding> & { id: string }): AuditFinding => ({
  category: 'seo',
  severity: 'high',
  title: 'Test finding',
  summary: 'Test summary',
  impact: 'Test impact',
  recommendation: 'Test recommendation',
  scope: 'page',
  evidenceIds: [],
  ...overrides,
})

const site = (pages: Array<{ url: string; report: AuditReport }>): ServerSiteAuditReport => ({
  chromiumVersion: '158.0.8127.0',
  run: {
    id: 'site-run',
    status: 'completed',
    startedAt: '2026-09-25T20:00:00.000Z',
    completedAt: '2026-09-25T20:00:02.000Z',
    durationMs: 2000,
  },
  requestedUrl: 'https://example.com',
  finalUrl: 'https://example.com',
  pages,
  discoveredUrls: pages.map(page => page.url),
  truncated: false,
  discovery: {
    robotsFound: true,
    sitemapFound: false,
    sitemapPageCount: 0,
    sitemapDocuments: [],
    sitemapUrls: [],
    robots: { found: true, sitemaps: [], disallow: [], allow: [] },
  },
})

describe('ServerAuditProvider authentication', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('throws AuthenticationRequiredError on a 401, never a generic audit error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ error: { code: 'AUTHENTICATION_REQUIRED', message: 'Authentication is required.' } }), { status: 401 })),
    ))
    await expect(new ServerAuditProvider().getAuditStatus('job-1')).rejects.toBeInstanceOf(AuthenticationRequiredError)
    await expect(new ServerAuditProvider().getAuditStatus('job-1')).rejects.toThrow('Authentication is required.')
  })

  it('keeps throwing plain errors for non-auth failures', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ error: { code: 'AUDIT_JOB_NOT_FOUND', message: 'The audit job was not found.' } }), { status: 404 })),
    ))
    await expect(new ServerAuditProvider().getAuditStatus('job-1')).rejects.toThrow('The audit job was not found.')
    await expect(new ServerAuditProvider().getAuditStatus('job-1')).rejects.not.toBeInstanceOf(AuthenticationRequiredError)
  })
})

describe('toResult audit contract', () => {
  it('returns the calculated health and category scores for a complete audit', () => {
    const result = toResult(site([
      { url: 'https://example.com', report: report('home', [check('perf-1', 'performance'), check('a11y-1', 'accessibility')]) },
    ]))

    expect(result.score).toBe(100)
    expect(result.health?.score).toBe(100)
    expect(result.health?.checks).toBe(2)
    expect(result.health?.passed).toBe(2)
    expect(result.health?.failed).toBe(0)
    expect(result.partial).toBe(false)
    expect(result.failedPages).toEqual([])

    const scores = Object.fromEntries(result.scores.map(item => [item.category, item.score]))
    expect(scores.performance).toBe(100)
    expect(scores.accessibility).toBe(100)
    expect(scores.seo).toBeUndefined()
    expect(scores.technical).toBeUndefined()
  })

  it('keeps failed pages visible and excludes them from the measured result', () => {
    const result = toResult(site([
      { url: 'https://example.com', report: report('home', [check('perf-1', 'performance'), check('a11y-1', 'accessibility')]) },
      {
        url: 'https://example.com/gone',
        report: report('gone', [], 'failed', { code: 'timeout', message: 'Page timed out', recoverable: true }),
      },
    ]))

    expect(result.partial).toBe(true)
    expect(result.failedPages).toEqual([
      { url: 'https://example.com/gone', code: 'timeout', message: 'Page timed out' },
    ])
    expect(result.health?.score).toBe(100)
    expect(result.health?.checks).toBe(2)
    expect(result.scores.find(item => item.category === 'performance')?.score).toBe(100)
  })

  it('carries crawl coverage into the saved result (issue #365)', () => {
    // 250 pages discovered, 10 measured, none failed: the report must be
    // able to tell this apart from 10 discovered / 10 measured.
    const truncated = {
      ...site([
        { url: 'https://example.com', report: report('home', [check('perf-1', 'performance')]) },
        { url: 'https://example.com/about', report: report('about', [check('perf-1', 'performance')]) },
      ]),
      discoveredUrls: ['https://example.com', 'https://example.com/about', 'https://example.com/unmeasured'],
      truncated: true,
    }
    const result = toResult(truncated)

    expect(result.truncated).toBe(true)
    expect(result.partial).toBe(false)
    expect(result.stats?.discovery?.discoveredPageCount).toBe(3)
    expect(result.stats?.discovery?.measuredPageCount).toBe(2)
  })

  it('records no truncation for a complete crawl', () => {
    const result = toResult(site([
      { url: 'https://example.com', report: report('home', [check('perf-1', 'performance')]) },
    ]))

    expect(result.truncated).toBe(false)
    expect(result.stats?.discovery?.discoveredPageCount).toBe(1)
    expect(result.stats?.discovery?.measuredPageCount).toBe(1)
  })
})

describe('toResult confidence and effort labels (M5)', () => {
  it('labels a single-page deterministic failure high-confidence, low-effort', () => {
    const result = toResult(site([
      {
        url: 'https://example.com',
        report: {
          ...report('home', [check('seo-1', 'seo')]),
          findings: [finding({ id: 'finding-alt', category: 'accessibility', title: 'Images are missing alternative text', evidenceIds: ['ev-alt'] })],
          evidence: [evidence('ev-alt', 'dom', 'playwright', 'img.hero')],
        },
      },
    ]))

    expect(result.issues).toHaveLength(1)
    expect(result.issues[0].confidence).toBe('high')
    expect(result.issues[0].effort).toBe('low')
  })

  it('labels the same deterministic finding high-effort when it spans many pages', () => {
    const pages = ['/', '/about', '/services', '/pricing', '/blog', '/contact'].map(path => ({
      url: `https://example.com${path}`,
      report: {
        ...report(path, [check('seo-1', 'seo')]),
        findings: [finding({ id: 'finding-alt', category: 'accessibility', title: 'Images are missing alternative text', evidenceIds: ['ev-alt'] })],
        evidence: [evidence('ev-alt', 'dom', 'playwright', 'img.hero')],
      },
    }))
    const result = toResult(site(pages))

    expect(result.issues).toHaveLength(1)
    expect(result.issues[0].affectedPages).toHaveLength(6)
    expect(result.issues[0].confidence).toBe('high')
    expect(result.issues[0].effort).toBe('high')
  })

  it('labels a lab timing measurement medium-confidence', () => {
    const result = toResult(site([
      {
        url: 'https://example.com',
        report: {
          ...report('home', [check('perf-1', 'performance')]),
          findings: [finding({ id: 'finding-lcp', category: 'performance', title: 'Largest Contentful Paint is slow', evidenceIds: ['ev-lcp'] })],
          evidence: [evidence('ev-lcp', 'timing', 'browser-performance')],
        },
      },
    ]))

    expect(result.issues).toHaveLength(1)
    expect(result.issues[0].confidence).toBe('medium')
    expect(result.issues[0].effort).toBe('low')
  })

  it('labels a site-level file finding medium-confidence, low-effort', () => {
    const pages = ['/', '/about', '/contact'].map(path => ({
      url: `https://example.com${path}`,
      report: {
        ...report(path, [check('ai-1', 'ai')]),
        findings: [finding({ id: 'finding-robots', category: 'ai', title: 'robots.txt blocks AI crawlers', scope: 'site', evidenceIds: ['ev-robots'] })],
        evidence: [evidence('ev-robots', 'http', 'server-fetch')],
      },
    }))
    const result = toResult(site(pages))

    expect(result.issues).toHaveLength(1)
    expect(result.issues[0].affectedPages).toHaveLength(3)
    expect(result.issues[0].confidence).toBe('medium')
    expect(result.issues[0].effort).toBe('low')
  })

  it('labels a finding with unresolvable evidence low-confidence', () => {
    const result = toResult(site([
      {
        url: 'https://example.com',
        report: {
          ...report('home', [check('seo-1', 'seo')]),
          findings: [finding({ id: 'finding-orphan', title: 'Orphan finding', evidenceIds: ['ev-missing'] })],
          evidence: [],
        },
      },
    ]))

    expect(result.issues).toHaveLength(1)
    expect(result.issues[0].confidence).toBe('low')
    expect(result.issues[0].evidence?.status).toBe('unavailable')
  })

  it('labels a single failed resource high-confidence, low-effort', () => {
    const result = toResult(site([
      {
        url: 'https://example.com',
        report: {
          ...report('home', [check('perf-1', 'performance')]),
          findings: [finding({ id: 'finding-res', category: 'performance', title: 'A resource failed to load', scope: 'resource', resourceUrl: 'https://example.com/broken.js', evidenceIds: ['ev-res'] })],
          evidence: [evidence('ev-res', 'resource', 'browser-performance')],
        },
      },
    ]))

    expect(result.issues).toHaveLength(1)
    expect(result.issues[0].confidence).toBe('high')
    expect(result.issues[0].effort).toBe('low')
  })

  it('orders actions by the derived labels, not by severity alone', () => {
    const result = toResult(site([
      {
        url: 'https://example.com',
        report: {
          ...report('home', [check('seo-1', 'seo'), check('perf-1', 'performance')]),
          findings: [
            finding({ id: 'finding-alt', category: 'accessibility', title: 'Images are missing alternative text', evidenceIds: ['ev-alt'] }),
            finding({ id: 'finding-lcp', category: 'performance', title: 'Largest Contentful Paint is slow', evidenceIds: ['ev-lcp'] }),
          ],
          evidence: [
            evidence('ev-alt', 'dom', 'playwright', 'img.hero'),
            evidence('ev-lcp', 'timing', 'browser-performance'),
          ],
        },
      },
    ]))

    expect(result.issues).toHaveLength(2)
    const actions = result.actions ?? []
    expect(actions).toHaveLength(2)
    const [first, second] = actions
    expect(first.title).toBe('Images are missing alternative text')
    expect(first.confidence).toBe('high')
    expect(second.title).toBe('Largest Contentful Paint is slow')
    expect(second.confidence).toBe('medium')
    expect(first.priorityScore).toBeGreaterThan(second.priorityScore)
  })
})

describe('toResult check summary (item 8)', () => {
  const statusCheck = (id: string, category: AuditCategory, criterion: string, status: AuditCheck['status']): AuditCheck => ({
    id, category, criterion, status, message: status, evidenceIds: [],
  })
  const pageReport = (url: string, checks: AuditCheck[]) => ({ url, report: report(url, checks) })

  it('marks a check passed on every page as passed, with per-page counts', () => {
    const result = toResult(site([
      pageReport('home', [statusCheck('c1', 'seo', 'canonical-url', 'pass')]),
      pageReport('about', [statusCheck('c1', 'seo', 'canonical-url', 'pass')]),
    ]))

    expect(result.checkSummary).toEqual([
      { criterion: 'canonical-url', category: 'seo', pagesPassed: 2, pagesFailed: 0, pagesUnavailable: 0, status: 'passed' },
    ])
  })

  it('marks a check that failed on any page as failed, with its counts — never as passed', () => {
    const result = toResult(site([
      pageReport('home', [statusCheck('c1', 'seo', 'title', 'pass')]),
      pageReport('about', [statusCheck('c1', 'seo', 'title', 'fail')]),
    ]))

    expect(result.checkSummary).toEqual([
      { criterion: 'title', category: 'seo', pagesPassed: 1, pagesFailed: 1, pagesUnavailable: 0, status: 'failed' },
    ])
  })

  it('marks a check passed on some pages and unavailable on others as mixed', () => {
    const result = toResult(site([
      pageReport('home', [statusCheck('c1', 'seo', 'viewport', 'pass')]),
      pageReport('about', [statusCheck('c1', 'seo', 'viewport', 'unavailable')]),
    ]))

    expect(result.checkSummary).toEqual([
      { criterion: 'viewport', category: 'seo', pagesPassed: 1, pagesFailed: 0, pagesUnavailable: 1, status: 'mixed' },
    ])
  })

  it('marks a check that never ran measurably as unavailable', () => {
    const result = toResult(site([
      pageReport('home', [statusCheck('c1', 'accessibility', 'image-alt', 'unavailable')]),
      pageReport('about', [statusCheck('c1', 'accessibility', 'image-alt', 'unavailable')]),
    ]))

    expect(result.checkSummary).toEqual([
      { criterion: 'image-alt', category: 'accessibility', pagesPassed: 0, pagesFailed: 0, pagesUnavailable: 2, status: 'unavailable' },
    ])
  })

  it('counts a site-level check once, out of 1, however many pages carry it', () => {
    // llms.txt is fetched once per origin and the same profile is
    // attached to every page snapshot, so every page report carries the
    // same llms-txt-present check — the inventory must not claim 10/10.
    const result = toResult(site([
      pageReport('home', [statusCheck('c1', 'ai', 'llms-txt-present', 'pass')]),
      pageReport('about', [statusCheck('c1', 'ai', 'llms-txt-present', 'pass')]),
      pageReport('contact', [statusCheck('c1', 'ai', 'llms-txt-present', 'pass')]),
    ]))

    expect(result.checkSummary).toEqual([
      { criterion: 'llms-txt-present', category: 'ai', pagesPassed: 1, pagesFailed: 0, pagesUnavailable: 0, status: 'passed' },
    ])
  })

  it('omits a criterion observed only as not applicable', () => {
    // structured-data-valid on pages with no JSON-LD: the check does
    // not apply there, so it is neither a pass nor a gap to report.
    const result = toResult(site([
      pageReport('home', [statusCheck('c1', 'ai', 'structured-data-valid', 'not_applicable')]),
      pageReport('about', [statusCheck('c1', 'ai', 'structured-data-valid', 'not_applicable')]),
    ]))

    expect(result.checkSummary).toEqual([])
  })

  it('counts axe passes on pages without a violation in the denominator', () => {
    // Axe only emits a check on violation, so the other pages' outcomes
    // come from the collector's recorded axe pass/incomplete ids.
    // Without them this read "failed on 1 of 1" for a 4-page audit.
    const axePage = (url: string, checks: AuditCheck[], accessibility: PageSnapshot['accessibility']) => {
      const base = report(url, checks)
      return { url, report: { ...base, page: base.page ? { ...base.page, accessibility } : undefined } }
    }
    const result = toResult(site([
      axePage('home', [statusCheck('c1', 'accessibility', 'axe-color-contrast', 'fail')], { violations: [], ran: true, passes: [], inapplicable: [], incomplete: [] }),
      axePage('about', [], { violations: [], ran: true, passes: ['color-contrast'], inapplicable: [], incomplete: [] }),
      axePage('contact', [], { violations: [], ran: true, passes: [], inapplicable: [], incomplete: ['color-contrast'] }),
      axePage('work', [], { violations: [], ran: true, passes: [], inapplicable: ['color-contrast'], incomplete: [] }),
    ]))

    expect(result.checkSummary).toEqual([
      { criterion: 'axe-color-contrast', category: 'accessibility', pagesPassed: 1, pagesFailed: 1, pagesUnavailable: 1, status: 'failed' },
    ])
  })

  it('aggregates per-page checks and ignores not-applicable observations on pages where it ran', () => {
    const result = toResult(site([
      pageReport('home', [statusCheck('c1', 'ai', 'structured-data-valid', 'pass')]),
      pageReport('about', [statusCheck('c1', 'ai', 'structured-data-valid', 'not_applicable')]),
    ]))

    expect(result.checkSummary).toEqual([
      { criterion: 'structured-data-valid', category: 'ai', pagesPassed: 1, pagesFailed: 0, pagesUnavailable: 0, status: 'passed' },
    ])
  })
})

describe('toResult evidence selector truncation', () => {
  it('stores only the first 3 selectors plus a count for a long selector list', () => {
    const selectors = Array.from({ length: 30 }, (_, i) => `div.product-card:nth-child(${i + 1}) > a.title`).join(', ')
    const result = toResult(site([
      {
        url: 'https://example.com',
        report: {
          ...report('home', [check('a11y-1', 'accessibility')]),
          findings: [finding({ id: 'finding-contrast', category: 'accessibility', severity: 'high', title: 'Elements have insufficient color contrast', summary: 'Text has low contrast.', evidenceIds: ['ev-axe'] })],
          evidence: [evidence('ev-axe', 'accessibility', 'playwright', selectors)],
        },
      },
    ]))

    expect(result.issues).toHaveLength(1)
    const details = result.issues[0].evidence?.details ?? ''
    expect(details).toBe('Text has low contrast. Affected pages: 1 Affected element: div.product-card:nth-child(1) > a.title, div.product-card:nth-child(2) > a.title, div.product-card:nth-child(3) > a.title +27 more elements')
    expect(details).not.toContain('nth-child(4)')
  })

  it('leaves a short selector list unchanged', () => {
    const result = toResult(site([
      {
        url: 'https://example.com',
        report: {
          ...report('home', [check('a11y-1', 'accessibility')]),
          findings: [finding({ id: 'finding-contrast', category: 'accessibility', severity: 'high', title: 'Elements have insufficient color contrast', summary: 'Text has low contrast.', evidenceIds: ['ev-axe'] })],
          evidence: [evidence('ev-axe', 'accessibility', 'playwright', 'img.hero, img.banner, img.logo')],
        },
      },
    ]))

    expect(result.issues).toHaveLength(1)
    expect(result.issues[0].evidence?.details).toBe('Text has low contrast. Affected pages: 1 Affected element: img.hero, img.banner, img.logo')
  })
})

describe('toResult resource performance (M4, Batch B)', () => {
  it('groups a shared resource by URL instead of listing it once per page', () => {
    const shared = 'https://example.com/app.js'
    const result = toResult(site([
      {
        url: 'https://example.com',
        report: reportWithResources('https://example.com', [check('perf-1', 'performance')], [
          resource(shared, 'script', { transferSize: 1000, durationMs: 100 }),
          resource('https://example.com/hero.jpg', 'image', { transferSize: 500, durationMs: 300 }),
        ]),
      },
      {
        url: 'https://example.com/about',
        report: reportWithResources('https://example.com/about', [check('perf-1', 'performance')], [
          resource(shared, 'script', { transferSize: 2000, durationMs: 300 }),
        ]),
      },
    ]))

    const summary = result.stats?.resourcePerformance
    expect(summary?.resourceCount).toBe(3) // occurrences, not distinct URLs
    expect(summary?.hasTransferSizes).toBe(true)
    expect(summary?.totalTransferBytes).toBe(3500)
    expect(summary?.largest).toEqual([
      { url: shared, type: 'script', transferBytes: 3000, durationMs: 300, pageCount: 2 },
      { url: 'https://example.com/hero.jpg', type: 'image', transferBytes: 500, durationMs: 300, pageCount: 1 },
    ])
    expect(summary?.slowest.map(item => item.url)).toEqual([shared, 'https://example.com/hero.jpg'])
    expect(summary?.contributors).toHaveLength(2)
    expect(summary?.contributors[0].url).toBe(shared)
    expect(summary?.contributors[0].pageCount).toBe(2)
    expect(summary?.contributors[0].transferShare).toBe(0.8571)
  })

  it('reports sizes as unknown, never zero, when the worker captured no sizes', () => {
    const result = toResult(site([
      {
        url: 'https://example.com',
        report: reportWithResources('https://example.com', [check('perf-1', 'performance')], [
          resource('https://example.com/app.js', 'script', { durationMs: 1200 }),
          resource('https://example.com/style.css', 'stylesheet', { durationMs: 400 }),
        ]),
      },
    ]))

    const summary = result.stats?.resourcePerformance
    expect(summary?.hasTransferSizes).toBe(false)
    expect(summary?.totalTransferBytes).toBe(0)
    expect(summary?.largest).toEqual([])
    expect(summary?.slowest).toHaveLength(2)
    expect(summary?.byType).toEqual([
      { type: 'script', count: 1, transferBytes: undefined },
      { type: 'stylesheet', count: 1, transferBytes: undefined },
    ])
    expect(summary?.contributors[0].transferShare).toBeUndefined()
  })

  it('treats defined zero sizes as unknown, not 0 B (M4 live worker)', () => {
    // Live entries carry transferSize: 0 defined (Chromium zeroes the
    // timing sizes), which the field-defined check read as a measured
    // size — hasTransferSizes stayed true and the panel showed "0 B".
    const result = toResult(site([
      {
        url: 'https://example.com',
        report: reportWithResources('https://example.com', [check('perf-1', 'performance')], [
          resource('https://example.com/app.js', 'script', { transferSize: 0, encodedBodySize: 0, durationMs: 1200 }),
          resource('https://example.com/style.css', 'stylesheet', { transferSize: 0, durationMs: 400 }),
        ]),
      },
    ]))

    const summary = result.stats?.resourcePerformance
    expect(summary?.hasTransferSizes).toBe(false)
    expect(summary?.largest).toEqual([])
    expect(summary?.byType).toEqual([
      { type: 'script', count: 1, transferBytes: undefined },
      { type: 'stylesheet', count: 1, transferBytes: undefined },
    ])
    expect(summary?.contributors[0].transferBytes).toBeUndefined()
    expect(summary?.contributors[0].transferShare).toBeUndefined()
  })
})

describe('toResult one scale (Batch B)', () => {
  it('gives a finding the same priority number as its action', () => {
    const result = toResult(site([
      {
        url: 'https://example.com',
        report: {
          ...report('home', [check('seo-1', 'seo'), check('perf-1', 'performance')]),
          findings: [
            finding({ id: 'finding-alt', category: 'accessibility', title: 'Images are missing alternative text', evidenceIds: ['ev-alt'] }),
            finding({ id: 'finding-lcp', category: 'performance', title: 'Largest Contentful Paint is slow', evidenceIds: ['ev-lcp'] }),
          ],
          evidence: [
            evidence('ev-alt', 'dom', 'playwright', 'img.hero'),
            evidence('ev-lcp', 'timing', 'browser-performance'),
          ],
        },
      },
    ]))

    const actions = result.actions ?? []
    expect(actions).toHaveLength(2)
    for (const issue of result.issues) {
      const action = actions.find(item => item.issueId === issue.id)
      expect(action).toBeDefined()
      expect(issue.priority).toBe(action?.priorityScore)
    }
    // The old severity map no longer leaks through: a high-severity
    // finding is not automatically 85.
    expect(result.issues.find(issue => issue.title.includes('alternative text'))?.priority).not.toBe(85)
  })
})

describe('toResult entry-page score weighting (Batch B)', () => {
  it('counts the entry page checks double in the score', () => {
    const failingMeta: AuditCheck = { id: 'seo-2', category: 'seo', criterion: 'meta', status: 'fail', message: 'Failed', evidenceIds: ['ev-meta'] }
    const result = toResult(site([
      {
        url: 'https://example.com',
        report: {
          ...report('https://example.com', [check('seo-1', 'seo'), failingMeta]),
          findings: [finding({ id: 'finding-meta', severity: 'high', title: 'Missing meta description', evidenceIds: ['ev-meta'] })],
          evidence: [evidence('ev-meta', 'dom', 'playwright')],
        },
      },
      {
        url: 'https://example.com/about',
        report: report('https://example.com/about', [check('seo-1', 'seo'), check('seo-2', 'seo')]),
      },
    ]))

    // Entry page: pass (100) + fail (25); other page: pass + pass (200).
    // Flat average would be 81; doubled entry page gives (125*2 + 200) / 6 = 75.
    expect(result.health?.score).toBe(75)
    expect(result.health?.methodology).toContain("The entry page's checks count double.")
    expect(result.health?.passed).toBe(3)
    expect(result.health?.failed).toBe(1)
  })
})

describe('applyAuditComparison (L6)', () => {
  const issue = (overrides: Partial<AuditIssue>): AuditIssue => ({
    id: 'issue-1',
    category: 'performance',
    severity: 'medium',
    title: 'Largest Contentful Paint is slow',
    summary: 'LCP is slow.',
    impact: 'Users wait.',
    solution: 'Optimise the hero image.',
    effort: 'medium',
    priority: 0,
    status: 'open',
    fingerprint: 'performance|lcp',
    affectedPages: ['https://example.com'],
    evidence: { status: 'measured' },
    confidence: 'high',
    evidenceCount: 1,
    ...overrides,
  })
  const audit = (overrides: Partial<Audit>): Audit => ({
    id: 'audit-2',
    websiteId: 'site-1',
    url: 'https://example.com',
    createdAt: '2026-09-26T20:00:00.000Z',
    durationMs: 1000,
    scores: [{ category: 'performance', score: 60, measurement: 'measured' }],
    issues: [issue({ severity: 'high' })],
    ...overrides,
  })

  it('populates the comparison on a second audit and folds regression risk into the stored score', () => {
    const previous = audit({
      id: 'audit-1',
      createdAt: '2026-09-25T20:00:00.000Z',
      scores: [{ category: 'performance', score: 80, measurement: 'measured' }],
      issues: [issue({ severity: 'medium' })],
    })
    const current = audit({})
    const withoutComparison = applyAuditComparison(current, undefined)
    const compared = applyAuditComparison(current, previous)

    expect(compared.comparison?.previousAuditId).toBe('audit-1')
    expect(compared.comparison?.regressed).toBeGreaterThanOrEqual(1)
    const action = compared.actions?.find(item => item.issueId === 'issue-1')
    // Regressed at high severity is high regression risk (weight 100),
    // and the stored score is higher than the same audit scored
    // without a comparison.
    expect(action?.priority.regressionRisk).toBe(100)
    expect(action?.priorityScore).toBeGreaterThan(withoutComparison.actions?.[0]?.priorityScore ?? 0)
    // One scale: the finding carries its action's stored score.
    expect(compared.issues[0].priority).toBe(action?.priorityScore)
  })

  it('leaves a first audit without a comparison', () => {
    const first = audit({})
    expect(applyAuditComparison(first, undefined)).toBe(first)
    expect(applyAuditComparison(first, first)).toBe(first)
    expect(first.comparison).toBeUndefined()
  })
})
