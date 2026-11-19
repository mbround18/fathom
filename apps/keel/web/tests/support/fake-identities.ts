/**
 * Linked sign-in identities on the fake backend (spec 069): the person's methods, adding and
 * removing one, and an owner merging two users. It installs itself with `backend.on(...)` and
 * chains `Confirm`, so fake-backend.ts stays untouched, and it works with ./fake-governance.ts for
 * the user list a merge changes.
 *
 * As contracts/protocol.md says the server does:
 *
 * - `ListIdentities` answers `Identities` with `items`.
 * - `PreviewIdentityLink` is refused `no_passkey` when `me` has no passkey, else previews with
 *   `step_up`; `Confirm` answers `Confirmed` then `IdentityLinkReady { url: linkUrl }`.
 * - `PreviewIdentityRemove` is refused `not_found` for an unknown id and `last_method` for the
 *   only one; `Confirm` answers `Confirmed` then `Identities`.
 * - `PreviewUserMerge` is refused `owner_only` unless `me` is an owner, and `self_merge`; its
 *   preview lists what moves; `Confirm` moves B's providers to A, takes the higher role, and marks B
 *   merged and disabled. `confirmError` scripts an `OpError` on Confirm (`changed_since_preview`).
 *
 * `deny` scripts a preview refusal, as `Denied { action, reason }`.
 */
import type { Event, IdentityInfo, InstanceRole, Provider, UserInfo } from '../../src/protocol/wire'
import type { CmdType, FakeBackend } from './fake-backend'
import { cmdName, type FakeGovernance } from './fake-governance'

const EXPIRES = '2026-10-27T12:15:00Z'
const LABEL: Record<Provider, string> = { github: 'GitHub', discord: 'Discord', oidc: 'OIDC' }
const RANK: Record<InstanceRole, number> = { user: 0, admin: 1, owner: 2 }

export const methods = {
  github: (over: Partial<IdentityInfo> = {}): IdentityInfo => ({
    id: 'ident-github',
    provider: 'github',
    account_name: 'ada-l',
    email: 'ada@example.com',
    linked_at: '2026-09-01T08:00:00Z',
    last_used_at: '2026-10-27T11:00:00Z',
    sets_role: false,
    current: true,
    ...over,
  }),
  discord: (over: Partial<IdentityInfo> = {}): IdentityInfo => ({
    id: 'ident-discord',
    provider: 'discord',
    account_name: 'ada#1815',
    email: null,
    linked_at: '2026-10-01T08:00:00Z',
    last_used_at: null,
    sets_role: false,
    current: false,
    ...over,
  }),
  oidc: (over: Partial<IdentityInfo> = {}): IdentityInfo => ({
    id: 'ident-oidc',
    provider: 'oidc',
    account_name: 'ada@corp.example',
    email: 'ada@corp.example',
    linked_at: '2026-08-01T08:00:00Z',
    last_used_at: '2026-10-20T09:00:00Z',
    sets_role: true,
    current: false,
    ...over,
  }),
}

type Apply = () => Event[]

export class FakeIdentities {
  items: IdentityInfo[] = [methods.github()]
  /** Where a confirmed link sends the browser. */
  linkUrl = '/auth/link/fake-ticket'
  readonly deny = new Map<CmdType, string>()
  /** Answers the next merge `Confirm` with this `OpError` instead of merging. */
  confirmError: { code: string; message: string } | null = null

  private readonly previews = new Map<string, Apply>()
  private seq = 0
  private readonly gov: FakeGovernance | null

  constructor(gov: FakeGovernance | null = null) {
    this.gov = gov
  }

  install(backend: FakeBackend): this {
    backend.on('ListIdentities', () => this.refused('ListIdentities') ?? [this.list()])

    backend.on('PreviewIdentityLink', (cmd) => {
      const refused = this.refused('PreviewIdentityLink')
      if (refused) return refused
      if (!backend.me?.verification.enrolled) return this.denied('PreviewIdentityLink', 'no_passkey')
      const label = LABEL[cmd.data.provider]
      return this.preview('identity_link', `Add a ${label} sign-in method`, [`You will be sent to ${label} to sign in.`], () => [
        { type: 'IdentityLinkReady', data: { url: this.linkUrl } },
      ])
    })

    backend.on('PreviewIdentityRemove', (cmd) => {
      const refused = this.refused('PreviewIdentityRemove')
      if (refused) return refused
      const target = this.items.find((i) => i.id === cmd.data.identity)
      if (!target) return this.denied('PreviewIdentityRemove', 'not_found')
      if (this.items.length < 2) return this.denied('PreviewIdentityRemove', 'last_method')
      const what = `${LABEL[target.provider]} ${target.account_name}`
      return this.preview('identity_remove', `Remove the sign-in method ${what}`, [what], () => {
        this.items = this.items.filter((i) => i.id !== target.id)
        return [this.list()]
      })
    })

    backend.on('PreviewUserMerge', (cmd) => {
      const refused = this.refused('PreviewUserMerge')
      if (refused) return refused
      if (backend.me?.instance_role !== 'owner') return this.denied('PreviewUserMerge', 'owner_only')
      const { keep, merge } = cmd.data
      if (keep === merge) return this.denied('PreviewUserMerge', 'self_merge')
      const users = this.gov?.users ?? []
      const a = users.find((u) => u.id === keep)
      const b = users.find((u) => u.id === merge)
      if (!a || !b) return this.denied('PreviewUserMerge', 'not_found')
      if (b.merged_into) return this.denied('PreviewUserMerge', 'already_merged')
      if (a.disabled) return this.denied('PreviewUserMerge', 'keep_not_active')
      const role = RANK[b.instance_role] > RANK[a.instance_role] ? b.instance_role : a.instance_role
      const affected = [
        ...b.sign_in.map((p) => `Sign-in method: ${LABEL[p]}`),
        `Role: ${a.instance_role} → ${role}`,
      ]
      return this.preview('user_merge', `Merge ${b.display_name} into ${a.display_name}`, affected, () => this.merge(a, b, role))
    })

    backend.chain('Confirm', (cmd) => {
      const apply = this.previews.get(cmd.data.preview_id)
      if (!apply) return undefined
      this.previews.delete(cmd.data.preview_id)
      if (this.confirmError) {
        const data = this.confirmError
        this.confirmError = null
        return [{ type: 'OpError', data }]
      }
      return [{ type: 'Confirmed', data: { preview_id: cmd.data.preview_id } }, ...apply()]
    })
    return this
  }

  private merge(a: UserInfo, b: UserInfo, role: InstanceRole): Event[] {
    a.sign_in = [...a.sign_in, ...b.sign_in].sort()
    a.instance_role = role
    b.disabled = true
    b.sign_in = []
    b.merged_into = { id: a.id, display_name: a.display_name }
    return []
  }

  private list(): Event {
    return { type: 'Identities', data: { items: this.items } }
  }

  private preview(action: string, summary: string, affected: string[], apply: Apply): Event[] {
    const preview_id = `ident-preview-${String(++this.seq)}`
    this.previews.set(preview_id, apply)
    return [{ type: 'Preview', data: { preview_id, action, summary, affected, step_up: true, expires_at: EXPIRES } }]
  }

  private denied(type: CmdType, reason: string): Event[] {
    return [{ type: 'Denied', data: { action: cmdName(type), reason } }]
  }

  private refused(type: CmdType): Event[] | undefined {
    const reason = this.deny.get(type)
    return reason === undefined ? undefined : this.denied(type, reason)
  }
}

/** Installs identities on `backend` (with `gov` for merges) and returns it to script. */
export function identities(backend: FakeBackend, gov: FakeGovernance | null = null, setup?: (f: FakeIdentities) => void): FakeIdentities {
  const f = new FakeIdentities(gov)
  setup?.(f)
  return f.install(backend)
}
