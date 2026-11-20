/**
 * The audit log (spec 055 T116): `ListAudit`, newest first, a page at a time.
 *
 * `load(scope, kind)` lists the first page for a workspace (or, `null`, every workspace, for
 * owners and admins) and one kind or all; `more()` appends the next page, from the `next` the
 * last one answered. A reply for a scope or kind no longer shown is dropped, so switching quickly
 * never mixes two lists. After any change (`onChange`) the first page is asked again and its new
 * entries go on top, so the log follows what happens without a reload or losing the pages read.
 */
import { create } from 'zustand'

import { onChange } from '@/app/live'
import { loadList, type Refusal } from '@/app/load'
import type { AuditEntryInfo, Event } from '@/protocol/wire'

/** Entries a page asks for. */
export const PAGE = 50

type Page = Extract<Event, { type: 'AuditEntries' }>['data']

export interface AuditState {
  /** The workspace listed, or `null` for every workspace; `undefined` before the first load. */
  scope: string | null | undefined
  kind: string | null
  items: AuditEntryInfo[]
  /** The `before` for the next page, or `null` at the end. */
  next: number | null
  loaded: boolean
  /** Whether a further page is on its way. */
  loadingMore: boolean
  failed: Refusal | null
  load: (scope: string | null, kind: string | null) => void
  more: () => void
  /** Asks for the first page again and puts entries not yet shown on top. */
  refresh: () => void
}

const pick = (e: Event): Page | undefined => (e.type === 'AuditEntries' ? e.data : undefined)

let generation = 0

function list(scope: string | null, kind: string | null, before: number | null, done: (page: Page) => void, failed: (r: Refusal) => void) {
  loadList(
    {
      type: 'ListAudit',
      data: { workspace: scope, actions: kind === null ? [] : [kind], before, limit: PAGE },
    },
    pick,
    { loaded: done, failed },
  )
}

export const useAudit = create<AuditState>()((set, get) => ({
  scope: undefined,
  kind: null,
  items: [],
  next: null,
  loaded: false,
  loadingMore: false,
  failed: null,

  load: (scope, kind) => {
    const mine = ++generation
    set({ scope, kind, items: [], next: null, loaded: false, loadingMore: false, failed: null })
    list(
      scope,
      kind,
      null,
      (page) => {
        if (mine === generation) set({ items: page.items, next: page.next, loaded: true })
      },
      (failed) => {
        if (mine === generation) set({ failed, loaded: true })
      },
    )
  },

  more: () => {
    const { scope, kind, next, loadingMore } = get()
    if (scope === undefined || next === null || loadingMore) return
    const mine = generation
    set({ loadingMore: true })
    list(
      scope,
      kind,
      next,
      (page) => {
        if (mine !== generation) return
        // A page never repeats an entry, but a reconnect may answer twice: keep each seq once.
        const seen = new Set(get().items.map((e) => e.seq))
        set((s) => ({
          items: [...s.items, ...page.items.filter((e) => !seen.has(e.seq))],
          next: page.next,
          loadingMore: false,
        }))
      },
      (failed) => {
        if (mine === generation) set({ failed, loadingMore: false })
      },
    )
  },

  refresh: () => {
    const { scope, kind, loaded, failed } = get()
    if (scope === undefined || !loaded || failed) return
    const mine = generation
    list(
      scope,
      kind,
      null,
      (page) => {
        if (mine !== generation) return
        const seen = new Set(get().items.map((e) => e.seq))
        const fresh = page.items.filter((e) => !seen.has(e.seq))
        if (fresh.length > 0) set((s) => ({ items: [...fresh, ...s.items] }))
      },
      // The list shown stays; the next change asks again.
      () => undefined,
    )
  },
}))

onChange(() => {
  useAudit.getState().refresh()
})
