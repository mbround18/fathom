/**
 * The workspace setup checklist (src/features/setup/checklist.ts): what the empty Runs page says
 * is still to do before anything runs. Pure: the steps from the state the stores already hold.
 */
import { describe, expect, it } from 'vitest'

import { setupChecklist, type SetupInput } from '../../src/features/setup/checklist'

const URL = 'https://git.example.com/ops/ansible.git'
const ADMIN = { administer: true, operate: true }
const OPERATOR = { administer: false, operate: true }
const VIEWER = { administer: false, operate: false }

const repo = { url: URL, branch: 'main', last_sync_error: null, poll_interval: 300 }
const catalog = { commit: '3f2a9c1d0b7e6a5f4c3b2a1908f7e6d5c4b3a291', playbooks: 7 }

/** A workspace with nothing set up, seen by a workspace admin. */
function empty(over: Partial<SetupInput> = {}): SetupInput {
  return { primary: null, repo: null, catalog: null, receivers: [], hosts: [], runs: 0, can: ADMIN, ...over }
}

/** Everything but the first run. */
function ready(over: Partial<SetupInput> = {}): SetupInput {
  return empty({
    primary: 'b1',
    repo,
    catalog,
    receivers: [{ name: 'forgejo', status: 'active', bindings: ['b1'] }],
    hosts: [{ state: 'online' }, { state: 'offline' }, { state: 'revoked' }],
    ...over,
  })
}

const step = (input: SetupInput, key: string) => {
  const s = setupChecklist(input).steps.find((x) => x.key === key)
  if (!s) throw new Error(`no step ${key}`)
  return s
}

describe('setupChecklist', () => {
  it('lists the five steps in order', () => {
    expect(setupChecklist(empty()).steps.map((s) => s.key)).toEqual(['repository', 'sync', 'receiver', 'host', 'run'])
  })

  it('in an empty workspace, the repository is next and goes to Repository → Source', () => {
    const c = setupChecklist(empty())
    expect(c.next).toBe('repository')
    expect(c.done).toBe(0)
    expect(c.complete).toBe(false)
    expect(step(empty(), 'repository')).toMatchObject({ state: 'todo', action: { to: '/repository?tab=source' } })
  })

  it('blocks what needs the repository until there is one', () => {
    const c = setupChecklist(empty())
    expect(c.steps.map((s) => s.state)).toEqual(['todo', 'blocked', 'blocked', 'todo', 'blocked'])
    expect(step(empty(), 'sync').action).toBeUndefined()
    expect(step(empty(), 'run').note).toMatch(/sync/i)
  })

  it('a host can be added before the repository', () => {
    expect(step(empty(), 'host')).toMatchObject({ state: 'todo', action: { label: 'Add a host', to: '/hosts' } })
  })

  it('with a primary repository not synced yet, the sync is next and shows its URL as found', () => {
    const input = empty({ primary: 'b1', repo })
    const c = setupChecklist(input)
    expect(c.next).toBe('sync')
    expect(step(input, 'repository')).toMatchObject({ state: 'done', found: `${URL} on main` })
    expect(step(input, 'sync')).toMatchObject({ state: 'todo', action: { to: '/repository' } })
  })

  it('a failing sync is stuck, says why in words, and points at the fix', () => {
    const input = empty({ primary: 'b1', repo: { ...repo, last_sync_error: 'credential_unavailable' } })
    const s = step(input, 'sync')
    expect(s.state).toBe('stuck')
    expect(s.note).toMatch(/credential/)
    expect(s.note).not.toMatch(/_/)
    expect(s.action?.to).toBe('/repository?tab=source')
    expect(setupChecklist(input).next).toBe('sync')
  })

  it('a synced catalog shows its commit and playbooks', () => {
    expect(step(ready(), 'sync')).toMatchObject({ state: 'done', found: 'Commit 3f2a9c1d0b7e, 7 playbooks' })
  })

  it('a receiver counts only when it is active and bound to the primary', () => {
    expect(step(ready(), 'receiver')).toMatchObject({ state: 'done', found: 'forgejo' })
    const other = ready({ receivers: [{ name: 'gh', status: 'active', bindings: ['b2'] }] })
    expect(step(other, 'receiver').state).toBe('todo')
    const off = ready({ receivers: [{ name: 'gh', status: 'disabled', bindings: ['b1'] }] })
    expect(step(off, 'receiver').state).toBe('todo')
  })

  it('without a receiver, says how Keel finds new commits instead', () => {
    expect(step(ready({ receivers: [] }), 'receiver').note).toMatch(/every 5 minutes/)
    const noPoll = ready({ receivers: [], repo: { ...repo, poll_interval: null } })
    expect(step(noPoll, 'receiver').note).toMatch(/won.t see new pushes/)
  })

  it('counts hosts that are not revoked', () => {
    expect(step(ready(), 'host')).toMatchObject({ state: 'done', found: '2 hosts' })
    expect(step(ready({ hosts: [{ state: 'online' }] }), 'host').found).toBe('1 host')
    expect(step(ready({ hosts: [{ state: 'revoked' }] }), 'host').state).toBe('todo')
  })

  it('with everything but a run, the run is next and goes to Repository → Jobs', () => {
    const c = setupChecklist(ready())
    expect(c.next).toBe('run')
    expect(c.done).toBe(4)
    expect(step(ready(), 'run')).toMatchObject({ state: 'todo', action: { label: 'Start a run', to: '/repository?tab=jobs' } })
  })

  it('the optional receiver never jumps ahead of a required step', () => {
    expect(setupChecklist(ready({ receivers: [] })).next).toBe('run')
    expect(setupChecklist(ready({ receivers: [], runs: 1 })).next).toBe('receiver')
  })

  it('is complete once there is a run; the receiver is not required', () => {
    expect(setupChecklist(ready({ runs: 1 })).complete).toBe(true)
    expect(setupChecklist(ready({ runs: 1, receivers: [] })).complete).toBe(true)
    expect(setupChecklist(ready({ runs: 1 })).next).toBeNull()
  })

  it('an operator gets who can for admin steps, and the next step is one they can take', () => {
    const input = empty({ can: OPERATOR })
    const c = setupChecklist(input)
    expect(step(input, 'repository').action).toBeUndefined()
    expect(step(input, 'repository').whoCan).toBe('A workspace admin can set up the repository.')
    expect(c.next).toBe('host')
  })

  it('a viewer sees every step read-only, with who can', () => {
    const input = ready({ can: VIEWER, receivers: [] })
    const c = setupChecklist(input)
    expect(c.next).toBeNull()
    for (const s of c.steps) {
      expect(s.action).toBeUndefined()
      if (s.state !== 'done') expect(s.whoCan).toMatch(/can /)
    }
    expect(step(input, 'run').whoCan).toBe('An operator or workspace admin can start a run.')
  })
})
