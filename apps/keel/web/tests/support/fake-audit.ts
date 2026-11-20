/**
 * The audit log on the fake backend (spec 055 T115), answering `ListAudit` as
 * apps/keel/server/src/audit.rs `list` does:
 *
 * - With a workspace: that workspace's entries, for an instance owner or admin or anyone with a
 *   grant there; otherwise `Denied { action: 'list_audit', reason: 'no_grant' }`.
 * - Without one: every entry, those with no workspace included, for instance owners and admins;
 *   otherwise `Denied` with `instance_admin_only`.
 * - `actions` narrows to those kinds (empty: all); more than 100, or an empty or over-long one, is
 *   `OpError invalid`.
 * - Newest first by `seq`, below `before` when given; `limit` (default 50) clamped to 1..=200, and
 *   `next` is the last returned `seq` when more remain.
 *
 * Scripting: `add(over)` appends an entry with the next `seq` (newest last added); `entries` is
 * the whole log. Nothing reads the clock: `at` counts minutes up from `BASE`.
 */
import type { AuditEntryInfo, Event } from '../../src/protocol/wire'
import type { CmdOf, FakeBackend } from './fake-backend'

const BASE = Date.parse('2026-11-20T09:00:00Z')
const DEFAULT_PAGE = 50
const MAX_PAGE = 200

export class FakeAudit {
  entries: AuditEntryInfo[] = []
  private readonly backend: FakeBackend

  constructor(backend: FakeBackend) {
    this.backend = backend
    backend.on('ListAudit', (cmd) => this.list(cmd))
  }

  /** Appends an entry, newer than every one before it. */
  add(over: Partial<AuditEntryInfo> = {}): AuditEntryInfo {
    const seq = (this.entries.at(-1)?.seq ?? 0) + 1
    const e: AuditEntryInfo = {
      seq,
      id: `audit-${String(seq).padStart(4, '0')}`,
      at: new Date(BASE + seq * 60_000).toISOString(),
      actor: 'user:u-ada',
      actor_name: 'Ada Lovelace',
      action: 'sign_in',
      workspace: null,
      workspace_name: null,
      target: {},
      decision: 'allowed',
      reason: null,
      context: {},
      names: {},
      ...over,
    }
    this.entries.push(e)
    return e
  }

  private list(cmd: CmdOf<'ListAudit'>): Event[] {
    const me = this.backend.me
    if (me === null) return []
    const { workspace, actions, before, limit } = cmd.data
    const admin = me.instance_role === 'owner' || me.instance_role === 'admin'
    if (workspace === null) {
      if (!admin) return [{ type: 'Denied', data: { action: 'list_audit', reason: 'instance_admin_only' } }]
    } else if (!admin && !me.grants.some((g) => g.workspace === workspace)) {
      return [{ type: 'Denied', data: { action: 'list_audit', reason: 'no_grant' } }]
    }
    if (actions.length > 100 || actions.some((a) => a.length === 0 || a.length > 64)) {
      return [{ type: 'OpError', data: { code: 'invalid', message: 'Filter on at most 100 actions, each 1 to 64 characters.' } }]
    }
    const n = Math.min(Math.max(limit ?? DEFAULT_PAGE, 1), MAX_PAGE)
    const all = this.entries
      .filter((e) => workspace === null || e.workspace === workspace)
      .filter((e) => actions.length === 0 || actions.includes(e.action))
      .filter((e) => before === null || e.seq < before)
      .sort((a, b) => b.seq - a.seq)
    const items = all.slice(0, n)
    const next = all.length > n ? (items.at(-1)?.seq ?? null) : null
    return [{ type: 'AuditEntries', data: { workspace, items, next } }]
  }
}
