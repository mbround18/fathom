/**
 * "Upgrade…" on a host or a selection (spec 072 US2): the start dialog for the repository's
 * `upgrade` job with those hosts chosen. Nothing shows when there is no such job, it is blocked, or
 * it covers none of the hosts.
 */
import { ArrowFatLinesUpIcon } from '@phosphor-icons/react'
import { Button } from '@companion/ui'
import { useState } from 'react'

import { useSession } from '@/app/session-store'
import { canOperate } from '@/features/hosts/workspaces'
import { useCatalog } from '@/features/repository/store'
import type { HostInfo } from '@/protocol/wire'

import { covers, upgradeJob } from './run-hosts'
import { StartRunDialog, type HostChoice } from './StartRunDialog'

export function UpgradeHosts({ hosts, workspace, size = 'sm' }: { hosts: readonly HostInfo[]; workspace: string; size?: 'sm' | 'xs' }) {
  const me = useSession((s) => s.me)
  // The catalog store holds one workspace; another's `upgrade` is not this one's.
  const job = useCatalog((s) => (s.workspace === workspace ? upgradeJob(s.jobs) : null))
  const [choice, setChoice] = useState<HostChoice | null>(null)
  if (job === null || !canOperate(me, workspace)) return null
  const covered = hosts.filter((h) => covers(job, h))
  if (covered.length === 0 && choice === null) return null
  return (
    <>
      <Button
        size={size}
        variant="outline"
        data-upgrade-hosts
        onClick={() => {
          setChoice({
            chosen: covered.map((h) => h.inventory_name),
            leftOut: hosts.filter((h) => !covers(job, h)).map((h) => h.inventory_name),
          })
        }}
      >
        <ArrowFatLinesUpIcon aria-hidden />
        Upgrade…
      </Button>
      <StartRunDialog
        job={choice === null ? null : job}
        workspace={workspace}
        hosts={choice}
        onClose={() => {
          setChoice(null)
        }}
      />
    </>
  )
}
