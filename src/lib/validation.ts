export function isValidUrl(value:string){ try{const u=new URL(value); return ['http:','https:'].includes(u.protocol) && Boolean(u.hostname) }catch{return false} }
export function normaliseUrl(value:string){ const v=value.trim(); return /^https?:\/\//i.test(v)?v:`https://${v}` }

/**
 * Canonical form for stored and compared website URLs: one spelling per
 * website, shared by onboarding, add-website and audit matching. Lowercases
 * the host, drops a default port and strips trailing slashes, so
 * `https://Example.COM:443/` and `https://example.com` deduplicate to the
 * same record. Returns '' when the value is not a valid http(s) URL.
 */
export function canonicaliseUrl(value:string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  const withProtocol = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  let parsed: URL
  try { parsed = new URL(withProtocol) } catch { return '' }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !parsed.hostname) return ''
  const isDefaultPort = (parsed.protocol === 'https:' && parsed.port === '443') || (parsed.protocol === 'http:' && parsed.port === '80')
  const port = parsed.port && !isDefaultPort ? `:${parsed.port}` : ''
  const path = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${port}${path}${parsed.search}${parsed.hash}`
}
