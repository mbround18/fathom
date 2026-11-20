/**
 * Live lists: the one signal that something a store shows may have changed, so no page needs a
 * reload to see a change made here, in another tab or by someone else.
 *
 * - The server pushes `Changed` after every confirmed change, to each session allowed to see it,
 *   the one that made it included. That is how every confirm flow (the shared change dialog and the
 *   richer enrol, join, profile, review and run dialogs alike) refreshes the lists behind it.
 * - A reconnect is not announced here: each store already reloads on `onReconnected`, often with
 *   more to redo (subscriptions, an open preview), so announcing it would load twice.
 *
 * Changes that arrive close together are delivered once, as a batch, so a burst reloads each list
 * once. A store registers with `onChange` and reloads what it has loaded; it does not try to work
 * out from the action what could have been affected.
 */
import { onServerEvent } from '@/app/connection'

export interface Change {
  /** The action that changed something (`host_enroll`, `team_create`...). */
  action: string
  /** The workspace it touched; null for a change outside one. */
  workspace: string | null
}

type Listener = (changes: readonly Change[]) => void

/** How long to gather changes before telling the stores. */
export const SETTLE_MS = 60

const listeners = new Set<Listener>()
let pending: Change[] = []
let timer: ReturnType<typeof setTimeout> | null = null

function flush(): void {
  timer = null
  const changes = pending
  pending = []
  for (const listener of listeners) listener(changes)
}

/** Queues `change` for the next delivery. Exported for tests. */
export function announce(change: Change): void {
  pending.push(change)
  timer ??= setTimeout(flush, SETTLE_MS)
}

/** Runs `listener` with each batch of changes. Returns the unsubscribe. */
export function onChange(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

onServerEvent(({ reply_to, event }) => {
  if (reply_to === undefined && event.type === 'Changed') announce(event.data)
})
