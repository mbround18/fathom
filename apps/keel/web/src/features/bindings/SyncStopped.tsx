/**
 * A binding whose last sync failed, said where it can't be missed: what is wrong in words, how old
 * the commit Keel still runs is, and (as `children`) the way to fix it. `SyncFault` is the one-line
 * form for lists.
 */
import { WarningOctagonIcon } from '@phosphor-icons/react'
import { Time } from '@companion/ui/kit'
import type { ReactNode } from 'react'

import { syncFault } from '@/features/repository/sync'
import type { BindingInfo } from '@/protocol/wire'

import { short } from './store'

export function SyncStopped({ binding, children }: { binding: BindingInfo; children?: ReactNode }) {
  const fault = syncFault(binding)
  if (fault === null) return null
  return (
    <div
      role="status"
      data-sync-error={binding.last_sync_error}
      className="flex min-w-0 items-start gap-2 border border-status-err/40 bg-status-err/5 px-3 py-2 text-xs"
    >
      <WarningOctagonIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-status-err" />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <p className="font-medium text-status-err">{fault.title}</p>
        <p className="break-words">{fault.text}</p>
        {fault.stopped && (
          <p data-last-good-sync className="text-muted-foreground">
            {binding.last_commit === null ? (
              'It has never synced.'
            ) : (
              <>
                {fault.dated && binding.last_synced_at !== null && (
                  <>
                    Last good sync <Time at={binding.last_synced_at} relative />.{' '}
                  </>
                )}
                Keel still runs{' '}
                <code className="font-mono">{short(binding.last_commit)}</code>, and later pushes are not picked up.
              </>
            )}
          </p>
        )}
        {children && <div className="flex min-w-0 flex-wrap gap-2">{children}</div>}
      </div>
    </div>
  )
}

/** The same fault in a list row: its title, with the reason and the age of the last good sync. */
export function SyncFault({ binding }: { binding: BindingInfo }) {
  const fault = syncFault(binding)
  if (fault === null) return null
  return (
    <span data-sync-fault={binding.last_sync_error} className="min-w-0 text-xs break-words text-status-err">
      {fault.title}: {fault.short}
      {fault.dated && binding.last_synced_at !== null && (
        <>
          , last synced <Time at={binding.last_synced_at} relative />
        </>
      )}
    </span>
  )
}
