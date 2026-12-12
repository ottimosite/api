import type { AuditResult, AuditStandard } from '@ottimo/contracts'

export interface AuditProvider { runAudit(url:string): Promise<AuditResult> }

export const auditStandards: { name: AuditStandard; description: string }[] = [
  { name: 'WCAG 2.2 AA', description: 'Accessibility signals mapped to perceivable, operable, understandable and robust content.' },
  { name: 'Core Web Vitals', description: 'Performance checks oriented around loading, responsiveness and visual stability.' },
  { name: 'Technical SEO', description: 'Search fundamentals covering page meaning, metadata, crawl paths and mobile readiness.' },
]
