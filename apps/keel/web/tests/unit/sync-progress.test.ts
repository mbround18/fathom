/**
 * The first sync's progress on the Repository page (src/features/repository/sync.ts): fetch, build
 * the catalog, ready, from what the primary binding and the catalog store say. Only stages the
 * server exposes: a fetch Keel is doing for this page, or one it recorded on the binding.
 */
import { describe, expect, it } from 'vitest'

import { fixedInSource, syncErrorText, syncFault, syncProgress, type SyncInput } from '../../src/features/repository/sync'

const HEAD = '3f2a9c1d0b7e6a5f4c3b2a1908f7e6d5c4b3a291'
const NOW = '2026-10-27T12:00:00Z'

const never = { last_commit: null, last_synced_at: null, last_sync_error: null, poll_interval: 300 }
const fetched = { ...never, last_commit: HEAD, last_synced_at: NOW }

function input(over: Partial<SyncInput> = {}): SyncInput {
  return { repo: never, syncing: false, refusal: null, retried: false, ...over }
}

const states = (i: SyncInput) => syncProgress(i).stages.map((s) => s.state)

describe('syncProgress', () => {
  it('has three stages: fetch, build, ready', () => {
    expect(syncProgress(input()).stages.map((s) => s.key)).toEqual(['fetch', 'build', 'ready'])
  })

  it('before any fetch, nothing has started and Sync now is the way on', () => {
    const p = syncProgress(input())
    expect(p.phase).toBe('waiting')
    expect(states(input())).toEqual(['pending', 'pending', 'pending'])
    expect(p.stages[0]?.note).toMatch(/every 5 minutes/)
    expect(p.fix).toBe('sync')
  })

  it('while this page asked for a sync, the fetch is in progress', () => {
    const p = syncProgress(input({ syncing: true }))
    expect(p.phase).toBe('fetching')
    expect(states(input({ syncing: true }))).toEqual(['current', 'pending', 'pending'])
    expect(p.fix).toBeNull()
  })

  it('a fetch the binding recorded as failed is stuck, with the reason in words and the source to fix', () => {
    const p = syncProgress(input({ repo: { ...never, last_sync_error: 'branch_not_found' } }))
    expect(p.phase).toBe('failed')
    expect(p.stages[0]).toMatchObject({ state: 'stuck', note: 'That branch doesn’t exist on the remote.' })
    expect(p.fix).toBe('source')
  })

  it('a sync this page asked for that was refused shows the server’s message', () => {
    const refusal = { kind: 'error' as const, code: 'fetch_failed', message: 'Keel could not fetch from the repository.' }
    const p = syncProgress(input({ refusal }))
    expect(p.stages[0]).toMatchObject({ state: 'stuck', note: 'Keel could not fetch from the repository.' })
    expect(p.fix).toBe('source')
  })

  it('a refusal that is not about the source offers to try again', () => {
    const refusal = { kind: 'denied' as const, action: 'sync_binding', reason: 'not allowed' }
    expect(syncProgress(input({ refusal })).fix).toBe('sync')
  })

  it('fetched but no catalog yet: the fetch is done with its commit, the build waits for the next sync', () => {
    const p = syncProgress(input({ repo: fetched }))
    expect(p.phase).toBe('building')
    expect(p.stages[0]).toMatchObject({ state: 'done', status: `Fetched ${HEAD.slice(0, 12)}`, at: NOW })
    expect(p.stages[1]).toMatchObject({ state: 'pending' })
    expect(p.stages[1]?.note).toMatch(/next sync/)
    expect(p.fix).toBe('sync')
  })

  it('fetched, synced again from here, and still no catalog: the build is stuck', () => {
    const p = syncProgress(input({ repo: fetched, retried: true }))
    expect(p.phase).toBe('failed')
    expect(p.stages[1]?.state).toBe('stuck')
    expect(p.stages[1]?.note).toMatch(/server log/)
  })

  it('an invalid manifest is the build’s problem, not the fetch’s', () => {
    const p = syncProgress(input({ repo: { ...fetched, last_sync_error: 'manifest_invalid' } }))
    expect(states(input({ repo: { ...fetched, last_sync_error: 'manifest_invalid' } }))).toEqual(['done', 'stuck', 'pending'])
    expect(p.stages[1]?.note).toMatch(/\.keel\/jobs\.yaml/)
    expect(p.fix).toBe('source')
  })

  it('no binding yet (still loading): no stage claims a state', () => {
    expect(syncProgress(input({ repo: null })).stages.every((s) => s.state === undefined)).toBe(true)
  })
})

describe('syncErrorText', () => {
  it('says each known code in words', () => {
    for (const code of ['credential_unavailable', 'url_refused', 'branch_not_found', 'known_host_required', 'fetch_failed', 'binding_disabled', 'history_rewritten', 'internal']) {
      expect(syncErrorText(code)).not.toMatch(/_/)
    }
  })

  it('falls back to the code with spaces', () => {
    expect(syncErrorText('something_new')).toBe('something new')
  })
})

describe('syncFault', () => {
  it('is nothing while the last sync worked', () => {
    expect(syncFault({ last_sync_error: null })).toBeNull()
  })

  it('tells a refused credential from a fetch that failed for another reason', () => {
    const rejected = syncFault({ last_sync_error: 'credential_rejected' })
    expect(rejected).toMatchObject({ title: 'Sync stopped', stopped: true, credential: true })
    expect(rejected?.text).toMatch(/refused access.*expired/)
    expect(syncFault({ last_sync_error: 'fetch_failed' })).toMatchObject({ stopped: true, credential: false })
    expect(fixedInSource('credential_rejected')).toBe(true)
  })

  it('a rewritten history has no last good sync to show', () => {
    expect(syncFault({ last_sync_error: 'history_rewritten' })).toMatchObject({ stopped: true, dated: false })
  })

  it('an invalid manifest did sync', () => {
    expect(syncFault({ last_sync_error: 'manifest_invalid' })).toMatchObject({ title: 'Manifest invalid', stopped: false })
  })
})
