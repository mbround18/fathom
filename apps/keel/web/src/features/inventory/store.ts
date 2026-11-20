/**
 * Inventories and their revisions (spec 055 US4, T059).
 *
 * The list follows `Inventories`; the open inventory follows `InventoryRevision` (the revision
 * shown and the history). Edits are checked as they are typed: `validate` sends
 * `ValidateInventory` after a short pause, and only the answer to the newest check counts, so a
 * slow reply never shows problems for text that has since changed. Saving, restoring and
 * deprecating go through the shared change dialog (`@/app/change/store`), as everywhere else; the
 * revision a confirm answers opens, and the list loads again. Inventory changes never ask for step-up.
 *
 * The var schema is edited the same way: `validateSchema` checks the newest revision against the
 * draft schema (its own problems come back under `schema`), and `PreviewInventorySchema` saves it.
 */
import { create } from 'zustand'

import { useChange } from '@/app/change/store'
import { onReconnected, onServerEvent, sendCmd } from '@/app/connection'
import { onChange } from '@/app/live'
import { loadList, type Refusal } from '@/app/load'
import type {
  Cmd,
  InventoryChange,
  InventoryHostInfo,
  InventoryInfo,
  InventoryProblem,
  InventoryRevisionInfo,
  InventoryRevisionSummary,
  RequestId,
} from '@/protocol/wire'

const OFFLINE = 'Keel is not connected. Wait for it to reconnect, then try again.'
/** How long typing pauses before the text is checked. */
const VALIDATE_AFTER_MS = 300

export interface Opened {
  inventory: InventoryInfo
  revision: InventoryRevisionInfo
  history: InventoryRevisionSummary[]
  /** The inventory's var schema as pretty JSON, when it has one. */
  var_schema: string | null
}

/** The newest check's answer, for the text it checked. */
export interface Validation {
  text: string
  hosts: InventoryHostInfo[]
  errors: InventoryProblem[]
  warnings: InventoryProblem[]
}

/** The newest schema check's answer, for the draft schema it checked. */
export interface SchemaValidation {
  schema: string
  errors: InventoryProblem[]
  warnings: InventoryProblem[]
}

export interface Diff {
  inventory: string
  from: number
  to: number
  changes: InventoryChange[]
}

export interface InventoryState {
  workspace: string | null
  items: InventoryInfo[]
  /** Whether `items` has answered for this workspace, so an empty list means none. */
  loaded: boolean
  /** Why the list failed to load, until it loads. */
  failed: Refusal | null
  opened: Opened | null
  /** The text waiting for, or holding, the newest check. */
  checking: string | null
  validation: Validation | null
  /** The draft schema waiting for, or holding, the newest schema check. */
  checkingSchema: string | null
  schemaValidation: SchemaValidation | null
  diff: Diff | null
  error: string | null
  load: (workspace: string) => void
  /** Opens an inventory at `seq`, or its newest revision. `null` closes it. */
  open: (inventory: string | null, seq?: number | null) => void
  validate: (text: string) => void
  /** Checks the open inventory's newest revision against a draft var schema. */
  validateSchema: (schema: string) => void
  compare: (from: number, to: number) => void
  /** Opens the shared change dialog for a `Preview*` command titled `title`. */
  propose: (title: string, cmd: Cmd) => void
  clearError: () => void
}

const mine = new Set<RequestId>()
let latestCheck: { id: RequestId; text: string } | null = null
let timer: ReturnType<typeof setTimeout> | null = null
let latestSchemaCheck: { id: RequestId; schema: string } | null = null
let schemaTimer: ReturnType<typeof setTimeout> | null = null

function send(cmd: Cmd): RequestId | null {
  const id = sendCmd(cmd)
  if (id === null) {
    useInventory.setState({ error: OFFLINE })
    return null
  }
  mine.add(id)
  return id
}

export const useInventory = create<InventoryState>()((set, get) => ({
  workspace: null,
  items: [],
  loaded: false,
  failed: null,
  opened: null,
  checking: null,
  validation: null,
  checkingSchema: null,
  schemaValidation: null,
  diff: null,
  error: null,

  load: (workspace) => {
    if (get().workspace !== workspace) {
      set({ workspace, items: [], loaded: false, opened: null, diff: null, validation: null, checking: null, schemaValidation: null, checkingSchema: null })
    }
    set({ failed: null })
    loadList(
      { type: 'ListInventories', data: { workspace } },
      // The list itself lands in `onServerEvent`, which also takes pushed `Inventories`.
      (event) => (event.type === 'Inventories' ? true : undefined),
      {
        loaded: () => {
          if (get().workspace === workspace) set({ failed: null })
        },
        failed: (failed) => {
          if (get().workspace === workspace) set({ failed })
        },
      },
    )
  },
  open: (inventory, seq = null) => {
    if (inventory === null) {
      set({ opened: null, diff: null, validation: null, checking: null, schemaValidation: null, checkingSchema: null })
      return
    }
    if (get().opened?.inventory.id !== inventory) set({ diff: null, validation: null, checking: null, schemaValidation: null, checkingSchema: null })
    send({ type: 'GetInventoryRevision', data: { inventory, seq } })
  },
  validate: (text) => {
    const { workspace, opened } = get()
    if (timer !== null) clearTimeout(timer)
    set({ checking: text })
    if (!workspace) return
    timer = setTimeout(() => {
      timer = null
      const id = send({
        type: 'ValidateInventory',
        data: { workspace, content: text, inventory: opened?.inventory.id ?? null },
      })
      if (id !== null) latestCheck = { id, text }
    }, VALIDATE_AFTER_MS)
  },
  validateSchema: (schema) => {
    const { workspace, opened } = get()
    if (schemaTimer !== null) clearTimeout(schemaTimer)
    set({ checkingSchema: schema })
    if (!workspace || !opened) return
    const content = opened.revision.source ?? ''
    schemaTimer = setTimeout(() => {
      schemaTimer = null
      const id = send({
        type: 'ValidateInventory',
        data: { workspace, content, inventory: opened.inventory.id, var_schema: schema },
      })
      if (id !== null) latestSchemaCheck = { id, schema }
    }, VALIDATE_AFTER_MS)
  },
  compare: (from, to) => {
    const inventory = get().opened?.inventory.id
    if (!inventory) return
    set({ error: null })
    send({ type: 'DiffInventory', data: { inventory, from, to } })
  },
  propose: (title, cmd) => {
    set({ error: null })
    // The revision a confirm answers is the one to show: a new inventory opens at once.
    useChange.getState().propose(title, cmd, (event) => {
      if (event.type === 'InventoryRevision') set({ opened: event.data })
    })
  },
  clearError: () => {
    set({ error: null })
  },
}))

function upsert(items: InventoryInfo[], item: InventoryInfo): InventoryInfo[] {
  return items.some((x) => x.id === item.id) ? items.map((x) => (x.id === item.id ? item : x)) : [...items, item]
}

onServerEvent(({ reply_to, event }) => {
  const s = useInventory.getState()
  const ours = reply_to !== undefined && mine.has(reply_to)
  switch (event.type) {
    case 'Inventories': {
      const items = event.data.items.filter((i) => s.workspace === null || i.workspace === s.workspace)
      const open = s.opened && items.find((i) => i.id === s.opened?.inventory.id)
      useInventory.setState({ items, loaded: true, ...(s.opened && open ? { opened: { ...s.opened, inventory: open } } : {}) })
      break
    }
    case 'InventoryRevision': {
      const { inventory } = event.data
      if (s.workspace !== null && inventory.workspace !== s.workspace) break
      const showing = ours || s.opened?.inventory.id === inventory.id
      useInventory.setState({
        items: upsert(s.items, inventory),
        ...(showing ? { opened: event.data } : {}),
      })
      break
    }
    case 'InventoryDiff':
      if (ours) useInventory.setState({ diff: event.data })
      break
    case 'InventoryValidation':
      if (latestCheck !== null && reply_to === latestCheck.id) {
        useInventory.setState({ validation: { text: latestCheck.text, ...event.data } })
      } else if (latestSchemaCheck !== null && reply_to === latestSchemaCheck.id) {
        const { errors, warnings } = event.data
        useInventory.setState({ schemaValidation: { schema: latestSchemaCheck.schema, errors, warnings } })
      }
      break
    case 'OpError':
      if (ours) useInventory.setState({ error: event.data.message })
      break
    case 'Denied':
      if (ours) useInventory.setState({ error: `Not allowed: ${event.data.reason}` })
      break
    default:
      break
  }
})

onReconnected(() => {
  const { workspace, opened } = useInventory.getState()
  if (workspace) useInventory.getState().load(workspace)
  if (opened) useInventory.getState().open(opened.inventory.id, opened.revision.summary.seq)
})

onChange(() => {
  const { workspace, load } = useInventory.getState()
  if (workspace) load(workspace)
})
