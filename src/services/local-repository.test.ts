import { beforeEach, describe, expect, it } from 'vitest'
import { testAudit, testWebsite } from '../tests/test-data'
import { localRepository } from './local-repository'
import { storage } from './storage'

describe('localRepository', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('returns empty collections when nothing is persisted', () => {
    expect(localRepository.audits()).toEqual([])
    expect(localRepository.websites()).toEqual([])
  })

  it('prefers persisted collections when they contain data', () => {
    const audit = { ...testAudit, id: 'stored-audit' }
    const website = { ...testWebsite, id: 'stored-website' }

    localRepository.saveAudits([audit])
    localRepository.saveWebsites([website])

    expect(localRepository.audits()).toEqual([audit])
    expect(localRepository.websites()).toEqual([website])
    expect(localRepository.findAudit('stored-audit')).toEqual(audit)
    expect(localRepository.findWebsite('stored-website')).toEqual(website)
  })

  it('persists audits and websites through the repository boundary', () => {
    const audit = { ...testAudit, id: 'written-audit' }
    const website = { ...testWebsite, id: 'written-website' }

    localRepository.saveAudits([audit])
    localRepository.saveWebsites([website])

    expect(localRepository.audits()).toEqual([audit])
    expect(localRepository.websites()).toEqual([website])
  })

  it('adds a new audit without dropping persisted audits', () => {
    const existing = { ...testAudit, id: 'existing-audit' }
    const audit = { ...testAudit, id: 'new-audit' }

    localRepository.saveAudits([existing])
    localRepository.addAudit(audit)

    expect(localRepository.audits()).toContainEqual(existing)
    expect(localRepository.audits()).toContainEqual(audit)
  })

  it('returns undefined for missing records', () => {
    expect(localRepository.findAudit('missing')).toBeUndefined()
    expect(localRepository.findWebsite('missing')).toBeUndefined()
  })

  it('resolves the website associated with an audit', () => {
    const audit = { ...testAudit, id: 'stored-audit', websiteId: testWebsite.id }
    localRepository.saveAudits([audit])
    localRepository.saveWebsites([testWebsite])

    expect(localRepository.websiteForAudit(audit)).toEqual(testWebsite)
  })

  it('does not read the removed seed data', () => {
    // The deterministic Wikipedia seed is gone: an empty workspace stays
    // empty even in test mode, and no seed keys are consulted.
    expect(storage.audits()).toEqual([])
    expect(storage.websites()).toEqual([])
    expect(localRepository.audits()).toEqual([])
    expect(localRepository.websites()).toEqual([])
  })
})
