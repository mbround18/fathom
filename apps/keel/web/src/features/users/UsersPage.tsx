/**
 * Users (spec 055 US6 T038): everyone on the instance with their role and teams. The signed-in
 * person's own API tokens are under the account menu (`features/account/ApiTokensPage.tsx`).
 *
 * Changing someone's role or removing them goes through the preview dialog and needs a passkey;
 * the server refuses demoting or removing the last owner, and its refusal is shown as sent. A
 * person who may not list users sees that refusal in place of the list.
 */
import { ArrowsMergeIcon, CaretRightIcon, TrashIcon } from '@phosphor-icons/react'
import { Badge, Button } from '@companion/ui'
import { Page, PageHeader } from '@companion/ui/kit'
import { useEffect, useId, useState } from 'react'

import { useChange } from '@/app/change/store'
import { useSession } from '@/app/session-store'
import { ProviderChips } from '@/features/account/ProviderChips'
import { MergeDialog } from '@/features/users/MergeDialog'
import { useSettings } from '@/features/settings/store'
import { canSeeSettings } from '@/features/settings/tabs'
import { INSTANCE_ROLE_LABEL, INSTANCE_ROLES } from '@/features/teams/labels'
import { ListState, NativeSelect, Pane } from '@/features/teams/parts'
import { useGovernance } from '@/features/teams/store'
import type { InstanceRole, UserInfo } from '@/protocol/wire'

const ROW = 'flex min-h-9 min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-border px-3 py-1.5 text-xs first:border-t-0'


/**
 * Whether a role mapping is active (spec 060 US5). While it is, the server refuses role changes for
 * people whose role comes from the identity provider (`role_managed_by_idp`), so they get no role
 * control. When the settings can't be read, the control stays and a refusal is shown as sent:
 * after a mapping is removed, admins must be able to take those roles back.
 */
function useMappingActive(): boolean {
  return useSettings((s) => s.settings.value?.role_mapping != null)
}

/** Owners merge a duplicate person into another account (spec 069 US2). */
function MergeButton({ user, onMerge }: { user: UserInfo; onMerge: (u: UserInfo) => void }) {
  const owner = useSession((s) => s.me?.instance_role === 'owner')
  if (!owner || user.disabled || user.merged_into !== null) return null
  return (
    <Button variant="ghost" size="icon-xs" aria-label={`Merge ${user.display_name}`} title="Merge into another account" onClick={() => onMerge(user)}>
      <ArrowsMergeIcon />
    </Button>
  )
}

function UserRow({ user, onMerge }: { user: UserInfo; onMerge: (u: UserInfo) => void }) {
  const propose = useChange((s) => s.propose)
  const roleId = useId()
  const idp = user.role_source === 'idp'
  const mappingActive = useMappingActive()
  const managed = idp && mappingActive
  return (
    <li data-user={user.display_name} className={ROW}>
      <span className="font-medium">{user.display_name}</span>
      {user.email && <span className="min-w-0 break-all text-muted-foreground">{user.email}</span>}
      <ProviderChips providers={user.sign_in} />
      {user.disabled && <Badge variant="destructive">removed</Badge>}
      {idp && (
        <Badge variant="secondary" data-role-source="idp" title="This person's role comes from the identity provider.">
          Identity provider
        </Badge>
      )}
      {user.teams.length > 0 && (
        <span data-teams className="min-w-0 break-words text-muted-foreground">
          {user.teams.join(', ')}
        </span>
      )}
      <span className="flex-1" />
      <MergeButton user={user} onMerge={onMerge} />
      {user.disabled || managed ? (
        <>
          <Badge variant="outline" data-role={user.instance_role}>
            {INSTANCE_ROLE_LABEL[user.instance_role]}
          </Badge>
          {managed && !user.disabled && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`Remove ${user.display_name}`}
              onClick={() => propose('Remove user', { type: 'PreviewUserRemove', data: { user: user.id } })}
            >
              <TrashIcon />
            </Button>
          )}
        </>
      ) : (
        <>
          <label htmlFor={roleId} className="sr-only">
            Role for {user.display_name}
          </label>
          <NativeSelect
            id={roleId}
            value={user.instance_role}
            onChange={(e) =>
              propose('Change role', {
                type: 'PreviewUserRole',
                data: { user: user.id, role: e.target.value as InstanceRole },
              })
            }
          >
            {INSTANCE_ROLES.map((r) => (
              <option key={r} value={r}>
                {INSTANCE_ROLE_LABEL[r]}
              </option>
            ))}
          </NativeSelect>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={`Remove ${user.display_name}`}
            onClick={() => propose('Remove user', { type: 'PreviewUserRemove', data: { user: user.id } })}
          >
            <TrashIcon />
          </Button>
        </>
      )}
    </li>
  )
}

/** People merged into someone else, out of the way of the main list (spec 069 US2). */
function Merged({ users }: { users: readonly UserInfo[] }) {
  if (users.length === 0) return null
  return (
    <details data-merged className="group min-w-0 border-t border-border text-xs">
      <summary className="flex min-h-9 cursor-pointer list-none items-center gap-1.5 px-3 py-1.5 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <CaretRightIcon aria-hidden className="size-3 transition-transform group-open:rotate-90" />
        Merged ({users.length})
      </summary>
      <ul aria-label="Merged people" className="min-w-0">
        {users.map((u) => (
          <li key={u.id} data-merged-user={u.display_name} className={`${ROW} pl-7`}>
            <span className="font-medium">{u.display_name}</span>
            <span className="text-muted-foreground">merged into {u.merged_into?.display_name}</span>
          </li>
        ))}
      </ul>
    </details>
  )
}

function Users() {
  const all = useGovernance((s) => s.users)
  const refusal = useGovernance((s) => s.refused.users)
  const load = useGovernance((s) => s.load)
  const [merging, setMerging] = useState<UserInfo | null>(null)
  const users = all?.filter((u) => u.merged_into === null) ?? null
  const merged = all?.filter((u) => u.merged_into !== null) ?? []
  return (
    <Pane id="users-list" title="People" count={users?.length}>
      <ListState
        items={users}
        refusal={refusal}
        what="people"
        onRetry={() => {
          load('users')
        }}
        empty="No users yet."
      />
      {users && users.length > 0 && (
        <ul aria-label="People" className="min-w-0">
          {users.map((u) => (
            <UserRow key={u.id} user={u} onMerge={setMerging} />
          ))}
        </ul>
      )}
      <Merged users={merged} />
      {merging && <MergeDialog merge={merging} onClose={() => setMerging(null)} />}
    </Pane>
  )
}

export default function UsersPage() {
  const load = useGovernance((s) => s.load)
  const loadSettings = useSettings((s) => s.loadSettings)
  const admin = canSeeSettings(useSession((s) => s.me?.instance_role))
  useEffect(() => {
    load('users')
  }, [load])
  // Only owners and admins may read the settings, which say whether a role mapping is active.
  useEffect(() => {
    if (admin) loadSettings()
  }, [admin, loadSettings])
  return (
    <Page name="users" labelledBy="users-title">
      <PageHeader id="users-title" title="Users" description="Who can sign in, and their role." />
      <Users />
    </Page>
  )
}
