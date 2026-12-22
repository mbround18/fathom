/**
 * When the primary repository was last synced, at which commit, and Sync now (spec 072 US3), where
 * runs are started: a run uses the last synced commit, not the last pushed one.
 */
import { ArrowsClockwiseIcon } from '@phosphor-icons/react'
import { Button } from '@companion/ui'
import { RefusalText, Time } from '@companion/ui/kit'

import { useSession } from '@/app/session-store'
import { SyncFault } from '@/features/bindings/SyncStopped'
import { canOperate } from '@/features/hosts/workspaces'

import { useCatalog } from './store'

export function SyncLine({ workspace }: { workspace: string }) {
  const me = useSession((s) => s.me)
  const repo = useCatalog((s) => (s.workspace === workspace ? s.repo : null))
  const syncing = useCatalog((s) => s.syncing)
  const refusal = useCatalog((s) => s.syncFailed)
  const sync = useCatalog((s) => s.sync)
  if (repo === null) return null
  return (
    <div data-sync-line className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
      <p role="status" className="min-w-0 text-muted-foreground">
        {syncing ? (
          'Syncing the repository…'
        ) : repo.last_sync_error !== null ? (
          <SyncFault binding={repo} />
        ) : repo.last_synced_at === null ? (
          'The repository has not synced yet.'
        ) : (
          <>
            Repository synced <Time at={repo.last_synced_at} relative />
          </>
        )}
        {!syncing && repo.last_commit !== null && (
          <>
            {repo.last_sync_error === null && repo.last_synced_at !== null ? ' at ' : ' Runs use '}
            <code className="font-mono text-foreground">{repo.last_commit.slice(0, 7)}</code>
          </>
        )}
      </p>
      {canOperate(me, workspace) && (
        <Button size="xs" variant="outline" data-sync-now disabled={syncing} onClick={sync}>
          <ArrowsClockwiseIcon aria-hidden className={syncing ? 'motion-safe:animate-spin' : undefined} />
          Sync now
        </Button>
      )}
      {/* The binding says why a sync failed; a refusal it doesn't record is said here. */}
      {refusal && repo.last_sync_error === null && <RefusalText refusal={refusal} />}
    </div>
  )
}
