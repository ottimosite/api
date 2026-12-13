import chromium from '@sparticuz/chromium'
import { chromium as playwrightChromium } from 'playwright'
import { AuditEngine, PlaywrightPageCollector, SiteAuditEngine } from '@ottimo/engine'
import type { AuditCategory, AuditProgressCallback } from '@ottimo/engine'
import { clampAuditLimits } from './audit-safety'
import type { AuditReport } from '@ottimo/engine/core'

/**
 * The audit worker runs on the Netlify free plan's 1024 MB default:
 * configuring function memory needs a Pro plan, so the worker must fit
 * in 1024 MB. Two things keep it there: one Chromium browser at a time
 * (the collector launches a fresh browser per page, so concurrency 2
 * meant two full browsers alive at once), and a low-memory Chromium
 * launch (below). Coverage is unchanged: still up to 10 pages across
 * the four measured areas; a serial audit stays well inside the 300 s
 * function timeout.
 */
export const SERVER_AUDIT_CONCURRENCY = 1

const LOW_MEMORY_CHROMIUM_ARGS = [
  // Lambda/Netlify Functions give Chromium only a tiny /dev/shm; using
  // it for shared memory is the classic cause of page.goto
  // ERR_INSUFFICIENT_RESOURCES — write shared memory to /tmp instead.
  '--disable-dev-shm-usage',
  // Nothing the audit collects needs a GPU, canvas or WebGL (DOM,
  // performance observers and axe-core only), so drop GPU work entirely.
  '--disable-gpu',
  '--mute-audio',
  '--disable-background-networking',
] as const

/**
 * @sparticuz/chromium's default args include flags that change what
 * the audited page is allowed to do. They are filtered out: the audit
 * must measure the page a real visitor gets, and one of them is the
 * proven cause of every live audit reporting resource sizes of 0.
 *
 * - --disable-web-security disables the same-origin policy, and in
 *   Chromium it also zeroes every PerformanceResourceTiming size
 *   field (transferSize / encodedBodySize / decodedBodySize) for
 *   same- and cross-origin subresources alike, while durations stay
 *   populated — exactly the live "0 B" symptom. Local audits use
 *   stock Playwright without the flag, which is why local sizes were
 *   real. Nothing in the collector needs SOP disabled: it reads its
 *   own page's DOM and timing, axe runs in-page, and SSRF guarding
 *   lives in route interception.
 * - --allow-running-insecure-content lets HTTP subresources load on
 *   HTTPS pages that a visitor's browser blocks as mixed content, so
 *   the audit measured a page nobody sees and hid mixed-content
 *   failures. Without it those requests fail and are recorded as
 *   failed resources, which is the honest result.
 *
 * --disable-site-isolation-trials is deliberately kept: it is
 * innocent for sizes and is a process-model/memory flag, not a
 * page-visible behaviour change — site isolation can put cross-origin
 * frames in separate renderer processes, which the 1024 MB
 * single-process worker cannot afford. SOP still applies either way.
 */
const REMOVED_CHROMIUM_ARGS = [
  '--disable-web-security',
  '--allow-running-insecure-content',
] as const

/**
 * Paladin ruling 13 Dec 2026 (Bundle A): Chromium freshness is a
 * security control. @sparticuz/chromium is exact-pinned; the bundled
 * binary version below was verified by launching it
 * (`Chromium 158.0.8127.0`). 149.0.7827.22 predated exploited-in-
 * the-wild fixes and must never ship again. Dependabot + the CI
 * freshness check (.github/workflows/chromium-freshness.yml) flag
 * drift; updates are security patches, not routine dependencies.
 */
export const SERVER_CHROMIUM_PACKAGE_VERSION = '158.0.1'
export const SERVER_CHROMIUM_BINARY_VERSION = '158.0.8127.0'

/**
 * Explicit launch-arg allowlist (Paladin non-negotiable): only flags
 * enumerated here may reach Chromium, so an upstream default change
 * cannot silently weaken the audit. Anything @sparticuz/chromium
 * adds in future is dropped until reviewed and added here.
 *
 * Sandbox acceptance, explicit: --no-sandbox and
 * --disable-setuid-sandbox stay because Netlify Functions cannot be
 * assumed to permit Chromium's sandbox (unproven on the platform;
 * local launch without them works but proves nothing about Netlify).
 * Compensations: current patched Chromium, this allowlist asserted
 * in tests, SSRF route interception, and the binary version logged
 * per audit. Revisit if the worker moves to a host with a real
 * sandbox (e.g. the T14/VPS worker).
 * --disable-site-isolation-trials kept for the 1024 MB ceiling
 * (see above); revisit after memory proof on 158.
 */
const ALLOWED_CHROMIUM_ARGS = [
  '--ash-no-nudges',
  '--disable-domain-reliability',
  '--disable-print-preview',
  '--disk-cache-size=33554432',
  '--no-default-browser-check',
  '--no-pings',
  '--font-render-hinting=none',
  '--disable-features=AudioServiceOutOfProcess,IsolateOrigins,site-per-process',
  '--enable-features=SharedArrayBuffer',
  '--ignore-gpu-blocklist',
  '--in-process-gpu',
  '--disable-webgl',
  '--disable-setuid-sandbox',
  '--disable-site-isolation-trials',
  "--headless='shell'",
  '--no-sandbox',
  '--no-zygote',
] as const

/**
 * Launch flags for the server Chromium: @sparticuz/chromium's defaults
 * minus REMOVED_CHROMIUM_ARGS, with the graphics stack switched off
 * (the audit needs no WebGL, and the software-GL fallback is
 * memory-hungry) plus the low-memory flags above. The local-dev path
 * uses stock Playwright and is unaffected.
 */
export function serverChromiumLaunchArgs(): string[] {
  chromium.setGraphicsMode = false
  const allowed = new Set<string>(ALLOWED_CHROMIUM_ARGS)
  const args = chromium.args.filter(
    arg => allowed.has(arg)
      && !REMOVED_CHROMIUM_ARGS.some(flag => arg === flag || arg.startsWith(`${flag}=`)),
  )
  for (const flag of LOW_MEMORY_CHROMIUM_ARGS) {
    if (!args.includes(flag)) args.push(flag)
  }
  return args
}

export interface ServerSiteAuditReport {
  chromiumVersion: string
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

export async function runSiteAudit(
  url: string,
  categories: AuditCategory[],
  options: { timeoutMs?: number; maxPages?: number; onProgress?: AuditProgressCallback } = {},
): Promise<ServerSiteAuditReport> {
  const limits = clampAuditLimits({ maxPages: options.maxPages, timeoutMs: options.timeoutMs, maxConcurrency: SERVER_AUDIT_CONCURRENCY })
  const pageEngine = new AuditEngine(
    new PlaywrightPageCollector(async () => {
      if (process.env.NETLIFY_DEV || process.env.OTTIMO_LOCAL_AUDIT === 'true') {
        return playwrightChromium.launch({ headless: true })
      }

      return playwrightChromium.launch({
        executablePath: await chromium.executablePath(),
        args: serverChromiumLaunchArgs(),
        headless: true,
      })
    }),
  )

  const report = await new SiteAuditEngine(pageEngine).audit({
    url,
    categories,
    timeoutMs: limits.timeoutMs,
    maxPages: limits.maxPages,
    concurrency: limits.maxConcurrency,
    onProgress: options.onProgress,
  })
  console.info(`[audit] chromium=${SERVER_CHROMIUM_BINARY_VERSION} package=@sparticuz/chromium@${SERVER_CHROMIUM_PACKAGE_VERSION}`)
  return { ...report, chromiumVersion: SERVER_CHROMIUM_BINARY_VERSION }
}
