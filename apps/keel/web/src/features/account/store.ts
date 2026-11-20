/**
 * Account → Sign-in methods state (spec 069): the person's own methods, and adding or removing one.
 *
 * - `load` asks `ListIdentities`; `Identities` is the list. The server pushes `Identities` after a
 *   link, remove or merge changes the person's methods, and answers a confirmed remove with it, so
 *   any `Identities` event replaces the list while the page is open. A reconnect reloads it.
 * - Adding and removing go through the one shared preview → confirm dialog
 *   (`@/app/change/store` `propose`), which asks for the passkey when the preview says
 *   `step_up`. A confirmed link answers `IdentityLinkReady { url }`, and the browser goes there at
 *   once: the provider's sign-in, then back to `/account/sign-in?link=<outcome>`.
 * - The redirect back carries only the outcome, so the provider the person picked is kept in
 *   session storage (`rememberLinkProvider`) to name it in the banner.
 */
import { create } from 'zustand'

import { useChange } from '@/app/change/store'
import { onReconnected, onServerEvent } from '@/app/connection'
import { onChange } from '@/app/live'
import { loadList, type Refusal } from '@/app/load'
import { useSession } from '@/app/session-store'
import type { IdentityInfo, Provider } from '@/protocol/wire'

import { PROVIDER_LABEL, PROVIDERS, refusalHint } from './identities'

export type MethodsStatus = 'idle' | 'loading' | 'ready' | 'error'

export interface MethodsState {
  status: MethodsStatus
  items: IdentityInfo[]
  refusal: Refusal | null
  load: () => void
  /** Preview linking `provider`; on Confirm the browser leaves for the provider. */
  link: (provider: Provider) => void
  /** Preview removing `identity`. */
  remove: (identity: IdentityInfo) => void
  reset: () => void
}

const LINK_KEY = 'keel.link.provider'

/** Where the browser goes for a confirmed link. Replaced in unit tests. */
let leave = (url: string): void => {
  globalThis.location.assign(url)
}
export function setLeave(fn: (url: string) => void): void {
  leave = fn
}

export function rememberLinkProvider(provider: Provider): void {
  try {
    globalThis.sessionStorage.setItem(LINK_KEY, provider)
  } catch {
    // Storage blocked: the banner names no provider.
  }
}

/** The provider picked before leaving, read once. */
export function takeLinkProvider(): Provider | null {
  try {
    const p = globalThis.sessionStorage.getItem(LINK_KEY)
    globalThis.sessionStorage.removeItem(LINK_KEY)
    return PROVIDERS.find((x) => x === p) ?? null
  } catch {
    return null
  }
}

let loadGen = 0

export const useSignInMethods = create<MethodsState>()((set, get) => ({
  status: 'idle',
  items: [],
  refusal: null,

  load: () => {
    const gen = ++loadGen
    if (get().status !== 'ready') set({ status: 'loading', refusal: null })
    loadList(
      { type: 'ListIdentities' },
      (event) => (event.type === 'Identities' ? event.data.items : undefined),
      {
        loaded: (items) => {
          if (gen === loadGen) set({ status: 'ready', items, refusal: null })
        },
        failed: (refusal) => {
          if (gen === loadGen) set({ status: 'error', refusal })
        },
      },
    )
  },

  link: (provider) => {
    useChange.getState().propose(
      `Add ${PROVIDER_LABEL[provider]} sign-in`,
      { type: 'PreviewIdentityLink', data: { provider } },
      (event) => {
        if (event.type !== 'IdentityLinkReady') return
        rememberLinkProvider(provider)
        leave(event.data.url)
      },
      { explain: refusalHint },
    )
  },

  remove: (identity) => {
    useChange.getState().propose(
      'Remove sign-in method',
      { type: 'PreviewIdentityRemove', data: { identity: identity.id } },
      undefined,
      { explain: refusalHint },
    )
  },

  reset: () => {
    loadGen++
    set({ status: 'idle', items: [], refusal: null })
  },
}))

onServerEvent(({ event }) => {
  const s = useSignInMethods.getState()
  if (event.type === 'Identities' && s.status !== 'idle') {
    useSignInMethods.setState({ status: 'ready', items: event.data.items, refusal: null })
  }
})

useSession.subscribe((now, before) => {
  if (before.status === 'ready' && now.status !== 'ready') useSignInMethods.getState().reset()
})

function reloadSignInMethods(): void {
  const s = useSignInMethods.getState()
  if (s.status !== 'idle') s.load()
}

onReconnected(reloadSignInMethods)
onChange(reloadSignInMethods)
