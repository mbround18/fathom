/**
 * Merge users (spec 069 US2): an owner picks the account to keep for a duplicate person. The
 * dialog only chooses; "Preview" closes it and hands the merge to the shared preview → confirm
 * dialog, which shows what moves and asks for the passkey.
 */
import { Button, Input } from '@companion/ui'
import { Dialog } from '@companion/ui/kit'
import { useId, useState } from 'react'

import { useChange } from '@/app/change/store'
import { ProviderChips } from '@/features/account/ProviderChips'
import { refusalHint } from '@/features/account/identities'
import { INSTANCE_ROLE_LABEL } from '@/features/teams/labels'
import { useGovernance } from '@/features/teams/store'
import type { UserInfo } from '@/protocol/wire'

/** People `merge` can be merged into: active, not merged, not `merge` itself. */
function mergeTargets(users: readonly UserInfo[], merge: UserInfo): UserInfo[] {
  return users.filter((u) => u.id !== merge.id && !u.disabled && u.merged_into === null)
}

function matches(u: UserInfo, q: string): boolean {
  const needle = q.trim().toLowerCase()
  if (needle === '') return true
  return u.display_name.toLowerCase().includes(needle) || (u.email ?? '').toLowerCase().includes(needle)
}

export function MergeDialog({ merge, onClose }: { merge: UserInfo; onClose: () => void }) {
  const users = useGovernance((s) => s.users) ?? []
  const propose = useChange((s) => s.propose)
  const [query, setQuery] = useState('')
  const [keep, setKeep] = useState<string | null>(null)
  const searchId = useId()
  const targets = mergeTargets(users, merge)
  const shown = targets.filter((u) => matches(u, query))
  const chosen = targets.find((u) => u.id === keep) ?? null

  const preview = () => {
    if (!chosen) return
    onClose()
    propose('Merge users', { type: 'PreviewUserMerge', data: { keep: chosen.id, merge: merge.id } }, undefined, { explain: refusalHint })
  }

  return (
    <Dialog
      open
      onClose={onClose}
      data-merge-dialog
      title={`Merge ${merge.display_name}`}
      description={`Pick the account to keep. ${merge.display_name}'s sign-in methods, teams and history move to it, and ${merge.display_name} can no longer sign in on their own.`}
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={!chosen} onClick={preview}>
            {chosen ? `Preview merge into ${chosen.display_name}` : 'Preview'}
          </Button>
        </>
      }
    >
      <label htmlFor={searchId} className="text-xs font-medium text-muted-foreground">
        Find a person
      </label>
      <Input
        id={searchId}
        type="search"
        value={query}
        autoComplete="off"
        placeholder="Name or email"
        className="text-sm"
        onChange={(e) => setQuery(e.target.value)}
      />
      {shown.length === 0 ? (
        <p data-no-match className="text-sm text-muted-foreground">
          {targets.length === 0 ? 'There is no one else to merge into.' : 'No one matches.'}
        </p>
      ) : (
        <fieldset className="min-w-0">
          <legend className="sr-only">Keep</legend>
          <ul className="flex min-w-0 flex-col border border-border">
            {shown.map((u) => (
              <li key={u.id} className="border-t border-border first:border-t-0">
                <label
                  data-merge-target={u.display_name}
                  className="flex min-w-0 cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-sm has-[:checked]:bg-accent has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ring"
                >
                  <input
                    type="radio"
                    name="merge-keep"
                    value={u.id}
                    checked={keep === u.id}
                    onChange={() => setKeep(u.id)}
                    className="accent-primary"
                  />
                  <span className="font-medium">{u.display_name}</span>
                  {u.email && <span className="min-w-0 break-all text-xs text-muted-foreground">{u.email}</span>}
                  <span className="text-xs text-muted-foreground">{INSTANCE_ROLE_LABEL[u.instance_role]}</span>
                  <ProviderChips providers={u.sign_in} />
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
      )}
    </Dialog>
  )
}
