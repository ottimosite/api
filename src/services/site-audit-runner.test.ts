import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  SERVER_AUDIT_CONCURRENCY,
  SERVER_CHROMIUM_BINARY_VERSION,
  SERVER_CHROMIUM_PACKAGE_VERSION,
  serverChromiumLaunchArgs,
} from './site-audit-runner'

describe('server audit worker (free-plan 1024 MB)', () => {
  it('launches Chromium with low-memory flags and no graphics stack', () => {
    const args = serverChromiumLaunchArgs()
    expect(args).toContain('--disable-dev-shm-usage')
    expect(args).toContain('--disable-gpu')
    expect(args).toContain('--disable-webgl')
    expect(args).not.toContain('--use-gl=angle')
    expect(args).not.toContain('--use-angle=swiftshader')
    expect(args).not.toContain('--enable-unsafe-swiftshader')
  })

  it('audits one page at a time', () => {
    expect(SERVER_AUDIT_CONCURRENCY).toBe(1)
  })

  it('drops the sparticuz flags that break measurement, keeping the rest', () => {
    const args = serverChromiumLaunchArgs()
    // --disable-web-security zeroes every PerformanceResourceTiming
    // size field (the live "0 B" bug) and disables the same-origin
    // policy; --allow-running-insecure-content hides mixed-content
    // failures a visitor's browser would block.
    expect(args).not.toContain('--disable-web-security')
    expect(args).not.toContain('--allow-running-insecure-content')
    expect(args.some(arg => arg.startsWith('--disable-web-security='))).toBe(false)
    expect(args.some(arg => arg.startsWith('--allow-running-insecure-content='))).toBe(false)
    // The serverless-essential defaults survive the filter, including
    // --disable-site-isolation-trials (kept for the 1024 MB
    // single-process worker; innocent for sizes).
    expect(args).toContain('--no-sandbox')
    expect(args).toContain('--no-zygote')
    expect(args).toContain('--disable-site-isolation-trials')
  })

  it('forwards only the enumerated allowlist (Paladin Bundle A)', () => {
    // Exact set: an upstream @sparticuz/chromium default change must
    // fail here until reviewed, never silently reach Chromium.
    expect([...serverChromiumLaunchArgs()].sort()).toEqual([
      '--ash-no-nudges',
      '--disable-background-networking',
      '--disable-dev-shm-usage',
      '--disable-domain-reliability',
      '--disable-features=AudioServiceOutOfProcess,IsolateOrigins,site-per-process',
      '--disable-gpu',
      '--disable-print-preview',
      '--disable-setuid-sandbox',
      '--disable-site-isolation-trials',
      '--disable-webgl',
      '--disk-cache-size=33554432',
      '--enable-features=SharedArrayBuffer',
      '--font-render-hinting=none',
      "--headless='shell'",
      '--ignore-gpu-blocklist',
      '--in-process-gpu',
      '--mute-audio',
      '--no-default-browser-check',
      '--no-pings',
      '--no-sandbox',
      '--no-zygote',
    ].sort())
  })

  it('exact-pins a patched Chromium and records its binary version', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
    expect(pkg.dependencies['@sparticuz/chromium']).toBe(SERVER_CHROMIUM_PACKAGE_VERSION)
    expect(SERVER_CHROMIUM_PACKAGE_VERSION).toBe('158.0.1')
    // Verified by launching the bundled binary; 149 must never return.
    expect(SERVER_CHROMIUM_BINARY_VERSION).toBe('158.0.8127.0')
    expect(Number(SERVER_CHROMIUM_BINARY_VERSION.split('.')[0])).toBeGreaterThanOrEqual(153)
  })
})
