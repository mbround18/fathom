/**
 * The fake backend's hosts (spec 055 US7, T079).
 *
 * An in-memory model answering the host commands as apps/keel/server/src/hosts.rs does, installed
 * on a `FakeBackend` with `on(...)` so the shared fake stays untouched:
 *
 * - `ListHosts` answers `Hosts`; `GetSshCa` answers `SshCa`.
 * - `PreviewHostEnroll` refuses a profile the workspace lacks (`unknown_profile`) or a name already
 *   enrolled (`host_exists`), else previews; its `Confirm` answers `Confirmed` and
 *   `HostEnrollment` with a fresh token, the snippet and the instructions, once. `instructions`
 *   sets what step 2 renders.
 * - `PreviewHostRevoke` previews with `step_up`; its `Confirm` needs a fresh check (as the shared
 *   fake does), revokes, answers `Confirmed` and `Host`, and pushes `HostState`.
 * - `connect(name)` stands in for the runner running the base profile with the token: the host is
 *   enrolled and pushed online, as `HostState` (the list has not seen it, so it re-lists).
 * - `ListHosts` honours `changed_outside` and `drift` (073); `GetHost` answers `Host` with the host's reported runs
 *   outside Keel. `reportOutside(name)` and `approveBaseline(name)` set and clear the flag as the
 *   server does, pushing `HostChangedOutside` (058 A2).
 */
import type {
  Cmd,
  Event,
  HostDetail,
  HostInfo,
  JoinBatchProblem,
  JoinRequestInfo,
  JoinRowProblem,
  OutsideRunInfo,
  PreapprovedName,
  PreapprovedTokenInfo,
} from '../../src/protocol/wire'
import type { FakeBackend } from './fake-backend'
import { HOST_068, HOST_070, JOIN_070 } from './defaults'
import { NOW, WORKSPACE } from './fake-repos'

const EXPIRES = '2026-10-27T12:15:00Z'
export const HOST_CA_FP = 'SHA256:hostcafingerprint0000000000000000000000000'
export const CERT_AUTHORITY = '@cert-authority * ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostCa keel-host-ca'

export function hostInfo(over: Partial<HostInfo> = {}): HostInfo {
  return {
    id: 'host-0001',
    workspace: WORKSPACE,
    inventory_name: 'web-1',
    state: 'offline',
    profiles: ['base'],
    allowed_profiles: ['base'],
    require_signed: false,
    runner_version: null,
    ansible_version: null,
    enrolled_at: NOW,
    last_seen_at: null,
    revoked_at: null,
    changed_outside: false,
    age_recipient: null,
    inventory_status: 'unknown',
    zone: null,
    reach: { kind: 'disconnected' },
    ...HOST_068,
    ...HOST_070,
    ...over,
    // An online host is connected unless the test says how it is reached.
    ...(over.reach === undefined && over.state === 'online' ? ({ reach: { kind: 'connected', path: { kind: 'direct' } } } as const) : {}),
  }
}

type Pending =
  | { kind: 'enroll'; inventory_name: string; profiles: string[] }
  | { kind: 'revoke'; host: string }

export class FakeHosts {
  hosts: HostInfo[] = []
  /** Profiles the workspace declares. */
  profiles = ['base', 'web']
  /** Every token minted, in order (what the hosts would be handed). */
  readonly tokens: { inventory_name: string; profiles: string[]; token: string }[] = []
  /** The admin's instructions `HostEnrollment` carries (Markdown). */
  instructions = ''
  private readonly pending = new Map<string, Pending>()
  /** Runs outside Keel each host reported, newest first. */
  private readonly outside = new Map<string, OutsideRunInfo[]>()
  private seq = 0

  private readonly backend: FakeBackend

  constructor(backend: FakeBackend) {
    this.backend = backend
    for (const type of ['ListHosts', 'GetHost', 'GetSshCa', 'PreviewHostEnroll', 'PreviewHostRevoke'] as const) {
      backend.on(type, (cmd) => this.respond(cmd))
    }
    // Chained: a preview this fake did not make falls through to the next fake.
    backend.chain('Confirm', (cmd) => this.respond(cmd))
  }

  /**
   * The runner enrolled with the token minted for `name` and connected. A token minted elsewhere
   * (Add host, through the catalog fake) names its `workspace`; the default is `WORKSPACE`.
   */
  connect(name: string, workspace?: string): HostInfo {
    const minted = this.tokens.find((t) => t.inventory_name === name)
    const host = hostInfo({
      id: `host-${String(++this.seq).padStart(4, '0')}`,
      ...(workspace === undefined ? {} : { workspace }),
      inventory_name: name,
      profiles: minted?.profiles ?? ['base'],
      allowed_profiles: minted?.profiles ?? ['base'],
      state: 'online',
      runner_version: '0.1.0+13aab2b1',
      ansible_version: '2.21.4',
      last_seen_at: NOW,
    })
    this.hosts = [...this.hosts, host]
    this.backend.push({ type: 'HostState', data: { host: host.id, state: 'online' } })
    return host
  }

  /**
   * The runner of `name` reported a run outside Keel (058 A2): stored, newest first, and, unless
   * it was a `--check` run, the host is flagged and `HostChangedOutside` pushed.
   */
  reportOutside(name: string, run: Partial<OutsideRunInfo> = {}): void {
    const host = this.byName(name)
    const entry: OutsideRunInfo = {
      at: NOW,
      user: 'root',
      playbook: 'playbooks/debian.yaml',
      commit: null,
      dirty: true,
      check: false,
      received_at: NOW,
      ...run,
    }
    this.outside.set(host.id, [entry, ...(this.outside.get(host.id) ?? [])])
    if (!entry.check && !host.changed_outside) this.flag(host.id, true)
  }

  /** A baseline approval covering `name`: the flag is cleared and `HostChangedOutside` pushed. */
  approveBaseline(name: string): void {
    const host = this.byName(name)
    if (host.changed_outside) this.flag(host.id, false)
  }

  private byName(name: string): HostInfo {
    const host = this.hosts.find((h) => h.inventory_name === name)
    if (!host) throw new Error(`no host ${name}`)
    return host
  }

  private flag(id: string, on: boolean): void {
    this.hosts = this.hosts.map((h) => (h.id === id ? { ...h, changed_outside: on } : h))
    this.backend.push({ type: 'HostChangedOutside', data: { host: id } })
  }

  private detail(host: HostInfo): HostDetail {
    return {
      host,
      python_version: null,
      override_quorum: null,
      ledger_head: null,
      certs: [],
      outside_runs: this.outside.get(host.id) ?? [],
      preapproved_by: host.preapproved_by,
    }
  }

  private respond(cmd: Cmd): Event[] | undefined {
    switch (cmd.type) {
      case 'ListHosts': {
        const { workspace, changed_outside, drift } = cmd.data
        const items = this.hosts.filter(
          (h) =>
            h.workspace === workspace &&
            ((changed_outside ?? null) === null || h.changed_outside === changed_outside) &&
            ((drift ?? null) === null || (h.drift?.drifted ?? false) === drift),
        )
        return [{ type: 'Hosts', data: { items } }]
      }
      case 'GetHost': {
        const host = this.hosts.find((h) => h.id === cmd.data.host)
        if (!host) return [{ type: 'OpError', data: { code: 'not_found', message: 'No such host.' } }]
        return [{ type: 'Host', data: this.detail(host) }]
      }
      case 'GetSshCa':
        return [
          {
            type: 'SshCa',
            data: {
              cas: [
                {
                  id: 'ca-host',
                  kind: 'host',
                  state: 'active',
                  fingerprint: HOST_CA_FP,
                  public_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostCa keel-host-ca',
                  not_after: null,
                  created_at: NOW,
                },
              ],
              cert_authority: CERT_AUTHORITY,
            },
          },
        ]
      case 'PreviewHostEnroll': {
        const { inventory_name, profiles } = cmd.data
        const missing = profiles.find((p) => !this.profiles.includes(p))
        if (missing !== undefined) {
          return [{ type: 'OpError', data: { code: 'unknown_profile', message: `The workspace has no profile ${missing}.` } }]
        }
        if (this.hosts.some((h) => h.inventory_name === inventory_name)) {
          return [
            {
              type: 'OpError',
              data: { code: 'host_exists', message: `A host named ${inventory_name} is already enrolled in this workspace.` },
            },
          ]
        }
        const preview_id = `host-preview-${String(++this.seq)}`
        this.pending.set(preview_id, { kind: 'enroll', inventory_name, profiles })
        return [
          {
            type: 'Preview',
            data: {
              preview_id,
              action: 'preview_host_enroll',
              summary: `Create a one-time enrolment token for ${inventory_name} with profiles ${profiles.join(', ')}.`,
              affected: [inventory_name],
              step_up: false,
              expires_at: EXPIRES,
            },
          },
        ]
      }
      case 'PreviewHostRevoke': {
        const host = this.hosts.find((h) => h.id === cmd.data.host)
        if (!host) return [{ type: 'OpError', data: { code: 'not_found', message: 'No such host.' } }]
        const preview_id = `host-preview-${String(++this.seq)}`
        this.pending.set(preview_id, { kind: 'revoke', host: host.id })
        return [
          {
            type: 'Preview',
            data: {
              preview_id,
              action: 'preview_host_revoke',
              summary: `Revoke ${host.inventory_name}: its certificates go on the revocation list and its session closes.`,
              affected: [host.inventory_name],
              step_up: true,
              expires_at: EXPIRES,
            },
          },
        ]
      }
      case 'Confirm': {
        const { preview_id, step_up } = cmd.data
        const p = this.pending.get(preview_id)
        if (p === undefined) return undefined
        this.pending.delete(preview_id)
        if (p.kind === 'enroll') {
          const token = `keel-enroll-v1.${String(this.seq).padStart(64, '0')}.${HOST_CA_FP}`
          this.tokens.push({ inventory_name: p.inventory_name, profiles: p.profiles, token })
          return [
            { type: 'Confirmed', data: { preview_id } },
            {
              type: 'HostEnrollment',
              data: {
                id: `enroll-${String(this.seq)}`,
                workspace: WORKSPACE,
                inventory_name: p.inventory_name,
                profiles: p.profiles,
                // Fifteen minutes from now, as the server mints it, so the countdown runs.
                expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
                token,
                snippet: `read -rs KEEL_TOKEN; export KEEL_TOKEN  # paste: ${token}\nmake keel-node`,
                instructions: this.instructions,
                instructions_unavailable: false,
              },
            },
          ]
        }
        if (!step_up && !this.backend.me?.verification.verified) {
          return [{ type: 'OpError', data: { code: 'step_up_required', message: 'Confirm it’s you with a passkey first.' } }]
        }
        let revoked: HostInfo | undefined
        this.hosts = this.hosts.map((h) => {
          if (h.id !== p.host) return h
          revoked = { ...h, state: 'revoked', revoked_at: NOW }
          return revoked
        })
        if (!revoked) return [{ type: 'OpError', data: { code: 'not_found', message: 'No such host.' } }]
        this.backend.push({ type: 'HostState', data: { host: revoked.id, state: 'revoked' } })
        return [
          { type: 'Confirmed', data: { preview_id } },
          {
            type: 'Host',
            data: this.detail(revoked),
          },
        ]
      }
      default:
        return undefined
    }
  }
}

// --- Spec 070: join requests, bulk accept and pre-approved tokens ------------------------------

export const JOIN_FP = 'SHA256:q0nJ8m1h2pY9cX3s4dV6tW7uZ0aB1eF2gH3iJ4kL5mN'

/** A pending join request from an ordinary token. */
export function joinRequest(over: Partial<JoinRequestInfo> = {}): JoinRequestInfo {
  return {
    id: 'jr-1',
    workspace: WORKSPACE,
    fingerprint: JOIN_FP,
    inventory_name: 'edge-01',
    allowed_profiles: ['base', 'web'],
    suggested_profiles: ['web'],
    require_signed: true,
    hostname: 'edge-01.lan',
    os: 'Debian GNU/Linux 13 (trixie)',
    arch: 'x86_64',
    runner_version: '0.1.0',
    source: '192.0.2.10',
    state: 'pending',
    reason: null,
    comment: null,
    jti: 'jti-1',
    first_seen_at: '2026-11-17T09:00:00Z',
    last_seen_at: '2026-11-17T09:30:00Z',
    decided_by: null,
    decided_at: null,
    host: null,
    ...JOIN_070,
    ...over,
  }
}

export function preName(over: Partial<PreapprovedName> = {}): PreapprovedName {
  return {
    name: 'web-1',
    profiles: ['base'],
    state: 'waiting',
    claimed_at: null,
    fingerprint: null,
    source: null,
    host: null,
    dropped: [],
    ...over,
  }
}

/** The sentence the server's pre-approve preview summary carries (contracts/protocol.md). */
export const RISK =
  'Anyone holding this token can enrol a machine under a listed name before the real host does, and no one checks its key first.'

type BatchRowWire = { request: string; inventory_name: string; profiles: string[] }

type JoinPending =
  | { kind: 'batch'; rows: BatchRowWire[]; skip_failing: boolean }
  | { kind: 'preapprove'; hours: number; names: { name: string; profiles: string[] }[]; auto_converge: boolean }
  | { kind: 'retire'; jti: string }

/**
 * The join side of the hosts fake (spec 070 T017 T028), answering as apps/keel/server does, on
 * top of a `FakeHosts` whose host list it shares:
 *
 * - `ListJoinRequests` filters `requests` by state.
 * - `PreviewJoinAcceptBatch` checks every row (`not_found`, `not_pending`, `name_taken`,
 *   `name_repeated`, `profile_not_allowed`; 0 or more than 100 rows is `batch_too_large`). With a
 *   problem and `skip_failing` false it answers `JoinBatchProblems`; otherwise a `Preview` with
 *   `step_up`. Its `Confirm` needs step-up, re-checks (`decideBefore` decides a request in between,
 *   as a racing single accept would), accepts the rest as hosts, pushes `JoinRequestDecided` for
 *   each and answers `Confirmed` then `JoinBatchAccepted`, or `JoinBatchProblems` when a re-check
 *   fails and `skip_failing` is false.
 * - `SuggestJoinProfiles` answers from `suggestions`.
 * - `PreviewJoinTokenPreapprove` refuses `bad_lifetime`, `batch_too_large`, `name_is_host`,
 *   `name_repeated` and `preapproved_limit`, else previews with `step_up` and the risk sentence;
 *   its `Confirm` answers `PreapprovedTokenSecret` once and pushes `PreapprovedTokenChanged`.
 * - `ListPreapprovedTokens` leaves retired tokens out unless asked; `PreviewPreapprovedTokenRetire`
 *   previews with `step_up` and its `Confirm` answers `PreapprovedTokens`.
 */
export class FakeJoin {
  requests: JoinRequestInfo[] = []
  tokens: PreapprovedTokenInfo[] = []
  /** The repository's group suggestion per inventory name. */
  suggestions: Record<string, string[]> = {}
  /** Every pre-approved token minted, in order. */
  readonly secrets: string[] = []
  /** A request decided between a batch's preview and its confirm. */
  decideBefore: string | null = null
  private readonly pending = new Map<string, JoinPending>()
  private seq = 0
  private readonly backend: FakeBackend
  private readonly hosts: FakeHosts

  constructor(backend: FakeBackend, hosts: FakeHosts) {
    this.backend = backend
    this.hosts = hosts
    for (const type of [
      'ListJoinRequests',
      'PreviewJoinAcceptBatch',
      'SuggestJoinProfiles',
      'PreviewJoinTokenPreapprove',
      'ListPreapprovedTokens',
      'PreviewPreapprovedTokenRetire',
    ] as const) {
      backend.on(type, (cmd) => this.respond(cmd))
    }
    backend.chain('Confirm', (cmd) => this.respond(cmd))
  }

  /** A token for `web-1` (claimed, with a dropped profile) and `web-2` (waiting), by Ana. */
  seedToken(over: Partial<PreapprovedTokenInfo> = {}): PreapprovedTokenInfo {
    const token: PreapprovedTokenInfo = {
      jti: 'pre-1',
      workspace: WORKSPACE,
      created_by: 'Ana',
      created_at: '2026-11-19T08:00:00Z',
      expires_at: '2099-01-01T00:00:00Z',
      retired_at: null,
      auto_converge: true,
      state: 'active',
      names: [
        preName({
          name: 'web-1',
          profiles: ['base', 'web', 'db'],
          state: 'claimed',
          claimed_at: '2026-11-19T09:00:00Z',
          fingerprint: 'SHA256:claimedweb1key000000000000000000000000000',
          source: '192.0.2.21',
          host: 'host-pre-1',
          dropped: ['db'],
        }),
        preName({ name: 'web-2', profiles: ['base', 'web'] }),
      ],
      ...over,
    }
    this.tokens = [...this.tokens.filter((t) => t.jti !== token.jti), token]
    return token
  }

  private problems(rows: BatchRowWire[]): JoinBatchProblem[] {
    const taken = new Set(this.hosts.hosts.map((h) => h.inventory_name))
    const count = new Map<string, number>()
    for (const r of rows) count.set(r.inventory_name, (count.get(r.inventory_name) ?? 0) + 1)
    const out: JoinBatchProblem[] = []
    for (const r of rows) {
      const req = this.requests.find((q) => q.id === r.request)
      let problem: JoinRowProblem | null = null
      if (!req) problem = 'not_found'
      else if (req.state !== 'pending') problem = 'not_pending'
      else if (taken.has(r.inventory_name)) problem = 'name_taken'
      else if ((count.get(r.inventory_name) ?? 0) > 1) problem = 'name_repeated'
      else if (r.profiles.some((p) => !req.allowed_profiles.includes(p))) problem = 'profile_not_allowed'
      if (problem) out.push({ request: r.request, inventory_name: r.inventory_name, problem })
    }
    return out
  }

  private preview(action: string, summary: string, affected: string[], pending: JoinPending): Event[] {
    const preview_id = `join-preview-${String(++this.seq)}`
    this.pending.set(preview_id, pending)
    return [{ type: 'Preview', data: { preview_id, action, summary, affected, step_up: true, expires_at: EXPIRES } }]
  }

  private refuse(code: string, message: string): Event[] {
    return [{ type: 'OpError', data: { code, message } }]
  }

  private respond(cmd: Cmd): Event[] | undefined {
    switch (cmd.type) {
      case 'ListJoinRequests': {
        const { state } = cmd.data
        return [{ type: 'JoinRequests', data: { items: this.requests.filter((r) => state === null || r.state === state) } }]
      }
      case 'SuggestJoinProfiles':
        return [
          {
            type: 'JoinProfileSuggestions',
            data: {
              suggestions: cmd.data.names
                .filter((n) => this.suggestions[n] !== undefined)
                .map((name) => ({ name, profiles: this.suggestions[name] ?? [] })),
            },
          },
        ]
      case 'PreviewJoinAcceptBatch': {
        const { rows, skip_failing } = cmd.data
        if (rows.length === 0 || rows.length > 100) return this.refuse('batch_too_large', 'A batch takes 1 to 100 requests.')
        const problems = this.problems(rows)
        if (problems.length > 0 && !skip_failing) return [{ type: 'JoinBatchProblems', data: { rows: problems } }]
        const skipped = new Set(problems.map((p) => p.request))
        const ok = rows.filter((r) => !skipped.has(r.request))
        return this.preview(
          'join_batch_accept',
          `Accept ${String(ok.length)} hosts into Ops${skipped.size > 0 ? `, skipping ${String(skipped.size)}` : ''}.`,
          [
            ...ok.map((r) => `${r.inventory_name}: ${r.profiles.join(', ')}`),
            ...problems.map((p) => `skip ${p.inventory_name}: ${p.problem}`),
          ],
          { kind: 'batch', rows, skip_failing },
        )
      }
      case 'PreviewJoinTokenPreapprove': {
        const { expires_in_hours, names } = cmd.data
        if (expires_in_hours < 1 || expires_in_hours > 168) return this.refuse('bad_lifetime', 'A pre-approved token lasts 1 to 168 hours.')
        if (names.length === 0 || names.length > 100) return this.refuse('batch_too_large', 'A pre-approved token names 1 to 100 hosts.')
        const host = names.find((n) => this.hosts.hosts.some((h) => h.inventory_name === n.name))
        if (host) return this.refuse('name_is_host', `${host.name} is already a host.`)
        const seen = new Set<string>()
        for (const n of names) {
          if (seen.has(n.name)) return this.refuse('name_repeated', `${n.name} is listed twice.`)
          seen.add(n.name)
        }
        if (this.tokens.filter((t) => t.state === 'active').length >= 5) {
          return this.refuse('preapproved_limit', 'This workspace already has 5 pre-approved tokens.')
        }
        return this.preview(
          'join_preapproved_token_issue',
          `Issue a pre-approved join token for ${String(names.length)} hosts, valid ${String(expires_in_hours)} hours. ${RISK}`,
          names.map((n) => `${n.name}: ${n.profiles.join(', ')}`),
          { kind: 'preapprove', hours: expires_in_hours, names, auto_converge: cmd.data.auto_converge ?? true },
        )
      }
      case 'ListPreapprovedTokens': {
        const all = cmd.data.include_retired === true
        return [{ type: 'PreapprovedTokens', data: { tokens: this.tokens.filter((t) => all || t.state !== 'retired') } }]
      }
      case 'PreviewPreapprovedTokenRetire': {
        const token = this.tokens.find((t) => t.jti === cmd.data.jti)
        if (!token) return this.refuse('not_found', 'No such token.')
        const waiting = token.names.filter((n) => n.state === 'waiting').map((n) => n.name)
        return this.preview(
          'join_preapproved_token_retire',
          `Retire the pre-approved token. ${String(waiting.length)} unclaimed names can no longer join.`,
          waiting,
          { kind: 'retire', jti: token.jti },
        )
      }
      case 'Confirm': {
        const { preview_id, step_up } = cmd.data
        const p = this.pending.get(preview_id)
        if (p === undefined) return undefined
        if (!step_up && !this.backend.me?.verification.verified) {
          return this.refuse('step_up_required', 'Confirm it’s you with a passkey first.')
        }
        this.pending.delete(preview_id)
        if (p.kind === 'batch') return this.acceptBatch(preview_id, p)
        if (p.kind === 'preapprove') return this.mint(preview_id, p)
        return this.retire(preview_id, p.jti)
      }
      default:
        return undefined
    }
  }

  private acceptBatch(preview_id: string, p: Extract<JoinPending, { kind: 'batch' }>): Event[] {
    if (this.decideBefore !== null) {
      const id = this.decideBefore
      this.decideBefore = null
      this.requests = this.requests.map((r) => (r.id === id ? { ...r, state: 'rejected', reason: 'rejected' } : r))
    }
    const problems = this.problems(p.rows)
    if (problems.length > 0 && !p.skip_failing) return [{ type: 'JoinBatchProblems', data: { rows: problems } }]
    const skipped = new Set(problems.map((x) => x.request))
    const accepted: JoinRequestInfo[] = []
    for (const row of p.rows) {
      if (skipped.has(row.request)) continue
      const host = hostInfo({ id: `host-b${String(++this.seq)}`, inventory_name: row.inventory_name, profiles: row.profiles })
      this.hosts.hosts = [...this.hosts.hosts, host]
      const done: JoinRequestInfo = {
        ...(this.requests.find((r) => r.id === row.request) ?? joinRequest({ id: row.request })),
        state: 'accepted',
        inventory_name: row.inventory_name,
        host: host.id,
        decided_by: 'Ada Lovelace',
        decided_at: NOW,
      }
      this.requests = this.requests.map((r) => (r.id === row.request ? done : r))
      accepted.push(done)
      this.backend.push({ type: 'JoinRequestDecided', data: { request: done } })
    }
    return [
      { type: 'Confirmed', data: { preview_id } },
      {
        type: 'JoinBatchAccepted',
        data: { batch: `batch-${String(this.seq)}`, accepted, skipped: problems.map((x) => ({ request: x.request, problem: x.problem })) },
      },
    ]
  }

  private mint(preview_id: string, p: Extract<JoinPending, { kind: 'preapprove' }>): Event[] {
    const jti = `pre-${String(++this.seq)}`
    const info: PreapprovedTokenInfo = {
      jti,
      workspace: WORKSPACE,
      created_by: 'Ada Lovelace',
      created_at: NOW,
      expires_at: new Date(Date.now() + p.hours * 3_600_000).toISOString(),
      retired_at: null,
      auto_converge: p.auto_converge,
      state: 'active',
      names: p.names.map((n) => preName({ name: n.name, profiles: n.profiles })),
    }
    const token = `eyJhbGciOiJFZERTQSJ9.eyJqdGkiOiJ${jti}In0.c2lnbmF0dXJl`
    this.secrets.push(token)
    this.tokens = [...this.tokens, info]
    this.backend.push({ type: 'PreapprovedTokenChanged', data: { token: info } })
    return [
      { type: 'Confirmed', data: { preview_id } },
      { type: 'PreapprovedTokenSecret', data: { info, token } },
    ]
  }

  private retire(preview_id: string, jti: string): Event[] {
    this.tokens = this.tokens.map((t) =>
      t.jti === jti
        ? {
            ...t,
            state: 'retired',
            retired_at: NOW,
            names: t.names.map((n) => (n.state === 'waiting' ? { ...n, state: 'retired' } : n)),
          }
        : t,
    )
    const token = this.tokens.find((t) => t.jti === jti)
    if (token) this.backend.push({ type: 'PreapprovedTokenChanged', data: { token } })
    return [
      { type: 'Confirmed', data: { preview_id } },
      { type: 'PreapprovedTokens', data: { tokens: this.tokens.filter((t) => t.state !== 'retired') } },
    ]
  }
}
