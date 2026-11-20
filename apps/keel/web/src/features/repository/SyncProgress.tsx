/**
 * The Repository page before its first catalog: the first sync as it happens (fetch, build the
 * catalog, ready), or why it stopped and the one thing that moves it on. The stages come from
 * ./sync.ts, which only claims what the server reports. When the catalog arrives the page swaps
 * this for the tabs, which is the Ready stage.
 */
import { ArrowsClockwiseIcon } from '@phosphor-icons/react'
import { Button } from '@companion/ui'
import { GuideLink, Link, StageList, Time } from '@companion/ui/kit'

import { repositoryHref } from './address'
import { useCatalog } from './store'
import { syncProgress, type SyncProgress as Progress } from './sync'

const HEADING: Record<Progress['phase'], string> = {
  loading: 'Not synced yet',
  waiting: 'Not synced yet',
  fetching: 'Syncing',
  building: 'Fetched, catalog not built yet',
  failed: 'The first sync stopped',
}

export function SyncProgress({ admin, operator }: { admin: boolean; operator: boolean }) {
  const repo = useCatalog((s) => s.repo)
  const syncing = useCatalog((s) => s.syncing)
  const refusal = useCatalog((s) => s.syncFailed)
  const synced = useCatalog((s) => s.synced)
  const sync = useCatalog((s) => s.sync)
  const progress = syncProgress({ repo, syncing, refusal, retried: synced })
  const { phase, fix } = progress

  const syncButton = (filled: boolean) => (
    <Button
      size="sm"
      variant={filled ? 'default' : 'outline'}
      data-sync-now
      onClick={() => {
        sync()
      }}
    >
      <ArrowsClockwiseIcon aria-hidden />
      {phase === 'failed' ? 'Try again' : 'Sync now'}
    </Button>
  )
  // One filled action: the fix the stuck stage needs, for whoever can take it.
  const source = fix === 'source' && admin
  const actions = (
    <>
      {source && (
        <Button asChild size="sm">
          <Link to={repositoryHref({ tab: 'source', item: null })}>Check the source</Link>
        </Button>
      )}
      {fix !== null && operator && syncButton(!source)}
    </>
  )
  const who =
    fix === 'source' && !admin ? 'A workspace admin can fix the repository.' : fix === 'sync' && !operator ? 'An operator or workspace admin can sync it.' : null

  return (
    <section
      data-empty-page="repository-not-synced"
      data-sync-phase={phase}
      aria-labelledby="sync-progress-title"
      className="flex min-w-0 flex-col gap-3 border border-dashed border-border px-4 py-5"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h2 id="sync-progress-title" className="font-display text-base font-semibold">
          {HEADING[phase]}
        </h2>
        <p className="max-w-prose text-sm text-muted-foreground">
          Keel fetches the primary repository and builds a catalog of its playbooks, roles, inventory and jobs. This page updates as it goes.
        </p>
      </div>
      <div role="status" aria-live="polite" className="min-w-0 max-w-prose">
        <StageList
          label="First sync"
          stages={progress.stages.map((s) => ({
            key: s.key,
            title: s.title,
            state: s.state,
            status:
              s.at !== undefined ? (
                <>
                  {s.status} <Time at={s.at} relative />
                </>
              ) : (
                s.status
              ),
            note: s.note,
          }))}
        />
      </div>
      {(source || (fix !== null && operator)) && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      {who !== null && (
        <p data-who-can className="text-sm text-muted-foreground">
          {who}
        </p>
      )}
      <GuideLink to={{ guide: 'workspaces', anchor: 'set-the-primary-repository' }} />
    </section>
  )
}
