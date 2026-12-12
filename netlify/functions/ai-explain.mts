import { SupabaseRequestAuthenticator } from '../../src/services/supabase-auth'
import { SupabaseWorkspaceRepository } from '../../src/services/supabase-tenant-repository'
import { validateAIAnalysis, type AIAnalysis, type AIContext } from '../../src/services/ai'
import { createSupabaseStorageAdapter } from '../../src/services/supabase-storage'
import { TenantRepository } from '../../src/services/persistence'
import { DurableRateLimiter } from '../../src/services/durable-rate-limit'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

const text = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.slice(0, max) : ''

/**
 * Rebuilds the client-supplied context from scratch with hard caps, so a
 * signed-in caller cannot smuggle an unbounded prompt through this proxy.
 * Only the finding and its evidence cross to the model — nothing else.
 */
function sanitiseContext(input: unknown): AIContext | undefined {
  if (!input || typeof input !== 'object') return undefined
  const raw = input as Record<string, unknown>
  const findings = Array.isArray(raw.findings) ? raw.findings.slice(0, 1) : []
  const evidence = Array.isArray(raw.evidence) ? raw.evidence.slice(0, 20) : []
  if (!findings.length) return undefined
  return {
    auditId: text(raw.auditId, 80),
    websiteId: text(raw.websiteId, 80),
    findingIds: findings.map(finding => text((finding as Record<string, unknown>)?.id, 120)),
    actionIds: [],
    findings: findings.map(finding => {
      const item = (finding ?? {}) as Record<string, unknown>
      return {
        id: text(item.id, 120),
        title: text(item.title, 300),
        summary: text(item.summary, 1000),
        severity: text(item.severity, 20),
        category: text(item.category, 40),
        affectedPageCount: typeof item.affectedPageCount === 'number' ? item.affectedPageCount : 0,
        affectedResources: Array.isArray(item.affectedResources)
          ? item.affectedResources.slice(0, 5).map(resource => text(resource, 300))
          : [],
      }
    }),
    evidence: evidence.map(entry => {
      const item = (entry ?? {}) as Record<string, unknown>
      return {
        id: text(item.id, 160),
        kind: 'measurement' as const,
        sourceId: text(item.sourceId, 120),
        status: (['measured', 'inferred', 'unavailable'].includes(item.status as string)
          ? item.status
          : 'unavailable') as 'measured' | 'inferred' | 'unavailable',
        value: typeof item.value === 'string' || typeof item.value === 'number' || typeof item.value === 'boolean'
          ? item.value
          : undefined,
        unit: text(item.unit, 20) || undefined,
        source: text(item.source, 120) || undefined,
        observedAt: text(item.observedAt, 40) || undefined,
      }
    }).filter(item => item.id),
  }
}

const SYSTEM_PROMPT = [
  'You explain one website-audit finding for Ottimo, using ONLY the finding and evidence supplied in the user message.',
  'Rules:',
  '- Never invent measurements, numbers, pages or resources that are not in the supplied evidence.',
  '- Never mention traffic, conversions, impressions, clicks, CTR, sessions or reach; the audit cannot establish those.',
  '- The explanation must reference the supplied evidence ids it relies on.',
  '- The next step is a proposal for what to do or check next, not a claim.',
  '- Plain British English, two or three sentences each, no markdown.',
  'Reply with JSON only, exactly this shape:',
  '{"explanation":{"text":"...","evidenceIds":["<supplied evidence id>"]},"nextStep":{"text":"..."}}',
].join('\n')

function parseAnalysis(reply: string, context: AIContext): AIAnalysis | undefined {
  const cleaned = reply.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  let parsed: { explanation?: { text?: unknown; evidenceIds?: unknown }; nextStep?: { text?: unknown } }
  try { parsed = JSON.parse(cleaned) } catch { return undefined }
  const explanationText = text(parsed.explanation?.text, 2000)
  const nextStepText = text(parsed.nextStep?.text, 2000)
  if (!explanationText || !nextStepText) return undefined
  const supplied = new Set(context.evidence.map(item => item.id))
  const evidenceIds = Array.isArray(parsed.explanation?.evidenceIds)
    ? parsed.explanation.evidenceIds.filter((id): id is string => typeof id === 'string' && supplied.has(id))
    : []
  const analysis: AIAnalysis = {
    explanation: { kind: 'evidence-backed', text: explanationText, evidenceIds },
    nextStep: { kind: 'proposal', text: nextStepText, evidenceIds: [] },
  }
  try { return validateAIAnalysis(analysis, context) } catch { return undefined }
}

/**
 * Evidence-grounded AI guidance proxy (Batch H, Adrian 2026-12-11: keep the
 * panel, wire it with OpenRouter). The API key lives only in the Netlify
 * env var OPENROUTER_API_KEY, never in the repo or the browser. Until
 * Adrian adds that key this answers 503 AI_NOT_CONFIGURED and the panel
 * falls back to its previous canned guidance — no error, no breakage.
 * Adding the key lights the panel up with no code change. The model is
 * swappable via OPENROUTER_MODEL.
 *
 * Paladin F7 gate (fixed before the key is ever added): auth alone made
 * this a free LLM proxy billed to Adrian — any signed-in user, fabricated
 * context, no quota. Now the audit and finding must belong to the
 * caller's workspace (verified against the stored audit, and the stored
 * finding text replaces whatever the client sent), and a durable
 * per-tenant daily cap bounds the spend.
 */
export default async (request: Request) => {
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed.' })

  const supabaseUrl = process.env.SUPABASE_URL
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY
  const secretKey = process.env.SUPABASE_SECRET_KEY
  if (!supabaseUrl || !publishableKey || !secretKey) return json(503, { error: 'Authentication is not configured.' })

  try {
    const workspaceRepository = new SupabaseWorkspaceRepository({ url: supabaseUrl, secretKey })
    const authenticator = new SupabaseRequestAuthenticator(
      { url: supabaseUrl, publishableKey },
      userId => workspaceRepository.resolveTenant(userId),
    )
    const session = await authenticator.verify(request)
    if (!session) return json(401, { error: { code: 'AUTHENTICATION_REQUIRED', message: 'Authentication is required.' } })

    const apiKey = process.env.OPENROUTER_API_KEY
    if (!apiKey) return json(503, { error: { code: 'AI_NOT_CONFIGURED', message: 'AI guidance is not configured yet.' } })

    const input = await request.json().catch(() => undefined) as { context?: unknown } | undefined
    const context = sanitiseContext(input?.context)
    if (!context) return json(400, { error: { code: 'INVALID_AI_CONTEXT', message: 'A finding with its evidence is required.' } })

    // Ownership: the audit must be in the caller's workspace and the
    // finding must exist on it. The stored finding replaces the
    // client-supplied text so fabricated context cannot reach the model.
    const storage = createSupabaseStorageAdapter({ url: supabaseUrl, secretKey })
    const audit = await new TenantRepository(storage).getAudit(session, context.auditId)
    const storedFinding = audit?.issues?.find(issue => issue.id === context.findings[0]?.id)
    if (!audit || !storedFinding) {
      return json(404, { error: { code: 'AUDIT_NOT_FOUND', message: 'The audit finding was not found.' } })
    }
    context.findings[0] = {
      ...context.findings[0],
      title: text(storedFinding.title, 300),
      summary: text(storedFinding.summary, 1000),
      severity: text(storedFinding.severity, 20),
      category: text(storedFinding.category, 40),
    }

    const withinQuota = await new DurableRateLimiter({ url: supabaseUrl, secretKey }).allowAll([
      { bucket: 'ai-explain-tenant', key: session.tenantId, maxRequests: 50, windowSeconds: 86_400 },
      { bucket: 'ai-explain-user', key: session.userId, maxRequests: 50, windowSeconds: 86_400 },
    ])
    if (!withinQuota) {
      return json(429, { error: { code: 'AI_QUOTA_REACHED', message: 'AI guidance limit reached for today.' } })
    }

    const model = process.env.OPENROUTER_MODEL || 'openai/gpt-4o-mini'
    const upstream = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        'x-title': 'Ottimo',
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: 600,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          {
            role: 'user',
            content: JSON.stringify({ finding: context.findings[0], evidence: context.evidence }),
          },
        ],
      }),
      signal: AbortSignal.timeout(20_000),
    })
    if (!upstream.ok) return json(502, { error: { code: 'AI_UPSTREAM_FAILED', message: 'AI guidance is unavailable right now.' } })

    const completion = await upstream.json() as { choices?: { message?: { content?: unknown } }[] }
    const reply = completion.choices?.[0]?.message?.content
    const analysis = typeof reply === 'string' ? parseAnalysis(reply, context) : undefined
    if (!analysis) return json(502, { error: { code: 'AI_OUTPUT_REJECTED', message: 'AI guidance is unavailable for this evidence set.' } })

    return json(200, { analysis })
  } catch {
    return json(500, { error: { code: 'AI_EXPLAIN_FAILED', message: 'AI guidance could not be prepared.' } })
  }
}
