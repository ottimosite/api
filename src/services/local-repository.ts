import { storage } from './storage'
import type { Audit, Website } from '@ottimo/contracts'

/**
 * The local repository is the browser-storage fallback used by e2e/test
 * renders. There is no seed data: an empty workspace is empty, and the
 * pages render a genuine empty state instead of someone else's audit
 * presented as the signed-in user's own.
 */
export const localRepository = {
  audits(): Audit[] {
    return storage.audits()
  },

  websites(): Website[] {
    return storage.websites()
  },

  saveAudits(audits: Audit[]): void {
    storage.saveAudits(audits)
  },

  saveWebsites(websites: Website[]): void {
    storage.saveWebsites(websites)
  },

  addAudit(audit: Audit): void {
    storage.saveAudits([...storage.audits(), audit])
  },

  findAudit(id: string): Audit | undefined {
    return localRepository.audits().find(audit => audit.id === id)
  },

  findWebsite(id: string): Website | undefined {
    return localRepository.websites().find(website => website.id === id)
  },

  websiteForAudit(audit: Audit): Website | undefined {
    return localRepository.findWebsite(audit.websiteId)
  },
}
