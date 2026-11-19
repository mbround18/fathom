/**
 * Join requests (spec 055 T148, contracts/join.md "Accepting and rejecting"): one workspace's
 * requests, narrowed by state (pending by default; the server filters).
 *
 * The pushed `JoinRequested` adds or updates a request without a reload; `JoinRequestDecided` (the
 * answer to a confirmed accept or reject, also pushed to the workspace) moves it out of a pending
 * list. Accepting one request and rejecting go through the governance confirm dialog
 * (`useGovernance.propose`).
 *
 * Spec 070 adds:
 *
 * - A selection of pending requests and the bulk accept flow (`useBulkAccept`). It runs its own
 *   preview → confirm rather than the governance dialog, because the server can answer either step
 *   with `JoinBatchProblems`: the dialog then lists the problems and offers to accept the others
 *   (`skip_failing`). While the passkey prompt is up the dialog steps aside (`phase: 'stepping'`).
 * - Pre-approved tokens (`usePreapproved`): the list, `PreapprovedTokenChanged` pushes, profile
 *   suggestions for typed names, and the token's secret, kept in memory until dismissed.
 */
import { create } from 'zustand'

import { onReconnected, onServerEvent, sendCmd } from '@/app/connection'
import { loadList, OFFLINE, refusalOf, type Refusal } from '@/app/load'
import { useSession } from '@/app/session-store'
import { usePasskeys } from '@/features/passkeys/store'
import type {
  Cmd,
  Event,
  JoinBatchProblem,
  JoinRequestInfo,
  JoinRequestState,
  PasskeyAssertion,
  PreapprovedTokenInfo,
  Preview,
  RequestId,
} from '@/protocol/wire'

import { batchPrefill, MAX_BATCH, selectAllPending, upsertRequest, type BatchRow } from './join'

export interface JoinRequestsState {
  workspace: string | null
  /** Narrow to this state; `null` lists every state. */
  state: JoinRequestState | null
  items: JoinRequestInfo[]
  loaded: boolean
  failed: Refusal | null
  /** Pending requests picked for a bulk accept. */
  selected: ReadonlySet<string>
  /** Set when "Select all pending" took only the first `MAX_BATCH`. */
  capped: string | null
  load: (workspace: string) => void
  setState: (state: JoinRequestState | null) => void
  toggle: (id: string, on: boolean) => void
  selectAll: () => void
  clearSelection: () => void
}

function list(workspace: string, state: JoinRequestState | null): void {
  useJoinRequests.setState({ failed: null })
  loadList(
    { type: 'ListJoinRequests', data: { workspace, state } },
    (event) => (event.type === 'JoinRequests' ? event.data.items : undefined),
    {
      loaded: (items) => {
        const s = useJoinRequests.getState()
        if (s.workspace !== workspace || s.state !== state) return
        const pending = new Set(items.filter((r) => r.state === 'pending').map((r) => r.id))
        useJoinRequests.setState({ items, loaded: true, failed: null, selected: new Set([...s.selected].filter((id) => pending.has(id))) })
      },
      failed: (failed) => {
        if (useJoinRequests.getState().workspace === workspace) useJoinRequests.setState({ failed })
      },
    },
  )
}

export const useJoinRequests = create<JoinRequestsState>()((set, get) => ({
  workspace: null,
  state: 'pending',
  items: [],
  loaded: false,
  failed: null,
  selected: new Set(),
  capped: null,

  load: (workspace) => {
    if (get().workspace !== workspace) set({ workspace, items: [], loaded: false, selected: new Set(), capped: null })
    list(workspace, get().state)
  },
  setState: (state) => {
    set({ state, items: [], loaded: false })
    const workspace = get().workspace
    if (workspace) list(workspace, state)
  },
  toggle: (id, on) => {
    const next = new Set(get().selected)
    if (on && next.size < MAX_BATCH) next.add(id)
    else next.delete(id)
    set({ selected: next, capped: null })
  },
  selectAll: () => {
    const { ids, pending } = selectAllPending(get().items)
    set({
      selected: ids,
      capped:
        pending > MAX_BATCH
          ? `Selected the first ${String(MAX_BATCH)} of ${String(pending)} pending requests. A batch takes at most ${String(MAX_BATCH)}.`
          : null,
    })
  },
  clearSelection: () => {
    set({ selected: new Set(), capped: null })
  },
}))

onServerEvent(({ event }) => {
  if (event.type !== 'JoinRequested' && event.type !== 'JoinRequestDecided') return
  const { request } = event.data
  const s = useJoinRequests.getState()
  if (request.workspace !== s.workspace) return
  const selected = request.state === 'pending' || !s.selected.has(request.id) ? s.selected : new Set([...s.selected].filter((id) => id !== request.id))
  useJoinRequests.setState({ items: upsertRequest(s.items, request, s.state), selected })
})

onReconnected(() => {
  const { workspace, load } = useJoinRequests.getState()
  if (workspace) load(workspace)
  const pre = usePreapproved.getState()
  if (pre.workspace && pre.loaded) pre.load(pre.workspace)
})

// --- Bulk accept (spec 070 US1) -----------------------------------------------------------------

export type BulkPhase = 'editing' | 'checking' | 'problems' | 'preview' | 'stepping' | 'confirming' | 'refused' | 'done'

export interface Bulk {
  workspace: string
  rows: BatchRow[]
  converge: boolean
  phase: BulkPhase
  /** What the server found wrong, by request. */
  problems: JoinBatchProblem[]
  preview: Preview | null
  refusal: Refusal | null
  /** How the batch ended. */
  result: { accepted: number; skipped: number } | null
}

export interface BulkAcceptState {
  bulk: Bulk | null
  /** Opens the dialog on the selected requests. */
  open: () => void
  editRow: (request: string, patch: Partial<Pick<BatchRow, 'inventoryName' | 'profiles'>>) => void
  removeRow: (request: string) => void
  setConverge: (on: boolean) => void
  /** Back from a preview or problem list to the editable table. */
  edit: () => void
  /** Asks the server to check the rows: `skip` accepts the others when some fail. */
  check: (skip: boolean) => void
  confirm: () => Promise<void>
  close: () => void
}

/** Replies the open batch is waiting for, by request id. */
const bulkReplies = new Map<RequestId, (event: Event) => void>()
let bulkGen = 0

function sendBulk(cmd: Cmd, handle: (event: Event) => void): boolean {
  const gen = bulkGen
  const id = sendCmd(cmd)
  if (id === null) return false
  bulkReplies.set(id, (event) => {
    if (gen === bulkGen) handle(event)
  })
  return true
}

export const useBulkAccept = create<BulkAcceptState>()((set, get) => {
  const patch = (gen: number, p: Partial<Bulk>): void => {
    const b = get().bulk
    if (gen === bulkGen && b) set({ bulk: { ...b, ...p } })
  }

  return {
    bulk: null,

    open: () => {
      const { workspace, items, selected } = useJoinRequests.getState()
      if (!workspace) return
      bulkGen++
      bulkReplies.clear()
      const rows = batchPrefill(items.filter((r) => selected.has(r.id)))
      set({ bulk: { workspace, rows, converge: true, phase: 'editing', problems: [], preview: null, refusal: null, result: null } })
    },

    editRow: (request, p) => {
      const b = get().bulk
      if (!b) return
      set({ bulk: { ...b, rows: b.rows.map((r) => (r.request === request ? { ...r, ...p } : r)), problems: b.problems.filter((x) => x.request !== request) } })
    },

    removeRow: (request) => {
      const b = get().bulk
      if (!b) return
      set({ bulk: { ...b, rows: b.rows.filter((r) => r.request !== request), problems: b.problems.filter((x) => x.request !== request) } })
    },

    setConverge: (on) => {
      const b = get().bulk
      if (b) set({ bulk: { ...b, converge: on } })
    },

    edit: () => {
      const b = get().bulk
      if (!b) return
      bulkGen++
      set({ bulk: { ...b, phase: 'editing', preview: null, refusal: null } })
    },

    check: (skip) => {
      const b = get().bulk
      if (!b || b.rows.length === 0) return
      const gen = ++bulkGen
      set({ bulk: { ...b, phase: 'checking', preview: null, refusal: null } })
      const rows = b.rows.map((r) => ({ request: r.request, inventory_name: r.inventoryName, profiles: r.profiles }))
      const cmd: Cmd = {
        type: 'PreviewJoinAcceptBatch',
        // Left out means yes, as for a single accept.
        data: b.converge ? { workspace: b.workspace, rows, skip_failing: skip } : { workspace: b.workspace, rows, skip_failing: skip, auto_converge: false },
      }
      const sent = sendBulk(cmd, (event) => {
        if (event.type === 'Preview') patch(gen, { phase: 'preview', preview: event.data, problems: skip ? get().bulk?.problems ?? [] : [] })
        else if (event.type === 'JoinBatchProblems') patch(gen, { phase: 'problems', problems: event.data.rows })
        else patch(gen, { phase: 'refused', refusal: refusalOf(event) })
      })
      if (!sent) patch(gen, { phase: 'refused', refusal: OFFLINE })
    },

    confirm: async () => {
      const gen = bulkGen
      const b = get().bulk
      if (!b?.preview || b.phase !== 'preview') return
      const { preview } = b
      const me = useSession.getState().me
      let stepUp: PasskeyAssertion | null | undefined
      if (preview.step_up && me?.verification.verified !== true && me?.verification.enrolled) {
        patch(gen, { phase: 'stepping' })
        stepUp = await usePasskeys.getState().requestStepUp(preview.summary)
        if (gen !== bulkGen) return
        if (!stepUp) {
          patch(gen, { phase: 'preview' })
          return
        }
      }
      patch(gen, { phase: 'confirming' })
      const cmd: Cmd = { type: 'Confirm', data: stepUp ? { preview_id: preview.preview_id, step_up: stepUp } : { preview_id: preview.preview_id } }
      const sent = sendBulk(cmd, (event) => {
        if (event.type === 'Confirmed') return
        if (event.type === 'JoinBatchAccepted') {
          const { accepted, skipped } = event.data
          const s = useJoinRequests.getState()
          let items = s.items
          for (const r of accepted) items = upsertRequest(items, r, s.state)
          useJoinRequests.setState({ items, selected: new Set(), capped: null })
          patch(gen, { phase: 'done', result: { accepted: accepted.length, skipped: skipped.length } })
        } else if (event.type === 'JoinBatchProblems') {
          // Something changed since the preview: the preview is spent, the operator decides again.
          patch(gen, { phase: 'problems', problems: event.data.rows, preview: null })
        } else {
          const refusal = refusalOf(event)
          if (refusal) patch(gen, { phase: 'refused', refusal, preview: null })
        }
      })
      if (!sent) patch(gen, { phase: 'refused', refusal: OFFLINE })
    },

    close: () => {
      bulkGen++
      bulkReplies.clear()
      set({ bulk: null })
    },
  }
})

// --- Pre-approved tokens (spec 070 US2, US3) ----------------------------------------------------

export interface PreapprovedState {
  workspace: string | null
  tokens: PreapprovedTokenInfo[]
  loaded: boolean
  failed: Refusal | null
  includeRetired: boolean
  /** The token a fallback badge pointed at, to scroll to and outline. */
  focus: string | null
  /** A new token's secret, shown once. */
  secret: { info: PreapprovedTokenInfo; token: string } | null
  /** The repository's suggested profiles per name (`SuggestJoinProfiles`). */
  suggestions: Record<string, string[]>
  load: (workspace: string) => void
  setIncludeRetired: (on: boolean) => void
  setFocus: (jti: string | null) => void
  suggest: (names: readonly string[]) => void
  keepSecret: (secret: { info: PreapprovedTokenInfo; token: string }) => void
  dropSecret: () => void
}

function upsertToken(tokens: readonly PreapprovedTokenInfo[], token: PreapprovedTokenInfo, includeRetired: boolean): PreapprovedTokenInfo[] {
  const rest = tokens.filter((t) => t.jti !== token.jti)
  if (token.state === 'retired' && !includeRetired) return rest
  const at = tokens.findIndex((t) => t.jti === token.jti)
  if (at < 0) return [...rest, token]
  return tokens.map((t) => (t.jti === token.jti ? token : t))
}

export const usePreapproved = create<PreapprovedState>()((set, get) => ({
  workspace: null,
  tokens: [],
  loaded: false,
  failed: null,
  includeRetired: false,
  focus: null,
  secret: null,
  suggestions: {},

  load: (workspace) => {
    if (get().workspace !== workspace) set({ workspace, tokens: [], loaded: false, suggestions: {} })
    set({ failed: null })
    const includeRetired = get().includeRetired
    loadList(
      { type: 'ListPreapprovedTokens', data: includeRetired ? { workspace, include_retired: true } : { workspace } },
      (event) => (event.type === 'PreapprovedTokens' ? event.data.tokens : undefined),
      {
        loaded: (tokens) => {
          const s = get()
          if (s.workspace === workspace && s.includeRetired === includeRetired) set({ tokens, loaded: true, failed: null })
        },
        failed: (failed) => {
          if (get().workspace === workspace) set({ failed, loaded: true })
        },
      },
    )
  },
  setIncludeRetired: (on) => {
    set({ includeRetired: on })
    const workspace = get().workspace
    if (workspace) get().load(workspace)
  },
  setFocus: (jti) => {
    set({ focus: jti })
  },
  suggest: (names) => {
    const workspace = get().workspace
    const known = get().suggestions
    const missing = names.filter((n) => known[n] === undefined)
    if (!workspace || missing.length === 0) return
    loadList(
      { type: 'SuggestJoinProfiles', data: { workspace, names: missing.slice(0, MAX_BATCH) } },
      (event) => (event.type === 'JoinProfileSuggestions' ? event.data.suggestions : undefined),
      {
        loaded: (suggestions) => {
          // A name with no suggestion is remembered as none, so it is not asked for again.
          const next = { ...get().suggestions }
          for (const n of missing) next[n] ??= []
          for (const s of suggestions) next[s.name] = s.profiles
          set({ suggestions: next })
        },
        failed: () => undefined,
      },
    )
  },
  keepSecret: (secret) => {
    set({ secret, tokens: upsertToken(get().tokens, secret.info, get().includeRetired) })
  },
  dropSecret: () => {
    set({ secret: null })
  },
}))

onServerEvent(({ reply_to, event }) => {
  if (reply_to !== undefined) {
    const handle = bulkReplies.get(reply_to)
    if (handle) {
      // A Confirm answers with several events; keep listening until the result.
      if (event.type !== 'Confirmed') bulkReplies.delete(reply_to)
      handle(event)
    }
  }
  if (event.type === 'PreapprovedTokenChanged') {
    const s = usePreapproved.getState()
    if (event.data.token.workspace !== s.workspace) return
    usePreapproved.setState({ tokens: upsertToken(s.tokens, event.data.token, s.includeRetired) })
  }
})
