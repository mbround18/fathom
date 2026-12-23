/**
 * The runtime feature flags that are on (spec 073): the server names them in `KeelBuild.flags`,
 * which anyone signed in may read. Read when the connection opens, so a restarted server's flags
 * are the ones shown. A flag nobody has reported yet is off.
 */
import { create } from 'zustand'

import { loadList } from './load'

export type Flag = 'automatic_runs'

export interface FlagsState {
  /** `null` until the server has answered once. */
  on: readonly string[] | null
  load: () => void
}

export const useFlags = create<FlagsState>()((set, get) => ({
  on: null,
  load: () => {
    loadList({ type: 'GetKeelBuild' }, (e) => (e.type === 'KeelBuild' ? (e.data.flags ?? []) : undefined), {
      loaded: (on) => {
        set({ on })
      },
      // Unread flags stay as they were; none known means off.
      failed: () => {
        set({ on: get().on ?? [] })
      },
    })
  },
}))

/** Whether `flag` is on; `null` while the server has not said. */
export function useFlag(flag: Flag): boolean | null {
  return useFlags((s) => (s.on === null ? null : s.on.includes(flag)))
}
