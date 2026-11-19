/** Sign-in methods (spec 069 T010): provider labels, `removable`, and the link outcome copy. */
import { DiscordLogoIcon, GithubLogoIcon, IdentificationBadgeIcon } from '@phosphor-icons/react'
import { describe, expect, it } from 'vitest'

import {
  historyName,
  LINK_OUTCOMES,
  linkOutcome,
  newestOf,
  outcomeBanner,
  PROVIDER_LABEL,
  providerIcon,
  refusalHint,
  removable,
} from '@/features/account/identities'
import type { IdentityInfo } from '@/protocol/wire'

const identity = (over: Partial<IdentityInfo> = {}): IdentityInfo => ({
  id: 'id-1',
  provider: 'github',
  account_name: 'ada',
  email: 'ada@example.com',
  linked_at: '2026-10-01T10:00:00Z',
  last_used_at: null,
  sets_role: false,
  current: false,
  ...over,
})

describe('providers', () => {
  it('labels and draws each provider', () => {
    expect(PROVIDER_LABEL).toEqual({ github: 'GitHub', discord: 'Discord', oidc: 'OIDC' })
    expect(providerIcon('github')).toBe(GithubLogoIcon)
    expect(providerIcon('discord')).toBe(DiscordLogoIcon)
    expect(providerIcon('oidc')).toBe(IdentificationBadgeIcon)
  })
})

describe('removable', () => {
  it('is false for the only live method', () => {
    const only = identity()
    expect(removable([only], only)).toBe(false)
  })

  it('is true for each of two methods', () => {
    const a = identity()
    const b = identity({ id: 'id-2', provider: 'discord' })
    expect(removable([a, b], a)).toBe(true)
    expect(removable([a, b], b)).toBe(true)
  })

  it('is false for a method that is not in the list', () => {
    const a = identity()
    const b = identity({ id: 'id-2' })
    expect(removable([a, b], identity({ id: 'gone' }))).toBe(false)
  })
})

describe('link outcomes', () => {
  it('reads only known outcomes', () => {
    for (const o of LINK_OUTCOMES) expect(linkOutcome(o)).toBe(o)
    expect(linkOutcome(null)).toBeNull()
    expect(linkOutcome('')).toBeNull()
    expect(linkOutcome('<script>')).toBeNull()
  })

  it('has the contract copy for every outcome (contracts/http.md)', () => {
    expect(outcomeBanner('linked', 'discord', 'ada#1')).toEqual({
      tone: 'ok',
      text: 'Discord account ada#1 added. You can sign in with it now.',
    })
    expect(outcomeBanner('already_yours', 'github')).toEqual({
      tone: 'info',
      text: 'That GitHub account is already one of your sign-in methods.',
    })
    expect(outcomeBanner('belongs_to_other_user', 'discord')).toEqual({
      tone: 'warn',
      text: 'That Discord account belongs to another Keel user. An owner can merge the two users on People.',
    })
    expect(outcomeBanner('mapping_required').text).toBe(
      'This Keel instance only accepts sign-ins through your organisation’s identity provider.',
    )
    expect(outcomeBanner('link_disabled').text).toBe('Adding sign-in methods is turned off on this Keel instance.')
    const used = 'That sign-in link has expired or was already used. Nothing was changed.'
    expect(outcomeBanner('expired').text).toBe(used)
    expect(outcomeBanner('invalid').text).toBe(used)
  })

  it('still reads well when the provider or the name is unknown', () => {
    expect(outcomeBanner('linked').text).toBe('Sign-in method added. You can sign in with it now.')
    expect(outcomeBanner('linked', 'github').text).toBe('GitHub account added. You can sign in with it now.')
    expect(outcomeBanner('already_yours').text).toBe('That account is already one of your sign-in methods.')
  })

  it('finds the newest method from a provider', () => {
    const old = identity({ id: 'a', provider: 'discord', linked_at: '2026-01-01T00:00:00Z' })
    const fresh = identity({ id: 'b', provider: 'discord', linked_at: '2026-11-01T00:00:00Z' })
    const other = identity({ id: 'c', provider: 'github', linked_at: '2026-11-02T00:00:00Z' })
    expect(newestOf([old, fresh, other], 'discord')).toBe(fresh)
    expect(newestOf([old, fresh, other], null)).toBe(other)
    expect(newestOf([], 'github')).toBeNull()
  })
})

describe('refusal hints', () => {
  it('names the spec 069 codes from Denied and OpError', () => {
    expect(refusalHint({ kind: 'denied', action: 'preview_identity_link', reason: 'no_passkey' })).toMatch(/Add a passkey first/)
    expect(refusalHint({ kind: 'error', code: 'last_method', message: 'x' })).toMatch(/only way in/)
    expect(refusalHint({ kind: 'error', code: 'changed_since_preview', message: 'x' })).toMatch(/Nothing was merged/)
    expect(refusalHint({ kind: 'denied', reason: 'owner_only' })).toBe('Only an owner can merge users.')
    expect(refusalHint({ kind: 'error', code: 'offline', message: 'x' })).toBeNull()
  })
})

describe('history names', () => {
  it('says who a merged user became', () => {
    expect(historyName('Bea', 'Ada')).toBe('Bea (merged into Ada)')
    expect(historyName('Bea', null)).toBe('Bea')
    expect(historyName('Bea', undefined)).toBe('Bea')
  })
})
