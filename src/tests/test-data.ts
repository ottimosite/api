import type { Audit, Website } from '@ottimo/contracts'
import { localRepository } from '../services/local-repository'

/**
 * Minimal stored workspace used by tests that need a website and an audit
 * to render. There is no seed data in the app any more (the deterministic
 * Wikipedia fixture was removed with the sample audit), so tests that
 * need data save their own through the repository boundary.
 */
export const testWebsite: Website = {
  id: 'site-test-1',
  name: 'Example site',
  url: 'https://example.com/',
  createdAt: '2026-12-09T10:00:00.000Z',
}

export const testAudit: Audit = {
  id: 'audit-test-1',
  websiteId: testWebsite.id,
  url: testWebsite.url,
  createdAt: '2026-12-09T10:00:00.000Z',
  durationMs: 45000,
  comparison: {
    previousAuditId: 'audit-test-0',
    previousCreatedAt: '2026-12-08T10:00:00.000Z',
    comparedAt: '2026-12-09T10:00:00.000Z',
    changes: [],
    resolved: 0,
    newFindings: 0,
    improved: 0,
    regressed: 0,
    unchanged: 0,
  },
  scores: [
    { category: 'performance', measurement: 'unavailable' },
    { category: 'accessibility', measurement: 'unavailable' },
    { category: 'seo', measurement: 'measured' },
    { category: 'usability', measurement: 'unavailable' },
    { category: 'technical', measurement: 'unavailable' },
    { category: 'ai', measurement: 'unavailable' },
  ],
  issues: [
    {
      id: 'test-issue-performance',
      category: 'performance',
      severity: 'low',
      title: 'Rendered performance is not available in the test audit',
      summary: 'The test audit contains structural observations but no browser timing measurements.',
      impact: 'Without a rendered run, Core Web Vitals and interaction performance cannot be represented honestly.',
      solution: 'Run a live browser audit when performance measurements are required.',
      effort: 'low',
      priority: 20,
      status: 'open',
      evidence: {
        status: 'unavailable',
        source: 'test fixture',
        observedAt: '2026-12-09',
        details: 'No browser timing data was retained in the test audit.',
      },
      confidence: 'high',
    },
    {
      id: 'test-issue-coverage',
      category: 'seo',
      severity: 'low',
      title: 'Test audit coverage is limited to one page',
      summary: 'The test audit captures one example page rather than crawling the whole site.',
      impact: 'Page observations should not be interpreted as representative measurements of every page.',
      solution: 'Run a live audit for broader coverage.',
      effort: 'medium',
      priority: 18,
      status: 'open',
      evidence: {
        status: 'measured',
        value: 1,
        unit: 'page',
        source: 'test fixture',
        observedAt: '2026-12-09',
        details: 'The test audit represents one example page only.',
      },
      confidence: 'high',
      affectedPages: ['https://example.com/'],
      occurrenceCount: 1,
      evidenceCount: 1,
    },
  ],
  stats: {
    language: 'English',
    title: 'Example site',
    pageScope: 'single-page',
    source: 'local',
  },
}

export function saveTestWorkspace(): void {
  localRepository.saveWebsites([testWebsite])
  localRepository.saveAudits([testAudit])
}
