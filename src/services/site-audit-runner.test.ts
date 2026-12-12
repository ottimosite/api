import { describe, expect, it } from 'vitest'
import { SERVER_AUDIT_CONCURRENCY, serverChromiumLaunchArgs } from './site-audit-runner'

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
    expect(args).toContain('--single-process')
    expect(args).toContain('--disable-site-isolation-trials')
  })
})
