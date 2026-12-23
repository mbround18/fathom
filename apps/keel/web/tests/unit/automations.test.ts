/** Automatic runs (spec 073): the words they are described in, the editor's draft, and the store. */
import { beforeEach, describe, expect, it } from 'vitest'

import { useChange } from '@/app/change/store'
import { useFlags } from '@/app/flags'
import {
  byJob,
  draftOf,
  draftProblems,
  driftText,
  emptyDraft,
  scheduleText,
  sortHosts,
  specOf,
  splitMinutes,
  stopped,
  turnText,
} from '@/features/automations/derive'
import { useAutomations } from '@/features/automations/store'
import { names } from '@/features/runs/names'
import type { AutomationInfo, AutomationPauseReason, AutomationSpec, AutomationTurn, Event, HostCheck } from '@/protocol/wire'

import { frames, lastCmd, resetSession, signIn } from './session-helpers'

const spec: AutomationSpec = {
  name: 'nightly',
  binding_id: 'b-1',
  hosts: { kind: 'hosts', ids: ['h-1'] },
  profiles: ['web'],
  mode: 'auto',
  schedule: { kind: 'weekly', days: [1, 5], hour: 2, minute: 30, timezone: 'Europe/Oslo' },
  signoff_days: 30,
}

const automation = (over: Partial<AutomationInfo> = {}): AutomationInfo => ({
  id: 'a-1',
  workspace: 'w-1',
  spec,
  state: 'active',
  pause: null,
  author: 'u-1',
  author_name: 'Ada',
  next_at: '2026-12-02T01:30:00Z',
  commit: 'b'.repeat(40),
  rolled_commit: null,
  signoffs: [],
  signoffs_needed: 1,
  signoffs_held: 1,
  cannot_sign: null,
  last_turn: null,
  ...over,
})

const turn = (over: Partial<AutomationTurn> = {}): AutomationTurn => ({
  id: 't-1',
  at: '2026-12-01T01:00:00Z',
  last_at: '2026-12-01T01:00:00Z',
  count: 1,
  kind: 'check',
  reason: null,
  commit: 'b'.repeat(40),
  run_id: 'r-1',
  run_state: 'succeeded',
  drift: null,
  ...over,
})

const paused = (reason: AutomationPauseReason, over: Partial<AutomationInfo> = {}) =>
  automation({ state: 'paused', pause: { reason, at: '2026-12-01T01:00:00Z', run_id: null }, ...over })

describe('words', () => {
  it('says a schedule', () => {
    expect(scheduleText({ kind: 'every', minutes: 60 })).toBe('Every hour')
    expect(scheduleText({ kind: 'every', minutes: 90 })).toBe('Every 90 minutes')
    expect(scheduleText({ kind: 'every', minutes: 2880 })).toBe('Every 2 days')
    expect(scheduleText(spec.schedule)).toBe('Mon and Fri at 02:30 (Europe/Oslo)')
    expect(scheduleText({ kind: 'weekly', days: [1, 2, 3, 4, 5, 6, 7], hour: 4, minute: 5, timezone: 'UTC' })).toBe(
      'Every day at 04:05 (UTC)',
    )
    expect(splitMinutes(1440)).toEqual({ n: 1, unit: 'days' })
  })

  it('says why it stopped and what to do, for every reason', () => {
    const reasons: AutomationPauseReason[] = [
      'person',
      'commit_changed',
      'plan_changed',
      'signoff_expired',
      'signer_lost',
      'policy_stricter',
      'run_failed',
    ]
    for (const reason of reasons) {
      const text = stopped(paused(reason))
      expect(text?.why, reason).toMatch(/\.$/)
      expect(text?.next, reason).toMatch(/\.$/)
    }
    expect(stopped(automation())).toBeNull()
  })

  it('names both commits when a new one paused it', () => {
    const signoffs = [
      { user: 'u-1', name: 'Ada', at: '2026-11-01T00:00:00Z', expires_at: '2026-12-31T00:00:00Z', commit: 'a'.repeat(40) },
    ]
    const why = stopped(paused('commit_changed', { signoffs }))?.why
    expect(why).toContain('aaaaaaa')
    expect(why).toContain('bbbbbbb')
  })

  it('says whose sign-off it waits for', () => {
    const waiting = automation({ state: 'awaiting_signoff', signoffs_needed: 2, signoffs_held: 1, spec: { ...spec, mode: 'yolo' } })
    expect(stopped(waiting)?.why).toBe('It has 1 of the 2 sign-offs it needs.')
    expect(stopped(waiting)?.next).toContain('workspace admin')
  })

  it('says what a turn did', () => {
    expect(turnText(turn({ drift: { in_sync: 2, drifted: 1, unchecked: 0 } }))).toBe('Check: 1 drifted')
    expect(turnText(turn({ kind: 'skipped', reason: 'busy', count: 3 }))).toMatch(/^Skipped 3 times: /)
    expect(turnText(turn({ kind: 'run' }))).toBe('Run')
    expect(turnText(turn({ kind: 'run', reason: 'drift' }))).toBe('Run: fixes drift')
    expect(driftText({ in_sync: 3, drifted: 0, unchecked: 0 })).toBe('3 in sync')
  })

  it('joins names', () => {
    expect([names([]), names(['Ada']), names(['Ada', 'Grace']), names(['Ada', 'Grace', 'Alan'])]).toEqual([
      '',
      'Ada',
      'Ada and Grace',
      'Ada, Grace and Alan',
    ])
  })
})

describe('a check report', () => {
  const check = (host: string, result: HostCheck['result']): HostCheck => ({
    host_id: host,
    host,
    result,
    failed_job: null,
    changes: [],
    more: 0,
  })

  it('puts drifted hosts first, then those it could not check', () => {
    const hosts = [check('a', 'in_sync'), check('b', 'unchecked'), check('d', 'drifted'), check('c', 'drifted')]
    expect(sortHosts(hosts).map((h) => h.host)).toEqual(['c', 'd', 'b', 'a'])
  })

  it('groups tasks by job, in the order they ran', () => {
    const at = (job: string, task: string) => ({ job, task, run_id: `r-${job}` })
    expect(byJob([at('base', 'one'), at('base', 'two'), at('web', 'three')])).toEqual([
      { job: 'base', run_id: 'r-base', tasks: ['one', 'two'] },
      { job: 'web', run_id: 'r-web', tasks: ['three'] },
    ])
  })
})

describe('the editor’s draft', () => {
  it('survives the round trip', () => {
    const draft = draftOf(spec, new Map([['h-1', 'alpha']]), 'UTC')
    expect(draft).toMatchObject({ reach: 'chosen', when: 'weekly', time: '02:30', timezone: 'Europe/Oslo' })
    expect(draftProblems(draft)).toEqual({})
    expect(specOf(draft, new Map([['alpha', 'h-1']]))).toEqual(spec)
  })

  it('names what is missing', () => {
    const empty = { ...emptyDraft('', 'UTC'), reach: 'chosen' as const, profiles: [], signoffDays: '0' }
    expect(Object.keys(draftProblems(empty)).sort()).toEqual(['binding', 'hosts', 'name', 'profiles', 'signoff'])
    expect(draftProblems({ ...emptyDraft('b', 'UTC'), name: 'x', when: 'every', every: '14', unit: 'minutes' })).toHaveProperty('schedule')
    expect(draftProblems({ ...emptyDraft('b', 'UTC'), name: 'x', when: 'weekly', days: [] })).toHaveProperty('schedule')
  })
})

describe('the store', () => {
  let s: ReturnType<typeof signIn>
  const reply = (type: Parameters<typeof lastCmd>[1], event: unknown) => {
    s.serverSend({ reply_to: lastCmd(s, type)?.id, event: event as Event })
  }

  beforeEach(() => {
    resetSession()
    useChange.getState().dismiss()
    useAutomations.setState(useAutomations.getInitialState())
    s = signIn()
  })

  it('reads the list, and again when one changes', () => {
    useAutomations.getState().load('w-1')
    reply('ListAutomations', { type: 'Automations', data: { workspace_id: 'w-1', held: true, automations: [automation()] } })
    expect(useAutomations.getState()).toMatchObject({ held: true, automations: [{ id: 'a-1' }] })
    const asked = () => frames(s).filter((f) => f.cmd?.type === 'ListAutomations').length
    const before = asked()
    s.serverSend({ event: { type: 'AutomationChanged', data: { workspace_id: 'w-1', automation_id: 'a-1' } } as unknown as Event })
    expect(asked()).toBe(before + 1)
  })

  it('confirms with ConfirmAutomation and the preview’s token', () => {
    useAutomations.getState().act(automation(), 'pause')
    expect(lastCmd(s, 'PreviewAutomationAction')?.cmd?.data).toEqual({ automation_id: 'a-1', action: 'pause' })
    reply('PreviewAutomationAction', {
      type: 'Preview',
      data: { preview_id: 'p-1', summary: 'Pauses nightly.', affected: [], warnings: [], step_up: null, expires_at: '2099-01-01T00:00:00Z' },
    })
    void useChange.getState().confirm()
    expect(lastCmd(s, 'ConfirmAutomation')?.cmd?.data).toEqual({ preview_token: 'p-1', step_up: null })
  })

  it('reads the server’s flags; one it does not report is off', () => {
    useFlags.setState({ on: null })
    useFlags.getState().load()
    reply('GetKeelBuild', { type: 'KeelBuild', data: { version: '1' } })
    expect(useFlags.getState().on).toEqual([])
    useFlags.getState().load()
    reply('GetKeelBuild', { type: 'KeelBuild', data: { version: '1', flags: ['automatic_runs'] } })
    expect(useFlags.getState().on).toEqual(['automatic_runs'])
  })
})
