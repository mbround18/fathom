/** Spec 072 FR-005: only the plan for the current choice of profiles may be confirmed. */
import { beforeEach, describe, expect, it } from 'vitest'

import { useConverge } from '@/features/converge/store'
import type { ConvergePlan, Event } from '@/protocol/wire'

import { frames, resetSession, signIn } from './session-helpers'

const target = { binding_id: 'b', hosts: { kind: 'hosts' as const, ids: ['h1'] }, check: false }

const planOf = (profiles: string[]): ConvergePlan => ({
  binding_id: 'b',
  commit: 'a'.repeat(40),
  inventory_revision: 'rev-1',
  check: false,
  hosts: [{ host_id: 'h1', host: 'alpha', profiles, steps: [], refusals: [], skipped: [] }],
  policy: { requires_approval: false, approvals_needed: 0, four_eyes: false, approval_ttl_secs: 3600 },
  review: [],
  replaces: [],
  blocked_by: [],
})

describe('a choice of profiles', () => {
  let s: ReturnType<typeof signIn>
  const sent = () => frames(s).filter((f) => f.cmd?.type === 'PreviewConverge')
  const answer = (id: number | undefined, token: string, profiles: string[]) => {
    s.serverSend({ reply_to: id, event: { type: 'ConvergePlan', data: { preview_token: token, plan: planOf(profiles) } } as unknown as Event })
  }

  beforeEach(() => {
    resetSession()
    useConverge.getState().close()
    s = signIn()
    useConverge.getState().preview(target)
  })

  it('offers the first plan’s profiles, and keeps offering them once narrowed', () => {
    answer(sent()[0]?.id, 't1', ['web', 'base'])
    expect(useConverge.getState().options).toEqual(['base', 'web'])
    useConverge.getState().setProfiles(['web'])
    expect(useConverge.getState().token).toBeNull()
    answer(sent()[1]?.id, 't2', ['web'])
    expect(useConverge.getState()).toMatchObject({ token: 't2', options: ['base', 'web'] })
    useConverge.getState().setProfiles(['web', 'base'])
    expect(useConverge.getState().asked).toMatchObject({ target: { profiles: null } })
  })

  it('ignores the plan of an earlier choice that arrives late', () => {
    answer(sent()[0]?.id, 't1', ['base', 'web'])
    useConverge.getState().setProfiles(['web'])
    useConverge.getState().setProfiles(['base'])
    answer(sent()[1]?.id, 'late', ['web'])
    expect(useConverge.getState().token).toBeNull()
    answer(sent()[2]?.id, 't3', ['base'])
    expect(useConverge.getState().token).toBe('t3')
  })

  it('never asks for none', () => {
    answer(sent()[0]?.id, 't1', ['base', 'web'])
    useConverge.getState().setProfiles([])
    expect(sent()).toHaveLength(1)
    expect(useConverge.getState().token).toBe('t1')
  })

  it('checks the same hosts and profiles again when a report no longer matches the repository', () => {
    useConverge.getState().preview({ ...target, profiles: ['web'], expect_commit: 'c'.repeat(40) })
    s.serverSend({
      reply_to: sent().at(-1)?.id,
      event: { type: 'OpError', data: { code: 'check_outdated', message: 'The repository has moved on.' } } as unknown as Event,
    })
    expect(useConverge.getState()).toMatchObject({ outdated: true, token: null })
    useConverge.getState().checkAgain()
    const again = sent().at(-1)?.cmd?.data
    expect(again).toMatchObject({ binding_id: 'b', hosts: target.hosts, check: true, profiles: ['web'] })
    expect(again).not.toHaveProperty('expect_commit')
  })
})
