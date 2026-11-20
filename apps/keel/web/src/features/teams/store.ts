/**
 * Governance state (spec 055 US6 T038): workspaces, teams, users and API tokens.
 *
 * `load(kind)` asks for a list through `loadList`. A refusal (`Denied`, `OpError`, or Keel not
 * connected) is kept per list and shown as the server sent it; the page never decides on its own
 * who may see what. Changes go through the shared preview → confirm flow (`@/app/change/store`);
 * once one is confirmed, every list on show loads again.
 */
import { create } from 'zustand'

import { onChangeConfirmed } from '@/app/change/store'
import { onReconnected } from '@/app/connection'
import { loadList, type Refusal } from '@/app/load'
import type { ApiTokenInfo, Cmd, Event, TeamInfo, UserInfo, WorkspaceInfo } from '@/protocol/wire'

export type ListKind = 'workspaces' | 'teams' | 'users' | 'tokens'

const LIST_CMD: Record<ListKind, Cmd> = {
  workspaces: { type: 'ListWorkspaces' },
  teams: { type: 'ListTeams' },
  users: { type: 'ListUsers' },
  tokens: { type: 'ListApiTokens' },
}

export type { Refusal } from '@/app/load'

export interface GovernanceState {
  workspaces: WorkspaceInfo[] | null
  teams: TeamInfo[] | null
  users: UserInfo[] | null
  tokens: ApiTokenInfo[] | null
  refused: Partial<Record<ListKind, Refusal>>
  load: (kind: ListKind) => void
}

onReconnected(() => {
  const s = useGovernance.getState()
  for (const kind of loadedKinds(s)) s.load(kind)
})

// Any confirmed change can rename, add or remove what these lists show (a workspace's first
// binding becomes its primary repository, a grant changes a team), so reload what is loaded.
onChangeConfirmed(() => {
  const s = useGovernance.getState()
  for (const kind of loadedKinds(s)) s.load(kind)
})

/** The list `kind` asked for, as a patch, when `event` is it. */
function listOf(kind: ListKind, event: Event): Partial<GovernanceState> | undefined {
  if (event.type === 'Workspaces' && kind === 'workspaces') return { workspaces: event.data.items }
  if (event.type === 'Teams' && kind === 'teams') return { teams: event.data.items }
  if (event.type === 'Users' && kind === 'users') return { users: event.data.items }
  if (event.type === 'ApiTokens' && kind === 'tokens') return { tokens: event.data.items }
  return undefined
}

function loadedKinds(s: GovernanceState): ListKind[] {
  return (Object.keys(LIST_CMD) as ListKind[]).filter((k) => s[k] !== null || s.refused[k] !== undefined)
}

export const useGovernance = create<GovernanceState>()((set, get) => ({
  workspaces: null,
  teams: null,
  users: null,
  tokens: null,
  refused: {},

  load: (kind) => {
    const without = (): GovernanceState['refused'] =>
      Object.fromEntries(Object.entries(get().refused).filter(([k]) => k !== kind))
    set({ refused: without() })
    loadList(LIST_CMD[kind], (event) => listOf(kind, event), {
      loaded: (patch) => {
        set({ ...patch, refused: without() })
      },
      failed: (r) => {
        set({ [kind]: null, refused: { ...without(), [kind]: r } })
      },
    })
  },
}))
