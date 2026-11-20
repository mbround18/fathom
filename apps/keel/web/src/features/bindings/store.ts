/**
 * Bindings, receivers, deliveries and credentials (spec 055 US1, T052). One store for both pages:
 * the receivers page binds receivers to the bindings listed here.
 *
 * Lists follow whatever the server sends (replies and pushes alike): `Bindings`, `Binding`,
 * `Receivers`, `Deliveries`, `DeliveryReceived`, `Credentials`. Every change goes through the
 * shared preview → confirm dialog (`@/app/change/store`); once any change is confirmed the
 * workspace's lists load again. `OpError` and `Denied` count only when they answer a command sent
 * from here.
 *
 * A receiver's secret arrives once, in `ReceiverSecret` answering the confirm; it is held until
 * dismissed and never stored anywhere else.
 */
import { create } from 'zustand'

import { useChange, type ProposeOptions } from '@/app/change/store'
import { onChange } from '@/app/live'
import { onReconnected, onServerEvent, sendCmd } from '@/app/connection'
import { loadList, type Refusal } from '@/app/load'
import type {
  BindingInfo,
  Cmd,
  CredentialInfo,
  DeliveryInfo,
  Event,
  JobSummary,
  ReceiverInfo,
  RequestId,
} from '@/protocol/wire'

/** A commit, shortened for a table cell. */
export function short(commit: string | null): string {
  return commit ? commit.slice(0, 12) : '—'
}

const OFFLINE = 'Keel is not connected. Wait for it to reconnect, then try again.'
const DELIVERY_LIMIT = 200

export interface ReposState {
  workspace: string | null
  bindings: BindingInfo[]
  detail: { binding: BindingInfo; jobs: JobSummary[] } | null
  receivers: ReceiverInfo[]
  deliveries: DeliveryInfo[]
  credentials: CredentialInfo[]
  /** Which lists have answered for this workspace, so an empty one means none rather than not yet. */
  loaded: { bindings: boolean; receivers: boolean; credentials: boolean }
  /** Why each list failed to load, until it loads. */
  failed: Record<ListName, Refusal | null>
  /** A receiver's secret, shown once. */
  secret: { url: string; secret: string } | null
  error: string | null
  /** Picks the workspace and loads its lists. */
  load: (workspace: string) => void
  open: (binding: string | null) => void
  /** Opens the shared change dialog for a `Preview*` command titled `title`. */
  propose: (title: string, cmd: Cmd, options?: ProposeOptions) => void
  sync: (binding: string) => void
  dismissSecret: () => void
  clearError: () => void
}

/** Commands sent from here, so their errors and previews land here. */
const mine = new Set<RequestId>()

function send(cmd: Cmd): boolean {
  const id = sendCmd(cmd)
  if (id === null) {
    useRepos.setState({ error: OFFLINE })
    return false
  }
  mine.add(id)
  return true
}

function upsert<T extends { id: string }>(items: T[], item: T, front = false): T[] {
  const i = items.findIndex((x) => x.id === item.id)
  if (i >= 0) return items.map((x) => (x.id === item.id ? item : x))
  return front ? [item, ...items] : [...items, item]
}

const NOT_LOADED = { bindings: false, receivers: false, credentials: false }
const NOT_FAILED = { bindings: null, receivers: null, credentials: null }

type ListName = keyof typeof NOT_LOADED

/** Lists one of the workspace's lists. The list itself lands in `onServerEvent`, which takes pushes too. */
function list(workspace: string, name: ListName, cmd: Cmd, answer: Event['type']): void {
  const settle = (failed: Refusal | null) => {
    if (useRepos.getState().workspace === workspace) useRepos.setState((s) => ({ failed: { ...s.failed, [name]: failed } }))
  }
  settle(null)
  loadList(cmd, (event) => (event.type === answer ? true : undefined), {
    loaded: () => {
      settle(null)
    },
    failed: settle,
  })
}

export const useRepos = create<ReposState>()((set, get) => ({
  workspace: null,
  bindings: [],
  detail: null,
  receivers: [],
  deliveries: [],
  credentials: [],
  loaded: NOT_LOADED,
  failed: NOT_FAILED,
  secret: null,
  error: null,

  load: (workspace) => {
    if (get().workspace !== workspace) {
      set({
        workspace,
        bindings: [],
        detail: null,
        receivers: [],
        deliveries: [],
        credentials: [],
        loaded: NOT_LOADED,
        failed: NOT_FAILED,
      })
    }
    list(workspace, 'bindings', { type: 'ListBindings', data: { workspace } }, 'Bindings')
    list(workspace, 'receivers', { type: 'ListReceivers', data: { workspace } }, 'Receivers')
    list(workspace, 'credentials', { type: 'ListCredentials', data: { workspace } }, 'Credentials')
    send({
      type: 'ListDeliveries',
      data: { workspace, receiver: null, binding: null, decision: null, from: null, to: null },
    })
  },
  open: (binding) => {
    if (binding === null) set({ detail: null })
    else send({ type: 'GetBinding', data: { binding } })
  },
  propose: (title, cmd, options) => {
    set({ error: null })
    // What the confirm answers belongs here: the binding it made or changed, a receiver's secret.
    useChange.getState().propose(
      title,
      cmd,
      (event) => {
        if (event.type === 'Binding') set({ detail: event.data })
        else if (event.type === 'ReceiverSecret') set({ secret: event.data })
      },
      options,
    )
  },
  sync: (binding) => {
    set({ error: null })
    send({ type: 'SyncBinding', data: { binding } })
  },
  dismissSecret: () => {
    set({ secret: null })
  },
  clearError: () => {
    set({ error: null })
  },
}))

onServerEvent(({ reply_to, event }) => {
  const s = useRepos.getState()
  const ours = reply_to !== undefined && mine.has(reply_to)
  switch (event.type) {
    case 'Bindings':
      useRepos.setState((s) => ({ bindings: event.data.items, loaded: { ...s.loaded, bindings: true } }))
      break
    case 'Binding': {
      const { binding, jobs } = event.data
      if (s.workspace !== null && binding.workspace !== s.workspace) break
      const showing = ours || s.detail?.binding.id === binding.id
      useRepos.setState({
        bindings: upsert(s.bindings, binding),
        ...(showing ? { detail: { binding, jobs } } : {}),
      })
      break
    }
    case 'BindingSynced':
      // Refresh what changed: the list always, the detail when it is the one open.
      if (s.workspace) sendCmd({ type: 'ListBindings', data: { workspace: s.workspace } })
      if (s.detail?.binding.id === event.data.binding) {
        sendCmd({ type: 'GetBinding', data: { binding: event.data.binding } })
      }
      break
    case 'Receivers':
      useRepos.setState((s) => ({ receivers: event.data.items, loaded: { ...s.loaded, receivers: true } }))
      break
    case 'Deliveries':
      useRepos.setState({ deliveries: event.data.items })
      break
    case 'DeliveryReceived':
      useRepos.setState({
        deliveries: upsert(s.deliveries, event.data.delivery, true).slice(0, DELIVERY_LIMIT),
      })
      break
    case 'Credentials':
      useRepos.setState((s) => ({ credentials: event.data.items, loaded: { ...s.loaded, credentials: true } }))
      break
    case 'OpError':
      if (ours) useRepos.setState({ error: event.data.message })
      break
    case 'Denied':
      if (ours) useRepos.setState({ error: `Not allowed: ${event.data.reason}` })
      break
    default:
      break
  }
})

function reload(): void {
  const ws = useRepos.getState().workspace
  if (ws) useRepos.getState().load(ws)
}

onReconnected(reload)
onChange(reload)
