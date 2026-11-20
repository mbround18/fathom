/**
 * What a workspace-scoped page draws in its header (spec 060 T053, spec 066 T032). The choice of
 * workspace is the shell's switcher; a page loads its lists for the current workspace and names
 * it in the header (`WorkspaceMark`), first under the description, so the page that shows a
 * workspace's lists always says whose they are. Instance-wide pages draw no mark.
 * A person with no workspace sees why the page is empty and who can fix it: an owner or admin is
 * sent to create one, anyone else is told who grants them (spec 063 FR-013).
 */
import { StackIcon } from '@phosphor-icons/react'
import { Button } from '@companion/ui'
import { EmptyState, Link } from '@companion/ui/kit'
import { useEffect } from 'react'

import type { WorkspaceInfo } from '@/protocol/wire'

import { canSeeSettings } from '@/features/settings/tabs'
import { useGovernance } from '@/features/teams/store'

import { useSession } from './session-store'
import { useCurrentWorkspace } from './workspace-store'

/** No workspace yet: the guided first step for an owner or admin, who grants them for anyone else. */
export function NoWorkspace() {
  const role = useSession((s) => s.me?.instance_role)
  const owner = canSeeSettings(role)
  return (
    <div className="basis-full">
      <EmptyState
        page="workspace-picker"
        title={owner ? 'Create a workspace' : 'No workspace yet'}
        reason="Hosts, bindings and runs all live in a workspace."
        steps={owner ? ['Create a workspace.', 'Grant a team access to it.', 'Enroll a host into it.'] : undefined}
        action={
          owner ? (
            <Button asChild size="sm">
              <Link to="/teams">Create a workspace</Link>
            </Button>
          ) : undefined
        }
        whoCan="An owner or admin"
        verb="grant you a workspace from Teams"
        guide={{ guide: 'getting-started', anchor: 'create-a-workspace' }}
      />
    </div>
  )
}

/**
 * The workspace a page acts on, in its header: its name (the slug is the title, and the
 * switcher's), marked "(System)" for the System workspace. `workspace` defaults to the current
 * one; a run names its own.
 */
export function WorkspaceMark({ workspace }: { workspace?: WorkspaceInfo | null }) {
  const current = useCurrentWorkspace()
  const shown = workspace === undefined ? current : workspace
  if (!shown) return null
  return (
    <span
      data-workspace-mark={shown.slug}
      title={`Workspace ${shown.name} (${shown.slug})`}
      className="inline-flex max-w-full min-w-0 items-center gap-1 text-xs text-muted-foreground"
    >
      <StackIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="sr-only">Workspace </span>
      <span className="min-w-0 truncate font-medium text-foreground">{shown.name}</span>
      {shown.system && <span className="shrink-0">(System)</span>}
    </span>
  )
}

/**
 * Loads the page's lists for the current workspace through `load`, again whenever it changes.
 * Draws the workspace's mark, or the guided empty state once the list says there is no workspace.
 */
export function CurrentWorkspace({ load }: { load: (workspace: string) => void }) {
  const current = useCurrentWorkspace()
  const listed = useGovernance((s) => s.workspaces !== null)
  const id = current?.id ?? null

  useEffect(() => {
    if (id) load(id)
  }, [id, load])

  if (listed && id === null) return <NoWorkspace />
  return <WorkspaceMark workspace={current} />
}
