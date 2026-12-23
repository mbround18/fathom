/**
 * The one preview → confirm flow every change in Keel goes through (spec 055 US6 T038, unified):
 * governance, repositories and bindings, receivers, inventories, hosts and runs alike.
 *
 * - `propose(title, cmd)` sends a `Preview*` command and opens the dialog at once ("asking"). The
 *   reply is a `Preview` (summary, the affected users and objects, whether it needs a passkey) or
 *   a refusal, shown verbatim in the dialog.
 * - `confirm()` sends `Confirm`. A preview that needs step-up asks the passkey store for a fresh
 *   assertion first, unless this session verified recently or has no passkey (the server then
 *   answers `PasskeyEnrolmentRequired`, which opens enrolment).
 * - After `Confirmed` the server pushes `Changed` to every session that may see it, this one
 *   included, and each store reloads what it has loaded (`@/app/live`); nothing here decides
 *   what a change can have affected. `ApiTokenCreated` carries a token's secret, kept in
 *   memory only until the dialog closes.
 *
 * Replies are matched on `reply_to`; a reply for a change that was dismissed is ignored. The
 * state machine itself is `machine.ts`.
 */
import type { ComponentType } from 'react'
import { create } from 'zustand'

import { onServerEvent, sendCmd } from '@/app/connection'
import { OFFLINE, refusalOf as listRefusalOf, type Refusal } from '@/app/load'
import { REFUSED_MESSAGES, usePasskeys } from '@/features/passkeys/store'
import type { Cmd, Event, PasskeyAssertion, RequestId } from '@/protocol/wire'

import { step, type Change, type ChangeEvent, type ChangeTone } from './machine'
import { ENROL_FIRST, needsStepUp } from './step-up'

export type { Change, ChangePhase, ChangeTone } from './machine'

/** What a page adds to the shared dialog (spec 073). */
export interface ChangeLook {
  /** Shown with the preview, above what it affects: a plan the preview is about. */
  Detail?: ComponentType
  size?: 'md' | 'lg' | 'xl'
  /** The Confirm button's words, when "Confirm" says too little. */
  confirmLabel?: string
}

export interface ProposeOptions extends ChangeLook {
  /** Carries out the preview with this instead of `Confirm`, for changes with their own command. */
  /**
   * The answer that means it is done, for a command whose `Confirmed` can still be followed by a
   * refusal. Without it, `Confirmed` is that answer.
   */
  doneOn?: Event['type']
  confirmWith?: (preview_id: string, step_up: PasskeyAssertion | undefined) => Cmd
  /** Sees every event answering the `Preview*` command, for a plan sent beside the preview. */
  onPreviewReply?: (event: Event) => void
  /** Plain words for a refusal's code, shown above the server's own text. */
  explain?: (refusal: Refusal) => string | null
  /** Sees a refusal at either step, for a page that also answers it inline (spec 068). */
  onRefusal?: (refusal: Refusal) => void
  tone?: ChangeTone
  /** What confirming costs beyond the preview's summary ("other sessions may be signed out"). */
  note?: string
}

export interface ChangeState {
  change: Change | null
  look: ChangeLook
  /**
   * `onResult` sees every event answering the change's `Confirm` (`Confirmed` first, then the
   * result, or a refusal), for callers that keep what the change returns (a receiver's secret,
   * a new binding, spec 060 settings).
   */
  propose: (title: string, cmd: Cmd, onResult?: (event: Event) => void, options?: ProposeOptions) => void
  confirm: () => Promise<void>
  dismiss: () => void
}

/** Handlers for replies, by request id. */
const replies = new Map<RequestId, (event: Event) => void>()
/** Request ids that belong to the open change, dropped when it closes. */
let changeIds: RequestId[] = []
/** Bumped whenever a change opens or closes, so stale replies do nothing. */
let generation = 0
/** What the open change was proposed with. */
let opened: { cmd: Cmd; onResult: ((event: Event) => void) | undefined; options: ProposeOptions } | null = null

onServerEvent(({ reply_to, event }) => {
  if (reply_to === undefined) return
  replies.get(reply_to)?.(event)
})

function refusalOf(event: Event): Refusal | null {
  if (event.type === 'PasskeyEnrolmentRequired') return ENROL_FIRST
  if (event.type === 'PasskeyRefused') {
    return { kind: 'error', code: event.data.reason, message: REFUSED_MESSAGES[event.data.reason] }
  }
  return listRefusalOf(event)
}

/** Sends `cmd` for the open change; `null` when offline. */
function sendForChange(cmd: Cmd, gen: number, handle: (event: Event) => void): RequestId | null {
  const id = sendCmd(cmd)
  if (id === null) return null
  changeIds.push(id)
  replies.set(id, (event) => {
    if (gen === generation) handle(event)
  })
  return id
}

export const useChange = create<ChangeState>()((set, get) => {
  const apply = (gen: number, event: ChangeEvent): void => {
    if (gen === generation) set({ change: step(get().change, event) })
  }
  const refuse = (gen: number, refusal: Refusal): void => {
    if (gen !== generation) return
    const options = opened?.options
    apply(gen, { type: 'refused', refusal, hint: options?.explain?.(refusal) ?? null })
    options?.onRefusal?.(refusal)
  }

  return {
    change: null,
    look: {},

    propose: (title, cmd, onResult, options = {}) => {
      get().dismiss()
      const gen = ++generation
      opened = { cmd, onResult, options }
      set({
        look: options,
        change: step(null, {
          type: 'ask',
          title,
          ...(options.tone ? { tone: options.tone } : {}),
          ...(options.note ? { note: options.note } : {}),
        }),
      })
      const id = sendForChange(cmd, gen, (event) => {
        options.onPreviewReply?.(event)
        if (event.type === 'Preview') apply(gen, { type: 'previewed', preview: event.data })
        else {
          const refusal = refusalOf(event)
          if (refusal) refuse(gen, refusal)
        }
      })
      if (id === null) refuse(gen, OFFLINE)
    },

    confirm: async () => {
      const gen = generation
      const c = get().change
      if (!c?.preview || c.phase !== 'preview') return
      const { preview } = c
      let stepUp: PasskeyAssertion | null | undefined
      if (needsStepUp(preview)) {
        apply(gen, { type: 'stepUp' })
        stepUp = await usePasskeys.getState().requestStepUp(preview.summary)
        if (gen !== generation) return
        if (!stepUp) {
          apply(gen, { type: 'stepUpCancelled' })
          return
        }
      }
      apply(gen, { type: 'confirm' })
      const proposed = opened
      const cmd: Cmd = proposed?.options.confirmWith?.(preview.preview_id, stepUp ?? undefined) ?? {
        type: 'Confirm',
        data: stepUp ? { preview_id: preview.preview_id, step_up: stepUp } : { preview_id: preview.preview_id },
      }
      const id = sendForChange(cmd, gen, (event) => {
        proposed?.onResult?.(event)
        if (event.type === (proposed?.options.doneOn ?? 'Confirmed')) {
          apply(gen, { type: 'confirmed' })
        } else if (event.type === 'ApiTokenCreated') {
          apply(gen, { type: 'created', created: { token: event.data.token, secret: event.data.secret } })
        } else {
          const refusal = refusalOf(event)
          if (!refusal) return
          refuse(gen, refusal)
          if (refusal === ENROL_FIRST) usePasskeys.getState().openEnrol(true)
        }
      })
      if (id === null) refuse(gen, OFFLINE)
    },

    dismiss: () => {
      generation++
      opened = null
      for (const id of changeIds) replies.delete(id)
      changeIds = []
      set({ change: null, look: {} })
    },
  }
})
