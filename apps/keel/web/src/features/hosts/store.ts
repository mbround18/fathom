/**
 * Hosts (spec 055 US7, T088): the workspace's enrolled hosts and the SSH CA line runners pin.
 *
 * Lists follow what the server sends: `Hosts`, `Host` and the pushed `HostState` (online, offline,
 * revoked). Revoking goes through the shared change dialog (`@/app/change/store`), like every
 * change; the list loads again once one is confirmed. `OpError` and `Denied` count only when they
 * answer a command sent from here.
 *
 * Enrolling lives in the Enroll dialog (spec 060, `enroll-store.ts`), which holds the minted token.
 *
 * Changed outside Keel (spec 058 amendment A2): `HostInfo.changed_outside` marks a host whose
 * runner reported a run Keel did not make. The list can be narrowed to those hosts (the server
 * filters), and one host's detail (`GetHost`) carries the newest entries it reported. The pushed
 * `HostChangedOutside` says only that the flag moved, so the list and an open detail are re-read.
 */
import { create } from 'zustand'

import { useChange } from '@/app/change/store'
import { onReconnected, onServerEvent, sendCmd } from '@/app/connection'
import { onChange } from '@/app/live'
import { loadList, type Refusal } from '@/app/load'
import type { Cmd, HostDetail, HostInfo, RequestId, SshCaInfo } from '@/protocol/wire'

const OFFLINE = 'Keel is not connected. Wait for it to reconnect, then try again.'

export interface SshCa {
  cas: SshCaInfo[]
  /** The `@cert-authority * …` line for `keel_runner_host_ca`. */
  cert_authority: string
}

/** Splits "debian, web" or "debian web" into profile names. */
export function parseProfiles(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter((p) => p.length > 0))]
}

export interface HostsState {
  workspace: string | null
  hosts: HostInfo[]
  /** Whether `hosts` has answered for this workspace, so an empty list means no hosts. */
  loaded: boolean
  /** Why the list failed to load, until it loads. */
  failed: Refusal | null
  ssh: SshCa | null
  error: string | null
  /** List only hosts changed outside Keel. */
  changedOnly: boolean
  /** Only hosts that no longer matched the repository when last checked (spec 073). */
  driftedOnly: boolean
  /** The host whose detail is open, and its detail once it arrives. */
  open: string | null
  detail: HostDetail | null
  load: (workspace: string) => void
  setChangedOnly: (on: boolean) => void
  setDriftedOnly: (on: boolean) => void
  /** Shows every host again. */
  clearFilters: () => void
  /** Opens `host`'s detail (`GetHost`); `null` closes it. */
  show: (host: string | null) => void
  /** Opens the shared change dialog to revoke `host`. */
  revoke: (host: HostInfo) => void
  clearError: () => void
}

const mine = new Set<RequestId>()

function send(cmd: Cmd): boolean {
  const id = sendCmd(cmd)
  if (id === null) {
    useHosts.setState({ error: OFFLINE })
    return false
  }
  mine.add(id)
  return true
}

function list(workspace: string): void {
  const { changedOnly, driftedOnly } = useHosts.getState()
  const changed_outside = changedOnly ? true : null
  const drift = driftedOnly ? true : null
  useHosts.setState({ failed: null })
  loadList(
    { type: 'ListHosts', data: { workspace, profile: null, drift, changed_outside } },
    (event) => (event.type === 'Hosts' ? event.data.items : undefined),
    {
      loaded: (hosts) => {
        if (useHosts.getState().workspace === workspace) useHosts.setState({ hosts, loaded: true, failed: null })
      },
      failed: (failed) => {
        if (useHosts.getState().workspace === workspace) useHosts.setState({ failed })
      },
    },
  )
}

export const useHosts = create<HostsState>()((set, get) => ({
  workspace: null,
  hosts: [],
  loaded: false,
  failed: null,
  ssh: null,
  error: null,
  changedOnly: false,
  driftedOnly: false,
  open: null,
  detail: null,

  load: (workspace) => {
    if (get().workspace !== workspace) set({ workspace, hosts: [], loaded: false, open: null, detail: null })
    list(workspace)
    send({ type: 'GetSshCa' })
  },
  setChangedOnly: (on) => {
    set({ changedOnly: on })
    const workspace = get().workspace
    if (workspace) list(workspace)
  },
  setDriftedOnly: (on) => {
    set({ driftedOnly: on })
    const workspace = get().workspace
    if (workspace) list(workspace)
  },
  clearFilters: () => {
    set({ changedOnly: false, driftedOnly: false })
    const workspace = get().workspace
    if (workspace) list(workspace)
  },
  show: (host) => {
    set({ open: host, detail: null })
    if (host !== null) send({ type: 'GetHost', data: { host } })
  },
  revoke: (host) => {
    set({ error: null })
    useChange
      .getState()
      .propose(`Revoke ${host.inventory_name}`, { type: 'PreviewHostRevoke', data: { host: host.id } }, undefined, { tone: 'destructive' })
  },
  clearError: () => {
    set({ error: null })
  },
}))

function upsert(items: HostInfo[], host: HostInfo): HostInfo[] {
  if (items.some((x) => x.id === host.id)) return items.map((x) => (x.id === host.id ? host : x))
  return [...items, host].sort((a, b) => a.inventory_name.localeCompare(b.inventory_name))
}

onServerEvent(({ reply_to, event }) => {
  const s = useHosts.getState()
  const ours = reply_to !== undefined && mine.has(reply_to)
  switch (event.type) {
    case 'Host': {
      const { host } = event.data
      if (host.workspace !== s.workspace) break
      // Under a filter, a host it no longer matches leaves the list.
      const out = (s.changedOnly && !host.changed_outside) || (s.driftedOnly && host.drift?.drifted !== true)
      const hosts =
        out ? s.hosts.filter((h) => h.id !== host.id) : upsert(s.hosts, host)
      useHosts.setState(s.open === host.id ? { hosts, detail: event.data } : { hosts })
      break
    }
    case 'HostChangedOutside': {
      const { host } = event.data
      if (s.workspace) list(s.workspace)
      if (s.open === host) send({ type: 'GetHost', data: { host } })
      break
    }
    case 'HostState': {
      const { host, state } = event.data
      if (s.hosts.some((h) => h.id === host)) {
        useHosts.setState({ hosts: s.hosts.map((h) => (h.id === host ? { ...h, state } : h)) })
      } else if (s.workspace) {
        // A host this list has not seen yet (just enrolled): re-list.
        list(s.workspace)
      }
      break
    }
    case 'HostReachChanged': {
      // Spec 067: a relay came or went, so this host's path to Keel changed.
      const { host, reach } = event.data
      if (!s.hosts.some((h) => h.id === host)) break
      const hosts = s.hosts.map((h) => (h.id === host ? { ...h, reach } : h))
      const detail = s.detail?.host.id === host ? { ...s.detail, host: { ...s.detail.host, reach } } : s.detail
      useHosts.setState({ hosts, detail })
      break
    }
    case 'SshCa':
      if (ours) useHosts.setState({ ssh: { cas: event.data.cas, cert_authority: event.data.cert_authority } })
      break
    case 'OpError':
      if (ours) useHosts.setState({ error: event.data.message })
      break
    case 'Denied':
      if (ours) useHosts.setState({ error: `Not allowed: ${event.data.reason}` })
      break
    default:
      break
  }
})

onReconnected(() => {
  const { workspace, load } = useHosts.getState()
  if (workspace) load(workspace)
})

onChange(() => {
  const { workspace, load } = useHosts.getState()
  if (workspace) load(workspace)
})
