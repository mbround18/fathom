/**
 * Sign-in methods (spec 069): the pure rules the account page and People share.
 *
 * - `PROVIDER_LABEL` and `providerIcon` name and draw a provider.
 * - `removable` says whether a method may be removed: never the only live one (the server refuses
 *   it as `last_method` too, so the page shows "This is your only way in" instead of Remove).
 * - `linkOutcome` reads the `?link=` the server's link callback redirects to
 *   (contracts/http.md), and `outcomeBanner` is that outcome's copy.
 * - `refusalHint` turns the spec's refusal codes into plain words; the server's own text is still
 *   shown beside it.
 * - `historyName` renders a merged user in history as "B (merged into A)".
 */
import { DiscordLogoIcon, GithubLogoIcon, IdentificationBadgeIcon, type Icon } from '@phosphor-icons/react'

import type { Refusal } from '@/app/load'
import type { IdentityInfo, Provider } from '@/protocol/wire'

export const PROVIDERS: readonly Provider[] = ['github', 'discord', 'oidc']

export const PROVIDER_LABEL: Record<Provider, string> = {
  github: 'GitHub',
  discord: 'Discord',
  oidc: 'OIDC',
}

const PROVIDER_ICON: Record<Provider, Icon> = {
  github: GithubLogoIcon,
  discord: DiscordLogoIcon,
  oidc: IdentificationBadgeIcon,
}

export function providerIcon(provider: Provider): Icon {
  return PROVIDER_ICON[provider]
}

/** A method may be removed while the person keeps another way in. */
export function removable(items: readonly IdentityInfo[], identity: IdentityInfo): boolean {
  return items.length > 1 && items.some((i) => i.id === identity.id)
}

export const LINK_OUTCOMES = [
  'linked',
  'already_yours',
  'belongs_to_other_user',
  'mapping_required',
  'link_disabled',
  'expired',
  'invalid',
] as const

export type LinkOutcome = (typeof LINK_OUTCOMES)[number]

/** The outcome in a `?link=` value; `null` for none or one the page does not know. */
export function linkOutcome(value: string | null): LinkOutcome | null {
  return LINK_OUTCOMES.find((o) => o === value) ?? null
}

export type BannerTone = 'ok' | 'info' | 'warn'

export interface Banner {
  tone: BannerTone
  text: string
}

/**
 * The banner for a link outcome. `provider` is the one the person picked before leaving (kept in
 * session storage, since the redirect carries only the outcome); `name` is the new method's
 * account name, when the list shows it. Either may be unknown.
 */
export function outcomeBanner(outcome: LinkOutcome, provider: Provider | null = null, name: string | null = null): Banner {
  const p = provider ? PROVIDER_LABEL[provider] : null
  const that = p ? `That ${p} account` : 'That account'
  switch (outcome) {
    case 'linked': {
      const what = [p ? `${p} account` : 'Sign-in method', name].filter(Boolean).join(' ')
      return { tone: 'ok', text: `${what} added. You can sign in with it now.` }
    }
    case 'already_yours':
      return { tone: 'info', text: `${that} is already one of your sign-in methods.` }
    case 'belongs_to_other_user':
      return {
        tone: 'warn',
        text: `${that} belongs to another Keel user. An owner can merge the two users on People.`,
      }
    case 'mapping_required':
      return {
        tone: 'warn',
        text: 'This Keel instance only accepts sign-ins through your organisation’s identity provider.',
      }
    case 'link_disabled':
      return { tone: 'warn', text: 'Adding sign-in methods is turned off on this Keel instance.' }
    case 'expired':
    case 'invalid':
      return { tone: 'warn', text: 'That sign-in link has expired or was already used. Nothing was changed.' }
  }
}

/** The newest method from `provider`, which a `linked` outcome just added. */
export function newestOf(items: readonly IdentityInfo[], provider: Provider | null): IdentityInfo | null {
  let best: IdentityInfo | null = null
  for (const i of items) {
    if (provider !== null && i.provider !== provider) continue
    if (best === null || Date.parse(i.linked_at) > Date.parse(best.linked_at)) best = i
  }
  return best
}

const HINTS: Record<string, string> = {
  // Link.
  no_passkey: 'Add a passkey first. Keel asks for it before adding a sign-in method.',
  link_disabled: 'Adding sign-in methods is turned off on this Keel instance.',
  mapping_required: 'This Keel instance only accepts sign-ins through your organisation’s identity provider.',
  unknown_provider: 'That provider is not set up on this Keel instance.',
  // Remove.
  last_method: 'This is your only way in, so it cannot be removed. Add another sign-in method first.',
  not_found: 'Keel could not find that. It may have changed already: reload and try again.',
  // Merge.
  owner_only: 'Only an owner can merge users.',
  self_merge: 'A user cannot be merged into themselves.',
  keep_not_active: 'The user to keep has been removed. Pick an active user.',
  already_merged: 'That user has already been merged.',
  no_owner_left: 'This merge would leave Keel without an owner.',
  changed_since_preview: 'One of these users changed since the preview. Nothing was merged. Start the merge again to see what it does now.',
}

/** Plain words for a spec 069 refusal code, from `Denied.reason` or `OpError.code`. */
export function refusalHint(refusal: Refusal): string | null {
  const code = refusal.kind === 'denied' ? refusal.reason : refusal.code
  return HINTS[code] ?? null
}

/** A name in history: "B (merged into A)" for a merged user. */
export function historyName(name: string, mergedInto: string | null | undefined): string {
  return mergedInto ? `${name} (merged into ${mergedInto})` : name
}
