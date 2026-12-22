/**
 * The hosts a job covers, read for the start dialog (spec 072). It asks for them itself: the Hosts
 * page's own list may be filtered.
 */
import { useEffect, useState } from 'react'

import { loadList, type Refusal } from '@/app/load'
import type { HostInfo, JobInfo } from '@/protocol/wire'

import { covers } from './run-hosts'

/** The hosts `job` covers in `workspace`, by name; `null` while loading. */
export function useCoveredHosts(job: JobInfo, workspace: string): { hosts: HostInfo[] | null; failed: Refusal | null } {
  const [state, setState] = useState<{ hosts: HostInfo[] | null; failed: Refusal | null }>({ hosts: null, failed: null })
  useEffect(() => {
    let live = true
    loadList(
      { type: 'ListHosts', data: { workspace, profile: null, drift: null, changed_outside: null } },
      (e) => (e.type === 'Hosts' ? e.data.items : undefined),
      {
        loaded: (all) => {
          const hosts = all.filter((h) => covers(job, h)).sort((a, b) => a.inventory_name.localeCompare(b.inventory_name))
          if (live) setState({ hosts, failed: null })
        },
        failed: (failed) => {
          if (live) setState({ hosts: null, failed })
        },
      },
    )
    return () => {
      live = false
    }
  }, [job, workspace])
  return state
}
