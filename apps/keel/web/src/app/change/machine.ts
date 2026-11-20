/**
 * The preview → confirm state machine every change in Keel goes through, as a pure function so it
 * can be tested without a socket. `store.ts` drives it from the server's replies; `ChangeDialog`
 * shows it.
 *
 *   ask ─► asking ─previewed─► preview ─confirm─► confirming ─confirmed─► done
 *             │                 │  ▲                 │
 *             │              stepUp│stepUpCancelled   │
 *             │                 ▼  │                 │
 *             │               stepping ─confirm──────┘
 *             └──refused──► refused ◄──refused── (stepping, confirming)
 *
 * Any phase can be dismissed, which forgets the change. An event that does not fit the phase is
 * ignored and returns the same object, so a late or duplicate reply changes nothing.
 */
import type { Refusal } from '@/app/load'
import type { ApiTokenInfo, Preview, TokenSecret } from '@/protocol/wire'

export type ChangePhase = 'asking' | 'preview' | 'stepping' | 'confirming' | 'refused' | 'done'

/** `destructive` for a change that removes, cancels or revokes: the Confirm button says so. */
export type ChangeTone = 'default' | 'destructive'

export interface Change {
  /** What the person asked for: the dialog's title and accessible name. */
  title: string
  tone: ChangeTone
  /** What confirming costs beyond the preview's summary, shown beside it. */
  note: string | null
  phase: ChangePhase
  preview: Preview | null
  refusal: Refusal | null
  /** Plain words for the refusal, when the proposer knows its codes (spec 069). */
  hint: string | null
  /** A new API token and its secret, shown once. */
  created: { token: ApiTokenInfo; secret: TokenSecret } | null
}

export type ChangeEvent =
  | { type: 'ask'; title: string; tone?: ChangeTone; note?: string }
  | { type: 'previewed'; preview: Preview }
  | { type: 'refused'; refusal: Refusal; hint: string | null }
  | { type: 'stepUp' }
  | { type: 'stepUpCancelled' }
  | { type: 'confirm' }
  | { type: 'confirmed' }
  | { type: 'created'; created: NonNullable<Change['created']> }
  | { type: 'dismiss' }

export function step(change: Change | null, event: ChangeEvent): Change | null {
  if (event.type === 'ask') {
    return {
      title: event.title,
      tone: event.tone ?? 'default',
      note: event.note ?? null,
      phase: 'asking',
      preview: null,
      refusal: null,
      hint: null,
      created: null,
    }
  }
  if (event.type === 'dismiss' || change === null) return null
  const { phase } = change
  switch (event.type) {
    case 'previewed':
      return phase === 'asking' ? { ...change, phase: 'preview', preview: event.preview } : change
    case 'refused':
      if (phase === 'done' || phase === 'refused') return change
      // A spent preview cannot be confirmed again: the person starts over.
      return { ...change, phase: 'refused', refusal: event.refusal, hint: event.hint, preview: null }
    case 'stepUp':
      return phase === 'preview' ? { ...change, phase: 'stepping' } : change
    case 'stepUpCancelled':
      return phase === 'stepping' ? { ...change, phase: 'preview' } : change
    case 'confirm':
      return phase === 'preview' || phase === 'stepping' ? { ...change, phase: 'confirming' } : change
    case 'confirmed':
      return phase === 'confirming' ? { ...change, phase: 'done' } : change
    case 'created':
      return phase === 'confirming' || phase === 'done' ? { ...change, created: event.created } : change
  }
}

/** Confirm is offered only on a live preview. */
export function canConfirm(change: Change | null): boolean {
  return change?.phase === 'preview'
}

/** The dialog's description line for each phase. */
export function describe(change: Change): string {
  switch (change.phase) {
    case 'asking':
      return 'Asking Keel what this changes…'
    case 'preview':
    case 'stepping':
      return change.preview?.summary ?? ''
    case 'confirming':
      return 'Applying…'
    case 'refused':
      return 'Keel refused this change. Nothing was changed.'
    case 'done':
      return change.created ? 'Token created. Copy the secret now: Keel will not show it again.' : 'Done.'
  }
}
