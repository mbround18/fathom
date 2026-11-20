/**
 * Account → Passkeys (spec 055): the person's own passkeys, with add and remove. The state and
 * the protocol live in ./list-store.ts; adding reuses the enrol dialog (./PasskeyDialogs.tsx,
 * mounted by the shell), and removal goes through the shared change dialog with its step-up.
 */
import { FingerprintIcon, KeyIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react'
import { Button } from '@companion/ui'
import { EmptyState, LoadState, Page, PageHeader } from '@companion/ui/kit'
import { useEffect } from 'react'

import { useChange } from '@/app/change/store'
import type { PasskeyInfo } from '@/protocol/wire'

import { usePasskeyList } from './list-store'

const REMOVE_NOTE = 'You will no longer be able to use it with Keel. Your other sessions may be signed out.'

function remove(passkey: PasskeyInfo): void {
  useChange.getState().propose(
    'Remove passkey',
    { type: 'PreviewPasskeyRemove', data: { id: passkey.id } },
    undefined,
    { tone: 'destructive', note: REMOVE_NOTE },
  )
}

const DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function When({ iso }: { iso: string }) {
  const d = new Date(iso)
  return <time dateTime={iso}>{Number.isNaN(d.getTime()) ? iso : DATE.format(d)}</time>
}

function Row({ passkey }: { passkey: PasskeyInfo }) {
  return (
    <li
      data-passkey={passkey.id}
      className="flex min-w-0 items-center gap-2 border-t border-border px-2 py-2 first:border-t-0"
    >
      <KeyIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span data-field="name" className="truncate text-sm">
          {passkey.name}
        </span>
        <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
          <span data-field="created">
            Added <When iso={passkey.created} />
          </span>
          <span data-field="last-used">
            {passkey.last_used === null ? (
              'Never used'
            ) : (
              <>
                Last used <When iso={passkey.last_used} />
              </>
            )}
          </span>
        </span>
      </div>
      <Button
        variant="ghost"
        size="sm"
        aria-label={`Remove ${passkey.name}`}
        onClick={() => remove(passkey)}
      >
        <TrashIcon aria-hidden />
        <span className="hidden sm:inline">Remove</span>
      </Button>
    </li>
  )
}

function List() {
  const status = usePasskeyList((s) => s.status)
  const items = usePasskeyList((s) => s.items)
  const error = usePasskeyList((s) => s.error)
  const load = usePasskeyList((s) => s.load)

  if (status === 'idle' || status === 'loading')
    return (
      <LoadState loading label="Loading passkeys…" />
    )
  if (status === 'error')
    return (
      <div
        role="alert"
        data-pane-state="error"
        className="flex flex-wrap items-center gap-2 border border-status-err/40 p-2 text-xs text-status-err"
      >
        <span className="min-w-0 flex-1 break-words">{error ?? 'The passkeys could not be loaded.'}</span>
        <Button size="sm" variant="outline" onClick={() => void load()}>
          Retry
        </Button>
      </div>
    )
  if (items.length === 0)
    return (
      <EmptyState icon={<FingerprintIcon aria-hidden />} title="No passkeys">
        You have no passkeys yet. Add one to approve and run risky changes.
      </EmptyState>
    )
  return (
    <ul aria-label="Your passkeys" className="min-w-0 border border-border">
      {items.map((p) => (
        <Row key={p.id} passkey={p} />
      ))}
    </ul>
  )
}

export default function PasskeysPage() {
  const load = usePasskeyList((s) => s.load)
  const reset = usePasskeyList((s) => s.reset)
  const add = usePasskeyList((s) => s.add)
  const addError = usePasskeyList((s) => s.addError)

  useEffect(() => {
    void load()
    return reset
  }, [load, reset])

  return (
    <Page name="passkeys" labelledBy="passkeys-title">
      <PageHeader
        id="passkeys-title"
        title="Passkeys"
        description="Keel asks for one of these before risky actions. Keep more than one, in case you lose a device."
        actions={
          <Button size="sm" onClick={() => void add()}>
            <PlusIcon aria-hidden />
            Add passkey
          </Button>
        }
      />
      {addError && (
        <p role="alert" data-add-error className="border border-status-err/50 bg-status-err/5 px-3 py-2 text-xs text-status-err">
          {addError}
        </p>
      )}
      <List />
    </Page>
  )
}
