/**
 * The audit log's sentences (features/audit/sentences.ts): one per kind the server records,
 * links only to what still exists, and refusals that say so.
 */
import { describe as group, expect, it } from 'vitest'

import { actorOf, describe, inWorkspace, KIND_OPTIONS, plain, SENTENCES } from '@/features/audit/sentences'
import { AUDIT_KINDS } from '@/protocol/generated/constants'
import type { AuditEntryInfo } from '@/protocol/wire'

const WS = 'ws-1'
const slugOf = (id: string) => (id === WS ? 'web' : null)

function entry(over: Partial<AuditEntryInfo> = {}): AuditEntryInfo {
  return {
    seq: 1,
    id: 'e-1',
    at: '2026-11-20T10:00:00Z',
    actor: 'user:u-1',
    actor_name: 'Ada',
    action: 'sign_in',
    workspace: WS,
    workspace_name: 'Web',
    target: {},
    decision: 'allowed',
    reason: null,
    context: {},
    names: {},
    ...over,
  }
}

group('every kind', () => {
  it('has a sentence, and nothing else does', () => {
    // A kind the server adds (keel_protocol::AUDIT_KINDS) and this file misses fails here.
    const missing = AUDIT_KINDS.filter((k) => !Object.hasOwn(SENTENCES, k))
    expect(missing).toEqual([])
    const stale = Object.keys(SENTENCES).filter((k) => !(AUDIT_KINDS as readonly string[]).includes(k))
    expect(stale).toEqual([])
  })

  it.each(AUDIT_KINDS)('%s reads as a sentence with or without names', (kind) => {
    for (const e of [
      entry({ action: kind }),
      entry({
        action: kind,
        target: { host: 'h-1', run: 'r-1', binding: 'b-1', name: 'x' },
        names: { host: 'web-1', run: 'deploy', binding: 'git@x @ main' },
      }),
    ]) {
      const text = plain(describe(e, slugOf))
      expect(text).toMatch(/^Ada \S/)
      expect(text).not.toMatch(/undefined|null|\[object/)
      expect(text).not.toMatch(/ {2}|\s$/)
    }
  })

  it('offers each kind once in the filter, by its words', () => {
    expect(KIND_OPTIONS).toHaveLength(AUDIT_KINDS.length)
    expect(KIND_OPTIONS.find((o) => o.value === 'host.zone_set')?.label).toBe('host zone set')
  })
})

group('links', () => {
  it('links a host, run and binding still there, in their workspace', () => {
    const host = describe(
      entry({ action: 'host_revoked', target: { host: 'h-1' }, names: { host: 'web-1' } }),
      slugOf,
    )
    expect(host).toContainEqual({ text: 'web-1', to: '/hosts?host=h-1&ws=web' })
    const run = describe(entry({ action: 'run_approved', target: { run: 'r-1' }, names: { run: 'deploy' } }), slugOf)
    expect(run).toContainEqual({ text: 'deploy', to: '/runs/r-1?ws=web' })
    const binding = describe(
      entry({ action: 'binding_created', target: { binding: 'b-1' }, names: { binding: 'repo @ main' } }),
      slugOf,
    )
    expect(binding).toContainEqual({ text: 'repo @ main', to: '/bindings?binding=b-1&ws=web' })
  })

  it('names but does not link what is gone, or a workspace the viewer lacks', () => {
    const gone = describe(entry({ action: 'host_revoked', target: { host: 'h-1' } }), slugOf)
    expect(plain(gone)).toBe('Ada revoked a host')
    expect(gone.some((p) => p.to)).toBe(false)
    const elsewhere = describe(
      entry({ action: 'host_revoked', workspace: 'ws-2', target: { host: 'h-1' }, names: { host: 'db-1' } }),
      slugOf,
    )
    expect(elsewhere).toContainEqual({ text: 'db-1' })
  })

  it('links a workspace to its own audit log', () => {
    const parts = describe(entry({ action: 'workspace_create', target: { slug: 'web', name: 'Web' } }), slugOf)
    expect(plain(parts)).toBe('Ada created the workspace Web')
    expect(parts).toContainEqual({ text: 'Web', to: '/audit?ws=web' })
  })

  it('keeps a query when adding the workspace', () => {
    expect(inWorkspace('/audit', 'a b')).toBe('/audit?ws=a%20b')
    expect(inWorkspace('/hosts?host=1', 'web')).toBe('/hosts?host=1&ws=web')
  })
})

group('actors', () => {
  it('names users, hosts, receivers and Keel', () => {
    expect(actorOf(entry({ actor: 'user:u', actor_name: null }), slugOf).text).toBe('A removed user')
    expect(actorOf(entry({ actor: 'host:h-9', actor_name: 'web-9' }), slugOf)).toEqual({
      text: 'The host web-9',
      to: '/hosts?host=h-9&ws=web',
    })
    expect(actorOf(entry({ actor: 'receiver:r', actor_name: 'gh' }), slugOf).text).toBe('The receiver gh')
    expect(actorOf(entry({ actor: 'system' }), slugOf).text).toBe('Keel')
    expect(actorOf(entry({ actor: 'system:enroll' }), slugOf).text).toBe('Keel, on enrollment,')
  })
})

group('bulk enrollment (spec 070 T040)', () => {
  it('a batch accept counts what it accepted and skipped', () => {
    const e = entry({
      action: 'join_batch_accepted',
      target: { workspace: WS },
      context: { accepted: ['a', 'b', 'c'], skipped: [{ request: 'd', reason: 'not_pending' }] },
    })
    expect(plain(describe(e, slugOf))).toBe('Ada accepted 3 join requests at once, skipping 1')
  })

  it('a pre-approved token issued and retired', () => {
    const issued = entry({ action: 'join_preapproved_token_issued', context: { names: ['web-1', 'web-2'] } })
    expect(plain(describe(issued, slugOf))).toBe('Ada issued a pre-approved token for 2 hosts')
    const retired = entry({ action: 'join_preapproved_token_retired', context: { unclaimed: ['web-2'] } })
    expect(plain(describe(retired, slugOf))).toBe('Ada retired a pre-approved token with 1 name unclaimed')
    const spent = entry({ action: 'join_preapproved_token_retired', context: { unclaimed: [] } })
    expect(plain(describe(spent, slugOf))).toBe('Ada retired a pre-approved token')
  })

  it('a claim is Keel’s, approved by the token’s issuer', () => {
    const e = entry({
      action: 'join_preapproved_claimed',
      actor: 'system',
      actor_name: null,
      target: { host: 'h-1', join_request: 'j-1' },
      context: { approved_by: 'u-2', inventory_name: 'web-1' },
      names: { host: 'web-1', approved_by: 'Grace' },
    })
    const parts = describe(e, slugOf)
    expect(plain(parts)).toBe('Keel enrolled web-1 with a pre-approved token, approved by Grace')
    expect(parts).toContainEqual({ text: 'web-1', to: '/hosts?host=h-1&ws=web' })
  })
})

group('refusals', () => {
  it('a refused command says what and why', () => {
    const e = entry({ action: 'preview_host_revoke', decision: 'denied', reason: 'no_grant' })
    expect(plain(describe(e, slugOf))).toBe('Ada was refused preview host revoke (no grant)')
  })

  it('a refused sign-in is a refusal, not a sign-in', () => {
    const e = entry({ action: 'sign_in', actor: 'system', decision: 'denied', reason: 'role_not_mapped' })
    expect(plain(describe(e, slugOf))).toBe('Keel refused a sign in (role not mapped)')
  })

  it('a refusal kind keeps its own sentence', () => {
    const e = entry({ action: 'join_refused', actor: 'system', decision: 'denied', reason: 'malformed_token' })
    expect(plain(describe(e, slugOf))).toBe('Keel refused a join attempt (malformed token)')
  })
})
