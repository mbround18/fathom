/**
 * The current workspace's catalog and declared jobs (spec 066 T051). `GetCatalog` answers
 * `Catalog`, or refuses `no_primary_repository` / `no_catalog`, which the page shows as its empty
 * states; `ListJobs` on the primary binding answers `Jobs`. Both load again when the primary
 * binding syncs or after any change (`onChange`), so a push or an edit shows up without a reload. Hosts and Add host read the same catalog.
 * `GetBinding` on the primary gives the page header its URL and branch.
 *
 * `sync()` is the page's Sync now before the first catalog: `SyncBinding` on the primary, which
 * the server answers once the fetch and catalog build are over. `syncing` is true until then,
 * `syncFailed` keeps its refusal, and `synced` records that it came back without one, so a page
 * still without a catalog can say the build, not the fetch, is what failed.
 */
import { create } from 'zustand'

import { onServerEvent } from '@/app/connection'
import { onChange } from '@/app/live'
import { loadList, type Refusal } from '@/app/load'
import type { BindingInfo, CatalogView, JobInfo, WorkspaceInfo } from '@/protocol/wire'

export interface CatalogState {
  workspace: string | null
  binding: string | null
  /** `undefined` while loading. */
  catalog: CatalogView | undefined
  failed: Refusal | null
  /** `null` while loading, or with no primary binding. */
  jobs: JobInfo[] | null
  jobsFailed: Refusal | null
  /** The primary binding, for its URL and branch; `null` while loading, or with none. */
  repo: BindingInfo | null
  /** This page's Sync now is waiting for the server's answer. */
  syncing: boolean
  /** Why the last Sync now was refused. */
  syncFailed: Refusal | null
  /** The last Sync now came back synced. */
  synced: boolean
  load: (workspace: Pick<WorkspaceInfo, 'id' | 'primary_binding'>) => void
  sync: () => void
}

export const useCatalog = create<CatalogState>()((set, get) => ({
  workspace: null,
  binding: null,
  catalog: undefined,
  failed: null,
  jobs: null,
  jobsFailed: null,
  repo: null,
  syncing: false,
  syncFailed: null,
  synced: false,

  load: ({ id, primary_binding }) => {
    if (get().workspace !== id || get().binding !== primary_binding) {
      set({ workspace: id, binding: primary_binding, catalog: undefined, jobs: null, repo: null, syncing: false, syncFailed: null, synced: false })
    }
    set({ failed: null, jobsFailed: null })
    const current = () => get().workspace === id
    loadList({ type: 'GetCatalog', data: { workspace: id } }, (e) => (e.type === 'Catalog' ? e.data : undefined), {
      loaded: (catalog) => {
        if (current()) set({ catalog })
      },
      failed: (failed) => {
        if (current()) set({ failed, catalog: undefined })
      },
    })
    if (primary_binding === null) return
    loadList({ type: 'GetBinding', data: { binding: primary_binding } }, (e) => (e.type === 'Binding' ? e.data.binding : undefined), {
      loaded: (repo) => {
        if (current()) set({ repo })
      },
      // The header just goes without the URL; the catalog says what is wrong.
      failed: () => undefined,
    })
    loadList({ type: 'ListJobs', data: { binding: primary_binding } }, (e) => (e.type === 'Jobs' ? e.data.items : undefined), {
      loaded: (jobs) => {
        if (current()) set({ jobs })
      },
      failed: (jobsFailed) => {
        if (current()) set({ jobsFailed })
      },
    })
  },
  sync: () => {
    const { workspace, binding } = get()
    if (workspace === null || binding === null || get().syncing) return
    set({ syncing: true, syncFailed: null, synced: false })
    const current = () => get().workspace === workspace && get().binding === binding
    loadList({ type: 'SyncBinding', data: { binding } }, (e) => (e.type === 'BindingSynced' ? e.data : undefined), {
      // The BindingSynced listener below loads the catalog and the binding again.
      loaded: () => {
        if (current()) set({ syncing: false, synced: true })
      },
      // The binding records why; load it again so the page shows the same reason a poll would.
      failed: (syncFailed) => {
        if (!current()) return
        set({ syncing: false, syncFailed })
        get().load({ id: workspace, primary_binding: binding })
      },
    })
  },
}))

/** The refusal code a failed catalog load carries, if it was the server's. */
export function refusalCode(failed: Refusal | null): string | null {
  return failed?.kind === 'error' ? failed.code : null
}

onServerEvent(({ event }) => {
  if (event.type !== 'BindingSynced') return
  const s = useCatalog.getState()
  if (s.workspace !== null && s.binding === event.data.binding) s.load({ id: s.workspace, primary_binding: s.binding })
})

onChange(() => {
  const s = useCatalog.getState()
  if (s.workspace !== null) s.load({ id: s.workspace, primary_binding: s.binding })
})
