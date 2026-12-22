/** Spec 072 US2: which hosts a run reaches, and the limit that says so. */
import { describe, expect, it } from 'vitest'

import { chosenLimit, covers, MAX_LIMIT, upgradeJob } from '@/features/runs/run-hosts'
import type { JobInfo } from '@/protocol/wire'

const job = (over: Partial<JobInfo> = {}): JobInfo => ({
  id: 'j', binding: 'b', name: 'upgrade', playbook: 'upgrade.yml', profiles: ['debian'], inventory: 'main', limit: null,
  paths: null, credentials: [], blocked: null, defined_at_commit: 'a'.repeat(40), ...over,
})

describe('hosts a run reaches', () => {
  it('covers a host with one of the job’s profiles, unless it is revoked', () => {
    expect(covers(job(), { state: 'offline', profiles: ['web', 'debian'] })).toBe(true)
    expect(covers(job(), { state: 'online', profiles: ['web'] })).toBe(false)
    expect(covers(job(), { state: 'revoked', profiles: ['debian'] })).toBe(false)
  })

  it('finds the startable upgrade job', () => {
    expect(upgradeJob([job({ name: 'site' }), job()])?.name).toBe('upgrade')
    expect(upgradeJob([job({ blocked: 'inventory missing' })])).toBeNull()
    expect(upgradeJob([])).toBeNull()
    expect(upgradeJob(null)).toBeNull()
  })

  it('joins the chosen names, and refuses none or too many', () => {
    expect(chosenLimit(['bravo', 'alpha'])).toEqual({ limit: 'alpha,bravo' })
    expect(chosenLimit([])).toEqual({ problem: 'Choose at least one host.' })
    expect(chosenLimit(['a'.repeat(MAX_LIMIT)])).toHaveProperty('limit')
    expect(chosenLimit(['a'.repeat(MAX_LIMIT), 'b'])).toHaveProperty('problem')
  })
})
