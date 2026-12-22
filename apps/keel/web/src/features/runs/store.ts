/**
 * Runs (spec 055 US2, T072): the workspace's run list and the one run open, with its hosts and
 * its output.
 *
 * Lists follow what the server sends: `Runs`, `Run` and the pushed `RunState`. Opening a run sends
 * `GetRun` and `SubscribeRun{from_seq: 0}`; the reply is `RunSubscribed` and the stored output, then
 * output is pushed live as `RunEvent`/`RunLog`. Every line carries a seq, so after a reconnect the
 * store resubscribes from the last seq it holds and nothing is shown twice or skipped. A run that
 * changes state is re-read, so its host table and summary follow.
 *
 * `RunChecksChanged` (spec 068 US7) updates a run's required checks in place.
 *
 * Cancelling goes through the shared change dialog (`@/app/change/store`), like every change; the
 * open run and the list are read again once it is confirmed.
 */
import { create } from 'zustand'

import { useChange, type ProposeOptions } from '@/app/change/store'
import { onReconnected, onServerEvent, sendCmd } from '@/app/connection'
import { onChange } from '@/app/live'
import { loadList, type Refusal } from '@/app/load'
import type { Cmd, RequestId, RunHostInfo, RunInfo, RunPhase } from '@/protocol/wire'

/** A commit, shortened for a table cell. */
export function short(commit: string | null): string {
  return commit ? commit.slice(0, 12) : '—'
}

const ACTIVE: readonly RunPhase[] = ['waiting_checks', 'needs_review', 'pending_approval', 'queued', 'running']

/** A run that can still change: one that has not ended. */
export function active(state: RunPhase): boolean {
  return ACTIVE.includes(state)
}

/**
 * Reasons whose code reads poorly with its underscores replaced. Keyed by string: the runner's
 * refusals (spec 061 `params_mismatch`) may reach a page built before the bindings name them.
 */
const REASON_LABEL: Record<string, string> = {
  params_mismatch: 'Inputs don’t match the job',
  approval_denied: 'Approval denied',
  approval_expired: 'Approval expired',
  checks_failed: 'A required check failed',
  checks_timeout: 'Required checks timed out',
  runner_too_old: 'A runner is too old for this manifest',
  replaced: 'Replaced by a newer converge',
  signed_mode_required: 'A host requires signed commits, and the binding isn’t in signed mode',
}

/** `cancelled_by_user` as "cancelled by user". */
export function reasonText(reason: string | null): string {
  if (!reason) return ''
  return REASON_LABEL[reason] ?? reason.replace(/_/g, ' ')
}

/** Why a host refused its run, in words. */
export function hostRefusalText(refusal: string): string {
  return refusal === 'unsigned' ? 'requires signed commits' : reasonText(refusal)
}

const OFFLINE = 'Keel is not connected. Wait for it to reconnect, then try again.'
/** Most recent output lines kept on screen; older ones are counted as dropped. */
export const MAX_LINES = 10_000

export interface RunDetail {
  run: RunInfo
  hosts: RunHostInfo[]
}

export interface RunsState {
  workspace: string | null
  /** The state the list is filtered to (spec 064: `pending_approval`), or `null` for all. */
  state: RunPhase | null
  runs: RunInfo[]
  /** Whether `runs` has answered for this workspace, so an empty list means no runs. */
  loaded: boolean
  /** Why the list failed to load, until it loads. */
  failed: Refusal | null
  /** The run open, by id, once `Run` answers. */
  open: string | null
  detail: RunDetail | null
  /** Output lines of the open run; a partial last line is held in `partial`. */
  lines: string[]
  partial: string
  dropped: number
  /** Highest seq of the open run's output received. */
  seq: number
  error: string | null
  load: (workspace: string, state?: RunPhase | null) => void
  /** Opens a run (or closes it with `null`): reads it and subscribes to its output. */
  watch: (run: string | null) => void
  /** Opens the shared change dialog for a `Preview*` command titled `title`. */
  propose: (title: string, cmd: Cmd, options?: ProposeOptions) => void
  clearError: () => void
}

const mine = new Set<RequestId>()

function send(cmd: Cmd): boolean {
  const id = sendCmd(cmd)
  if (id === null) {
    useRuns.setState({ error: OFFLINE })
    return false
  }
  mine.add(id)
  return true
}

/** Appends `text` to the output, splitting it into lines. */
function append(s: RunsState, text: string): Pick<RunsState, 'lines' | 'partial' | 'dropped'> {
  const parts = (s.partial + text.replace(/\r\n/g, '\n')).split('\n')
  const partial = parts.pop() ?? ''
  let lines = parts.length > 0 ? [...s.lines, ...parts] : s.lines
  let dropped = s.dropped
  if (lines.length > MAX_LINES) {
    dropped += lines.length - MAX_LINES
    lines = lines.slice(lines.length - MAX_LINES)
  }
  return { lines, partial, dropped }
}

/** An event line for the log: what Ansible was doing, on which host. */
function eventLine(kind: string, host: string | null, task: string | null): string {
  const parts = [`[keel] ${kind}`]
  if (task) parts.push(task)
  if (host) parts.push(`(${host})`)
  return `${parts.join(' ')}\n`
}

export const useRuns = create<RunsState>()((set, get) => ({
  workspace: null,
  state: null,
  runs: [],
  loaded: false,
  failed: null,
  open: null,
  detail: null,
  lines: [],
  partial: '',
  dropped: 0,
  seq: 0,
  error: null,

  load: (workspace, state = null) => {
    if (get().workspace !== workspace || get().state !== state) set({ workspace, state, runs: [], loaded: false })
    set({ failed: null })
    const current = () => get().workspace === workspace && get().state === state
    loadList(
      { type: 'ListRuns', data: { workspace, binding: null, host: null, actor: null, state, from: null, to: null } },
      (event) => (event.type === 'Runs' ? event.data.items : undefined),
      {
        loaded: (runs) => {
          if (current()) set({ runs, loaded: true, failed: null })
        },
        failed: (failed) => {
          if (current()) set({ failed })
        },
      },
    )
  },
  watch: (run) => {
    const was = get().open
    if (was === run) return
    if (was !== null) sendCmd({ type: 'UnsubscribeRun', data: { run: was } })
    set({ open: run, detail: null, lines: [], partial: '', dropped: 0, seq: 0, error: null })
    if (run === null) return
    send({ type: 'GetRun', data: { run } })
    send({ type: 'SubscribeRun', data: { run, from_seq: 0 } })
  },
  propose: (title, cmd, options) => {
    set({ error: null })
    useChange.getState().propose(title, cmd, undefined, options)
  },
  clearError: () => {
    set({ error: null })
  },
}))

function upsert(items: RunInfo[], run: RunInfo): RunInfo[] {
  const i = items.findIndex((x) => x.id === run.id)
  if (i >= 0) return items.map((x) => (x.id === run.id ? run : x))
  return [run, ...items]
}

onServerEvent(({ reply_to, event }) => {
  const s = useRuns.getState()
  const ours = reply_to !== undefined && mine.has(reply_to)
  switch (event.type) {
    case 'Run': {
      const { run, hosts } = event.data
      if (s.workspace !== null && run.workspace !== s.workspace && s.open !== run.id) break
      useRuns.setState({
        runs: s.workspace === run.workspace ? upsert(s.runs, run) : s.runs,
        ...(s.open === run.id ? { detail: { run, hosts } } : {}),
      })
      break
    }
    case 'RunState': {
      const { run, state, reason } = event.data
      useRuns.setState({
        runs: s.runs.map((r) => (r.id === run ? { ...r, state, reason } : r)),
        ...(s.detail?.run.id === run ? { detail: { ...s.detail, run: { ...s.detail.run, state, reason } } } : {}),
      })
      // Re-read the open run, so its hosts and summary follow its state.
      if (s.open === run) sendCmd({ type: 'GetRun', data: { run } })
      // A run this list has not seen yet: re-list.
      else if (s.workspace && !s.runs.some((r) => r.id === run)) {
        sendCmd({
          type: 'ListRuns',
          data: { workspace: s.workspace, binding: null, host: null, actor: null, state: s.state, from: null, to: null },
        })
      }
      break
    }
    // Spec 068 US7: the required checks a waiting run sees moved.
    case 'RunChecksChanged': {
      const { run_id, checks } = event.data
      useRuns.setState({
        runs: s.runs.map((r) => (r.id === run_id ? { ...r, checks } : r)),
        ...(s.detail?.run.id === run_id ? { detail: { ...s.detail, run: { ...s.detail.run, checks } } } : {}),
      })
      break
    }
    // `RunSubscribed` names the head seq; the stored lines after `from_seq` follow it, each
    // carrying its own seq, so the store advances on the lines, not on this.
    case 'RunLog': {
      const { run, seq, text } = event.data
      if (run !== s.open || seq <= s.seq) break
      useRuns.setState({ seq, ...append(s, text) })
      break
    }
    case 'RunEvent': {
      const { run, seq, kind, host, task } = event.data
      if (run !== s.open || seq <= s.seq) break
      useRuns.setState({ seq, ...append(s, eventLine(kind, host, task)) })
      break
    }
    case 'OpError':
      if (ours) useRuns.setState({ error: event.data.message })
      break
    case 'Denied':
      if (ours) useRuns.setState({ error: `Not allowed: ${event.data.reason}` })
      break
    default:
      break
  }
})

onReconnected(() => {
  const { workspace, state, open, seq, load } = useRuns.getState()
  if (workspace) load(workspace, state)
  if (open) {
    send({ type: 'GetRun', data: { run: open } })
    send({ type: 'SubscribeRun', data: { run: open, from_seq: seq } })
  }
})

onChange(() => {
  const { workspace, state, open, load } = useRuns.getState()
  if (workspace) load(workspace, state)
  if (open) send({ type: 'GetRun', data: { run: open } })
})
