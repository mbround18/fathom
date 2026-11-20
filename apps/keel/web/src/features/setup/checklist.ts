/**
 * The workspace setup checklist the empty Runs page shows: what is still to do before anything
 * runs, from state the stores already hold (workspace, primary binding, catalog, receivers,
 * hosts, runs). Pure, so the order, the next step and who can do each step are unit-tested.
 */
import { everyText, fixedInSource, syncErrorText } from '@/features/repository/sync'
import type { ActiveStatus, BindingInfo, HostInfo } from '@/protocol/wire'

export type StepKey = 'repository' | 'sync' | 'receiver' | 'host' | 'run'
export type StepState = 'done' | 'todo' | 'stuck' | 'blocked'

export interface SetupInput {
  /** The workspace's primary binding id, `null` when it has none. */
  primary: string | null
  /** The primary binding, when there is one. */
  repo: Pick<BindingInfo, 'url' | 'branch' | 'last_sync_error' | 'poll_interval'> | null
  /** The primary repository's catalog, `null` before the first build. */
  catalog: { commit: string; playbooks: number } | null
  receivers: { name: string; status: ActiveStatus; bindings: string[] }[]
  hosts: Pick<HostInfo, 'state'>[]
  runs: number
  can: { administer: boolean; operate: boolean }
}

export interface SetupStep {
  key: StepKey
  title: string
  state: StepState
  /** What was found, for a finished step. */
  found?: string
  /** Why it's stuck or blocked, or what to know before doing it. */
  note?: string
  /** Where it's done, when this person can do it and it isn't blocked. */
  action?: { label: string; to: string }
  /** Who can do it, when this person can't. */
  whoCan?: string
}

export interface SetupChecklist {
  steps: SetupStep[]
  /** The step this person should take next, or `null` when there is none they can take. */
  next: StepKey | null
  /** Steps done, out of `steps.length`. */
  done: number
  /** Every required step is done (the receiver is optional). */
  complete: boolean
}

const ADMIN = 'A workspace admin'
const OPERATOR = 'An operator or workspace admin'

const plural = (n: number, one: string) => `${String(n)} ${one}${n === 1 ? '' : 's'}`

export function setupChecklist(input: SetupInput): SetupChecklist {
  const { primary, repo, catalog, receivers, hosts, runs, can } = input

  /** One step: an action for those who can, who can for those who can't, nothing once done or blocked. */
  function step(
    key: StepKey,
    title: string,
    state: StepState,
    who: 'admin' | 'operator',
    verb: string,
    action: { label: string; to: string },
    more: Partial<SetupStep> = {},
  ): SetupStep {
    const allowed = who === 'admin' ? can.administer : can.operate
    const s: SetupStep = { key, title, state, ...more }
    if (state === 'done') return s
    if (!allowed) return { ...s, whoCan: `${who === 'admin' ? ADMIN : OPERATOR} can ${verb}.` }
    if (state === 'blocked') return s
    return { ...s, action }
  }

  const hasRepo = primary !== null
  const repository = step(
    'repository',
    'Set up the repository',
    hasRepo ? 'done' : 'todo',
    'admin',
    'set up the repository',
    { label: 'Set up the repository', to: '/repository?tab=source' },
    hasRepo && repo ? { found: `${repo.url} on ${repo.branch}` } : {},
  )

  const code = repo?.last_sync_error ?? null
  const syncState: StepState = catalog ? 'done' : !hasRepo ? 'blocked' : code ? 'stuck' : 'todo'
  const sync = step(
    'sync',
    'Sync it',
    syncState,
    code && fixedInSource(code) ? 'admin' : 'operator',
    code && fixedInSource(code) ? 'fix the repository' : 'sync the repository',
    code && fixedInSource(code)
      ? { label: 'Fix the repository', to: '/repository?tab=source' }
      : { label: 'See the sync', to: '/repository' },
    catalog
      ? { found: `Commit ${catalog.commit.slice(0, 12)}, ${plural(catalog.playbooks, 'playbook')}` }
      : !hasRepo
        ? { note: 'Needs the repository.' }
        : code
          ? { note: syncErrorText(code) }
          : { note: 'Keel fetches it and builds the catalog of playbooks, inventory and jobs.' },
  )

  const bound = hasRepo ? receivers.find((r) => r.status === 'active' && r.bindings.includes(primary)) : undefined
  const poll = repo?.poll_interval ?? null
  const receiver = step(
    'receiver',
    'Bind a receiver',
    bound ? 'done' : hasRepo ? 'todo' : 'blocked',
    'admin',
    'set up a receiver',
    { label: 'Set up a receiver', to: '/receivers' },
    bound
      ? { found: bound.name }
      : !hasRepo
        ? { note: 'Needs the repository.' }
        : {
            note:
              poll === null
                ? 'Optional, but without one Keel won’t see new pushes until someone syncs.'
                : `Optional. Without one, Keel checks for new commits ${everyText(poll)}.`,
          },
  )

  const live = hosts.filter((h) => h.state !== 'revoked').length
  const host = step(
    'host',
    'Add a host',
    live > 0 ? 'done' : 'todo',
    'operator',
    'add a host',
    { label: 'Add a host', to: '/hosts' },
    live > 0 ? { found: plural(live, 'host') } : {},
  )

  const runBlocked = !catalog || live === 0
  const run = step(
    'run',
    'Start the first run',
    runs > 0 ? 'done' : runBlocked ? 'blocked' : 'todo',
    'operator',
    'start a run',
    { label: 'Start a run', to: '/repository?tab=jobs' },
    runs > 0 ? { found: plural(runs, 'run') } : runBlocked ? { note: 'Needs a synced repository and a host.' } : {},
  )

  const steps = [repository, sync, receiver, host, run]
  const required = steps.filter((s) => s.key !== 'receiver')
  return {
    steps,
    // The optional receiver is next only when nothing required is left for this person.
    next: (required.find((s) => s.action !== undefined) ?? (receiver.action ? receiver : undefined))?.key ?? null,
    done: steps.filter((s) => s.state === 'done').length,
    complete: required.every((s) => s.state === 'done'),
  }
}
