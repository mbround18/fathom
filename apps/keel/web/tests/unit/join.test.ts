import { describe, expect, it } from 'vitest'

import {
  acceptPrefill,
  batchPrefill,
  clampHours,
  decodeJoinClaims,
  epochToRfc3339,
  MAX_BATCH,
  missText,
  narrow,
  outsideAllowed,
  preapprovedNames,
  reasonText,
  rowProblems,
  selectAllPending,
  tokenState,
  upsertRequest,
  type BatchRow,
} from '@/features/hosts/join'
import type { JoinRequestInfo, PreapprovedName, PreapprovedTokenInfo } from '@/protocol/wire'
import { JOIN_070 } from '../support/defaults'

function b64url(value: unknown): string {
  return btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const CLAIMS = {
  iss: 'https://keel.example',
  aud: 'keel-runner',
  sub: 'ws1',
  jti: 'j-1',
  iat: 1_800_000_000,
  exp: 1_802_592_000,
  'keel.server': 'keel.example:2222',
  'keel.host_ca': 'ssh-ed25519 AAAA host-ca',
  'keel.origin': 'https://keel.example',
  'keel.rp_id': 'keel.example',
}

function token(claims: Record<string, unknown>): string {
  return `${b64url({ alg: 'EdDSA', kid: 'k1' })}.${b64url(claims)}.c2ln`
}

function req(over: Partial<JoinRequestInfo> = {}): JoinRequestInfo {
  return {
    id: 'r1',
    workspace: 'ws1',
    fingerprint: 'SHA256:abc',
    inventory_name: 'web-01',
    allowed_profiles: ['base', 'web'],
    suggested_profiles: [],
    require_signed: true,
    hostname: 'web-01.example',
    os: 'Debian GNU/Linux 13',
    arch: 'x86_64',
    runner_version: '0.1.0',
    source: '192.0.2.10',
    state: 'pending',
    reason: null,
    comment: null,
    jti: 'j-1',
    first_seen_at: '2026-11-17T10:00:00Z',
    last_seen_at: '2026-11-17T10:00:00Z',
    decided_by: null,
    decided_at: null,
    host: null,
    ...JOIN_070,
    ...over,
  }
}

describe('decodeJoinClaims', () => {
  it('reads every claim, with the optional ones absent', () => {
    expect(decodeJoinClaims(token(CLAIMS))).toEqual({
      issuer: 'https://keel.example',
      workspace: 'ws1',
      jti: 'j-1',
      issuedAt: 1_800_000_000,
      expiresAt: 1_802_592_000,
      server: 'keel.example:2222',
      hostCa: 'ssh-ed25519 AAAA host-ca',
      origin: 'https://keel.example',
      rpId: 'keel.example',
      inventoryName: null,
      profiles: [],
    })
  })
  it('reads the suggested inventory name and profiles', () => {
    const c = decodeJoinClaims(token({ ...CLAIMS, 'keel.inventory_name': 'edge', 'keel.profiles': ['base', 3, 'web'] }))
    expect(c?.inventoryName).toBe('edge')
    expect(c?.profiles).toEqual(['base', 'web'])
  })
  it('refuses what is not a join token', () => {
    expect(decodeJoinClaims('')).toBeNull()
    expect(decodeJoinClaims('a.b')).toBeNull()
    expect(decodeJoinClaims('a.!!!.c')).toBeNull()
    expect(decodeJoinClaims(`x.${btoa('not json')}.y`)).toBeNull()
    expect(decodeJoinClaims(token({ ...CLAIMS, aud: 'keel-web' }))).toBeNull()
    const noCa = Object.fromEntries(Object.entries(CLAIMS).filter(([k]) => k !== 'keel.host_ca'))
    expect(decodeJoinClaims(token(noCa))).toBeNull()
    expect(decodeJoinClaims(token({ ...CLAIMS, exp: '1802592000' }))).toBeNull()
  })
})

describe('join helpers', () => {
  it('formats epoch seconds as RFC 3339 UTC', () => {
    expect(epochToRfc3339(1_800_000_000)).toBe('2027-01-15T08:00:00Z')
  })
  it('prefills accept with the token profiles, else base when the host allows it', () => {
    expect(acceptPrefill(req({ suggested_profiles: ['web'] }))).toEqual({ inventoryName: 'web-01', profiles: ['web'] })
    expect(acceptPrefill(req())).toEqual({ inventoryName: 'web-01', profiles: ['base'] })
    expect(acceptPrefill(req({ allowed_profiles: ['db'] })).profiles).toEqual([])
  })
  it('lists profiles outside the host allowed list', () => {
    expect(outsideAllowed(['base', 'db', 'web'], ['base', 'web'])).toEqual(['db'])
    expect(outsideAllowed([], [])).toEqual([])
  })
  it('upserts newest first, dropping requests outside the filter', () => {
    const a = req({ id: 'a', last_seen_at: '2026-11-17T10:00:00Z' })
    const b = req({ id: 'b', last_seen_at: '2026-11-17T11:00:00Z' })
    expect(upsertRequest([a], b, 'pending').map((r) => r.id)).toEqual(['b', 'a'])
    const bumped = req({ id: 'a', last_seen_at: '2026-11-17T12:00:00Z' })
    expect(upsertRequest([b, a], bumped, 'pending').map((r) => r.id)).toEqual(['a', 'b'])
    const accepted = req({ id: 'a', state: 'accepted' })
    expect(upsertRequest([b, a], accepted, 'pending').map((r) => r.id)).toEqual(['b'])
    expect(upsertRequest([b, a], accepted, null).find((r) => r.id === 'a')?.state).toBe('accepted')
  })
  it('says why a request ended, passing unknown reasons through', () => {
    expect(reasonText(null)).toBeNull()
    expect(reasonText('token_rotated')).toBe('The join token was rotated or disabled')
    expect(reasonText('something_new')).toBe('something_new')
  })
})

describe('narrow (spec 070)', () => {
  it('keeps the allowed profiles, in order, once each', () => {
    expect(narrow(['web', 'db', 'base', 'web'], ['base', 'web'])).toEqual(['web', 'base'])
    expect(narrow(['db'], ['base'])).toEqual([])
    expect(narrow([], ['base'])).toEqual([])
  })
})

describe('batchPrefill (spec 070 T016)', () => {
  it('takes the suggestion, narrowed, and says where it came from', () => {
    const rows = batchPrefill([
      req({ id: 'a', suggested_profiles: ['web', 'db'], suggested_from: 'groups' }),
      req({ id: 'b', inventory_name: 'web-02', suggested_profiles: ['base'], suggested_from: 'token' }),
    ])
    expect(rows.map((r) => [r.request, r.inventoryName, r.profiles, r.origin])).toEqual([
      ['a', 'web-01', ['web'], 'groups'],
      ['b', 'web-02', ['base'], 'token'],
    ])
    expect(rows[0]).toMatchObject({ fingerprint: 'SHA256:abc', hostname: 'web-01.example', allowed: ['base', 'web'] })
  })

  it('falls back to base, as a single accept does, when nothing is suggested', () => {
    const [row] = batchPrefill([req({ suggested_profiles: [], suggested_from: 'none' })])
    expect(row).toMatchObject({ profiles: ['base'], origin: 'none' })
    const [none] = batchPrefill([req({ allowed_profiles: ['web'], suggested_profiles: [], suggested_from: 'none' })])
    expect(none?.profiles).toEqual([])
  })

  it('leaves out requests that are not pending', () => {
    expect(batchPrefill([req({ state: 'accepted' }), req({ id: 'p' })]).map((r) => r.request)).toEqual(['p'])
  })
})

describe('rowProblems (spec 070 T016)', () => {
  const base = batchPrefill([req({})])[0]
  if (!base) throw new Error('no row')
  const row = (over: Partial<BatchRow>): BatchRow => ({ ...base, ...over })

  it('flags a name already a host', () => {
    expect(rowProblems([row({ inventoryName: 'db-1' })], ['db-1'])).toEqual(['name_taken'])
  })

  it('flags names repeated within the batch, every copy', () => {
    const rows = [row({ request: 'a' }), row({ request: 'b' }), row({ request: 'c', inventoryName: 'web-03' })]
    expect(rowProblems(rows, [])).toEqual(['name_repeated', 'name_repeated', null])
  })

  it('a taken name wins over a repeated one, as the server orders them', () => {
    expect(rowProblems([row({ request: 'a' }), row({ request: 'b' })], ['web-01'])).toEqual(['name_taken', 'name_taken'])
  })

  it('flags profiles outside what the host allows, none, and a bad name', () => {
    expect(rowProblems([row({ profiles: ['db'] })], [])).toEqual(['profile_not_allowed'])
    expect(rowProblems([row({ profiles: [] })], [])).toEqual(['no_profiles'])
    expect(rowProblems([row({ inventoryName: '-bad' })], [])).toEqual(['bad_name'])
    expect(rowProblems([row({})], [])).toEqual([null])
  })
})

describe('selectAllPending (spec 070)', () => {
  it('selects pending requests, at most the batch limit, and says when it capped', () => {
    const many = Array.from({ length: MAX_BATCH + 5 }, (_, i) => req({ id: `r${String(i)}` }))
    const picked = selectAllPending([req({ id: 'done', state: 'accepted' }), ...many])
    expect(picked.ids.size).toBe(MAX_BATCH)
    expect(picked.ids.has('done')).toBe(false)
    expect(picked.pending).toBe(MAX_BATCH + 5)
    expect(selectAllPending([req({})]).ids.size).toBe(1)
  })
})

describe('preapprovedNames (spec 070 T027)', () => {
  it('reads one per line or comma-separated, trimmed and deduplicated', () => {
    expect(preapprovedNames(' web-1\nweb-2, web-3 ,\n\nweb-1 ')).toEqual({ names: ['web-1', 'web-2', 'web-3'], invalid: [], repeated: ['web-1'] })
  })

  it('keeps invalid names out and lists them', () => {
    expect(preapprovedNames('ok-1, -nope, bad name')).toEqual({ names: ['ok-1'], invalid: ['-nope', 'bad name'], repeated: [] })
  })

  it('reads nothing from blank text', () => {
    expect(preapprovedNames('  \n , ')).toEqual({ names: [], invalid: [], repeated: [] })
  })
})

describe('clampHours (spec 070)', () => {
  it('keeps a lifetime within 1 to 168 hours, 24 when unreadable', () => {
    expect(clampHours(0)).toBe(1)
    expect(clampHours(500)).toBe(168)
    expect(clampHours(12.6)).toBe(13)
    expect(clampHours(Number.NaN)).toBe(24)
  })
})

describe('tokenState (spec 070 T027)', () => {
  const name = (over: Partial<PreapprovedName>): PreapprovedName => ({
    name: 'web-1',
    profiles: ['base'],
    state: 'waiting',
    claimed_at: null,
    fingerprint: null,
    source: null,
    host: null,
    dropped: [],
    ...over,
  })
  const info = (over: Partial<PreapprovedTokenInfo>): PreapprovedTokenInfo => ({
    jti: 'p-1',
    workspace: 'ws1',
    created_by: 'Ana',
    created_at: '2026-11-19T08:00:00Z',
    expires_at: '2026-11-20T08:00:00Z',
    retired_at: null,
    auto_converge: true,
    state: 'active',
    names: [name({ state: 'claimed', claimed_at: '2026-11-19T09:00:00Z' }), name({ name: 'web-2' })],
    ...over,
  })
  const NOW = Date.parse('2026-11-19T12:00:00Z')

  it('counts claimed names', () => {
    expect(tokenState(info({}), NOW)).toEqual({ state: 'active', claimed: 1, total: 2, usable: true, text: '1 of 2 names claimed' })
  })

  it('treats an active token past its expiry as expired', () => {
    expect(tokenState(info({ expires_at: '2026-11-19T11:00:00Z' }), NOW)).toMatchObject({ state: 'expired', usable: false })
  })

  it('keeps what the server says for retired and spent tokens', () => {
    expect(tokenState(info({ state: 'retired', retired_at: '2026-11-19T10:00:00Z' }), NOW)).toMatchObject({ state: 'retired', usable: false })
    expect(tokenState(info({ state: 'spent' }), NOW)).toMatchObject({ state: 'spent', usable: false })
  })
})

describe('missText (spec 070)', () => {
  it('says why a pre-approved join became a request', () => {
    expect(missText('not_listed')).toBe('Not on the pre-approved list')
    expect(missText('claimed')).toBe('Name already claimed by another key')
    expect(missText(null)).toBeNull()
  })
})
