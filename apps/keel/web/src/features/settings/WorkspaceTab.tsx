/**
 * Settings → Workspace (spec 066 R10): what is left of the current workspace's settings once its
 * repository and forge moved to Repository → Source: a pointer there, and the danger zone. A
 * workspace admin sees this tab alone.
 */
import { Button } from '@companion/ui'
import { H2, Link, LINK } from '@companion/ui/kit'
import { useCallback } from 'react'

import { CurrentWorkspace } from '@/app/WorkspacePicker'
import { useCurrentWorkspace, withWorkspace } from '@/app/workspace-store'
import { useGovernance } from '@/features/teams/store'
import type { WorkspaceInfo } from '@/protocol/wire'

function DangerZone({ workspace }: { workspace: WorkspaceInfo }) {
  const propose = useGovernance((s) => s.propose)
  if (workspace.system) return <p className="text-xs text-muted-foreground">The System workspace cannot be archived.</p>
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <p className="min-w-0 flex-1 text-xs text-muted-foreground">
        Archiving hides the workspace from the switcher. Its hosts, bindings and runs are kept.
      </p>
      <Button
        variant="destructive"
        size="sm"
        onClick={() => propose('Archive workspace', { type: 'PreviewWorkspaceArchive', data: { workspace: workspace.id } })}
      >
        Archive workspace
      </Button>
    </div>
  )
}

export function WorkspaceTab() {
  const current = useCurrentWorkspace()
  const load = useCallback(() => undefined, [])

  return (
    <div className="flex min-w-0 flex-col gap-4" data-workspace-settings={current?.slug ?? ''}>
      <CurrentWorkspace load={load} />
      {current && (
        <>
          <p data-moved="repository" className="text-xs text-muted-foreground">
            {current.name}&apos;s primary repository and forge connection are under{' '}
            <Link className={LINK} to={withWorkspace('/repository?tab=source', current.slug)}>
              Repository → Source
            </Link>
            . Its join token, enrolment and relays are on Hosts.
          </p>
          <section aria-labelledby="workspace-danger" data-section="workspace-danger" className="flex min-w-0 flex-col gap-3 border border-border p-3">
            <h2 id="workspace-danger" className={H2}>
              {`${current.name}: Danger zone`}
            </h2>
            <DangerZone workspace={current} />
          </section>
        </>
      )}
    </div>
  )
}
