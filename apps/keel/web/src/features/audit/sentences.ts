/**
 * The audit log in plain sentences (spec 055 T116): who did what, to what. Pure, so it is tested
 * on its own (tests/unit/audit-sentences.test.ts).
 *
 * `SENTENCES` has one entry per kind the server records: `AUDIT_KINDS`, generated from
 * `keel_protocol::AUDIT_KINDS`, which a server test keeps in line with the server's source. A kind
 * added there and not here fails the type check and the unit test.
 *
 * A sentence links what it names to its page while it is still there (the server names only what
 * still exists): a host to `/hosts?host=`, a run to `/runs/<id>`, a binding to `/bindings?binding=`
 * and a workspace to its own audit log, each in that workspace (`?ws=<slug>`).
 *
 * A refusal of a kind that is not itself a refusal (a command a token may not send) reads "was
 * refused <what> (<why>)"; one Keel made of someone it could not name (`sign_in`), "Keel refused a
 * <what> (<why>)".
 */
import { AUDIT_KINDS } from '@/protocol/generated/constants'
import type { AuditEntryInfo } from '@/protocol/wire'

export type AuditKind = (typeof AUDIT_KINDS)[number]

/** A run of text, linked when `to` is set. */
export interface Part {
  text: string
  to?: string
}

/** A workspace's slug by id, for links; `null` when it is not one the viewer has. */
export type SlugOf = (workspace: string) => string | null

/** `path` in workspace `slug` (`?ws=`), keeping any query it has. */
export function inWorkspace(path: string, slug: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}ws=${encodeURIComponent(slug)}`
}

/** Joins parts into the sentence's text, for labels and tests. */
export function plain(parts: readonly Part[]): string {
  return parts.map((p) => p.text).join('')
}

/** `cancelled_by_user` as "cancelled by user"; `host.zone_set` as "host zone set". */
export function words(code: string): string {
  return code.replace(/[_.]+/g, ' ').trim()
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null
}

function count(v: unknown): number {
  return Array.isArray(v) ? v.length : typeof v === 'number' ? v : 0
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${String(n)} ${n === 1 ? one : many}`
}

/** What a sentence can name, read from one entry. */
export class Entry {
  readonly e: AuditEntryInfo
  private readonly slug: string | null

  constructor(e: AuditEntryInfo, slugOf: SlugOf) {
    this.e = e
    this.slug = e.workspace === null ? null : slugOf(e.workspace)
  }

  /** A value of the entry's context, as text. */
  c(key: string): string | null {
    return str(this.e.context[key])
  }

  /** How many things the context lists (or counts) under `key`. */
  n(key: string): number {
    return count(this.e.context[key])
  }

  private id(key: string): string | null {
    return str(this.e.target[key])
  }

  private name(key: string): string | null {
    return str(this.e.names[key])
  }

  /** The named thing, linked to `path(id)` while it exists and the workspace is known. */
  private named(key: string, fallback: string, path?: (id: string) => string): Part {
    const name = this.name(key)
    const id = this.id(key)
    if (name === null) return { text: fallback }
    if (path === undefined || id === null || this.slug === null) return { text: name }
    return { text: name, to: inWorkspace(path(id), this.slug) }
  }

  get host(): Part {
    const fallback = this.c('inventory_name') ?? str(this.e.target.inventory_name)
    return this.named('host', fallback ?? 'a host', (id) => `/hosts?host=${id}`)
  }

  get run(): Part {
    return this.named('run', 'a run', (id) => `/runs/${id}`)
  }

  get automation(): Part {
    return this.named('automation', str(this.e.target.name) ?? this.c('name') ?? 'an automatic run', (id) => `/automatic-runs/${id}`)
  }

  get binding(): Part {
    return this.named('binding', 'a binding', (id) => `/bindings?binding=${id}`)
  }

  get workspace(): Part {
    const name = this.e.workspace_name ?? str(this.e.target.name) ?? 'a workspace'
    if (this.slug === null) return { text: name }
    return { text: name, to: inWorkspace('/audit', this.slug) }
  }

  get user(): Part {
    return this.named('user', 'a user')
  }

  get team(): Part {
    return this.named('team', str(this.e.target.name) ?? 'a team')
  }

  get receiver(): Part {
    return this.named('receiver', str(this.e.target.name) ?? 'a receiver')
  }

  get credential(): Part {
    return this.named('credential', str(this.e.target.name) ?? 'a credential')
  }

  get inventory(): Part {
    return this.named('inventory', str(this.e.target.name) ?? 'an inventory')
  }

  get zone(): Part {
    return this.named('zone', this.c('name') ?? 'a zone')
  }

  get relay(): Part {
    return this.named('relay', this.c('name') ?? 'a relay')
  }

  /** Who issued the pre-approved token (spec 070), by name while they exist. */
  get approver(): Part {
    return { text: this.name('approved_by') ?? 'someone no longer here' }
  }

  /** A target value shown as code-ish text (a name, a path), or `fallback`. */
  t(key: string, fallback: string): Part {
    return { text: str(this.e.target[key]) ?? fallback }
  }
}

type Bit = Part | string

/** A sentence from a template: `s\`revoked ${x.host}\``. */
function s(strings: TemplateStringsArray, ...bits: Bit[]): Part[] {
  const out: Part[] = []
  strings.forEach((text, i) => {
    if (text !== '') out.push({ text })
    const bit = bits[i]
    if (bit !== undefined) out.push(typeof bit === 'string' ? { text: bit } : bit)
  })
  return out
}

/** `" (why)"` when there is a reason, for sentences that end on one. */
function why(x: Entry): string {
  return x.e.reason ? ` (${words(x.e.reason)})` : ''
}

/** What each kind says, after its actor. */
export const SENTENCES: Record<AuditKind, (x: Entry) => Part[]> = {
  // API tokens
  api_token_create: (x) => s`created the API token ${x.t('name', 'a token')}`,
  api_token_revoke: (x) => s`revoked the API token ${x.t('name', 'a token')}`,
  // Automatic runs (spec 073)
  'automation.create': (x) => s`made the automatic run ${x.automation}`,
  'automation.delete': (x) => s`deleted the automatic run ${x.automation}`,
  'automation.hold': (x) => s`paused all automatic runs in ${x.workspace}`,
  'automation.pause': (x) => s`paused the automatic run ${x.automation}${why(x)}`,
  'automation.release': (x) => s`resumed automatic runs in ${x.workspace}`,
  'automation.resume': (x) => s`resumed the automatic run ${x.automation}`,
  'automation.sign_off': (x) => s`signed off the automatic run ${x.automation}`,
  'automation.skip': (x) => s`skipped a turn of the automatic run ${x.automation}${why(x)}`,
  'automation.start': (x) => s`started a turn of the automatic run ${x.automation}`,
  'automation.update': (x) => s`changed the automatic run ${x.automation}`,
  // Bindings
  'binding.required_checks_set': (x) => s`set the required checks on ${x.binding}`,
  binding_created: (x) => s`bound ${x.binding}`,
  binding_disabled: (x) => s`disabled ${x.binding}`,
  binding_enabled: (x) => s`enabled ${x.binding}`,
  binding_removed: (x) => s`removed ${x.binding}`,
  binding_sync_failed: (x) => s`could not sync ${x.binding}${why(x)}`,
  binding_synced: (x) => s`synced ${x.binding}`,
  binding_updated: (x) => s`changed ${x.binding}`,
  signed_mode_on: (x) => s`turned signed mode on for ${x.binding}`,
  signed_mode_off: (x) => s`turned signed mode off for ${x.binding}`,
  // Converge (spec 068)
  'converge.cancel': (x) => s`cancelled the converge ${x.run}`,
  'converge.create': (x) => s`started the converge ${x.run}`,
  'converge.enroll_skipped': (x) => s`skipped converging ${x.host} on enrollment${why(x)}`,
  'converge.replace': (x) => s`replaced the converge ${x.run} with a newer one`,
  'converge.retry': (x) => s`retried the converge as ${x.run}`,
  // Credentials
  credential_created: (x) => s`created the credential ${x.credential}`,
  credential_granted: (x) => s`granted ${x.credential} to ${x.binding}`,
  credential_removed: (x) => s`removed the credential ${x.credential}`,
  credential_revoked: (x) => s`revoked ${x.credential} from ${x.binding}`,
  credential_rotated: (x) => s`rotated the credential ${x.credential}`,
  // Receivers and deliveries
  delivery_refused: (x) => s`refused a delivery to ${x.receiver}${why(x)}`,
  receiver_bound: (x) => s`bound ${x.receiver} to ${x.binding}`,
  receiver_created: (x) => s`created the receiver ${x.receiver}`,
  receiver_disabled: (x) => s`disabled the receiver ${x.receiver}`,
  receiver_removed: (x) => s`removed the receiver ${x.receiver}`,
  receiver_rotated: (x) => s`rotated the secret of ${x.receiver}`,
  receiver_unbound: (x) => s`unbound ${x.receiver} from ${x.binding}`,
  // Repository and forge
  forge_connection_remove: () => s`removed the forge connection`,
  forge_connection_set: (x) => s`connected the forge ${x.t('provider', 'host')}`,
  workspace_primary_set: (x) => s`made ${x.binding} the primary repository`,
  host_add_proposed: (x) => s`proposed adding the host ${x.t('inventory_name', 'a host')}`,
  job_proposed: (x) => s`proposed the job ${x.t('job', 'a job')}`,
  sops_recipient_proposed: (x) => s`proposed ${x.host} as a sops recipient`,
  // Governance
  grant_add: (x) => s`granted ${x.team} ${x.t('role', 'a role')} on ${x.workspace}`,
  grant_remove: (x) => s`removed ${x.team}'s grant on ${x.workspace}`,
  project_create: (x) => s`created the project ${x.t('name', 'a project')} in ${x.workspace}`,
  team_create: (x) => s`created the team ${x.team}`,
  team_member_add: (x) => s`added ${x.user} to ${x.team}`,
  team_member_remove: (x) => s`removed ${x.user} from ${x.team}`,
  user_create: (x) => s`joined as ${x.user}`,
  user_merge: () => s`merged two user accounts`,
  user_remove: (x) => s`removed ${x.user}`,
  user_role: (x) => s`changed ${x.user}'s role to ${x.t('to', 'another role')}`,
  workspace_archive: (x) => s`archived ${x.workspace}`,
  workspace_create: (x) => s`created the workspace ${x.workspace}`,
  workspace_update: (x) => s`renamed ${x.workspace}`,
  settings_update: () => s`changed the instance settings`,
  system_configure: (x) => s`configured the System workspace ${x.workspace}`,
  system_remove: () => s`removed the System workspace`,
  // Hosts
  'host.profiles_set': (x) => s`set the profiles of ${x.host}`,
  'host.query': (x) => s`asked ${x.host} for ${words(x.c('kind') ?? 'facts')}`,
  'host.zone_set': (x) => s`moved ${x.host} to the zone ${x.c('to') ?? 'direct'}`,
  host_cert_renewed: (x) => s`renewed the certificate of ${x.host}`,
  host_cert_superseded: (x) => s`superseded old certificates of ${x.host}`,
  host_changed_outside_cleared: (x) => s`cleared "changed outside runs" on ${x.host}`,
  host_enroll_refused: (x) => s`refused an enrollment${why(x)}`,
  host_enrolled: (x) => s`enrolled ${x.host}`,
  host_enrollment_created: (x) => s`created an enrollment for ${x.t('inventory_name', 'a host')}`,
  host_enrollment_revoked: (x) => s`revoked the enrollment for ${x.t('inventory_name', 'a host')}`,
  host_enrollment_roll: (x) => s`was refused rolling an enrollment${why(x)}`,
  host_outside_runs_reported: (x) => s`reported ${plural(x.n('new'), 'change')} made outside runs on ${x.host}`,
  host_revoked: (x) => s`revoked ${x.host}`,
  'profile_suggestion.dismissed': (x) => s`dismissed a profile suggestion for ${x.host}`,
  ssh_ca_created: () => s`created the SSH certificate authority`,
  ssh_ca_rotated: () => s`rotated the SSH certificate authority`,
  // Joining (specs 064, 070)
  join_accepted: (x) => s`accepted ${x.host}'s join request`,
  join_batch_accepted: (x) =>
    s`accepted ${plural(x.n('accepted'), 'join request')} at once${x.n('skipped') > 0 ? `, skipping ${String(x.n('skipped'))}` : ''}`,
  join_preapproved_claimed: (x) => s`enrolled ${x.host} with a pre-approved token, approved by ${x.approver}`,
  join_preapproved_token_issued: (x) => s`issued a pre-approved token for ${plural(x.n('names'), 'host')}`,
  join_preapproved_token_retired: (x) =>
    s`retired a pre-approved token${x.n('unclaimed') > 0 ? ` with ${plural(x.n('unclaimed'), 'name')} unclaimed` : ''}`,
  join_refused: (x) => s`refused a join attempt${why(x)}`,
  join_rejected: () => s`rejected a join request`,
  join_requested: () => s`received a join request`,
  join_signing_key_created: () => s`created the join signing key`,
  join_signing_key_rotated: () => s`rotated the join signing key`,
  join_token_disabled: () => s`disabled the join token`,
  join_token_issued: () => s`issued a join token`,
  join_token_rotated: () => s`rotated the join token`,
  // Identity and sign-in
  identity_link: (x) => s`linked a ${x.t('provider', 'sign-in')} identity`,
  identity_remove: (x) => s`removed a ${x.t('provider', 'sign-in')} identity`,
  passkey_recovered: () => s`recovered their passkeys`,
  passkey_registered: (x) => s`registered the passkey ${x.t('name', 'without a name')}`,
  passkey_removed: (x) => s`removed the passkey ${x.t('name', 'without a name')}`,
  passkey_verified: () => s`verified with a passkey`,
  sign_in: () => s`signed in`,
  sign_out: () => s`signed out`,
  // Inventories
  inventory_created: (x) => s`created the inventory ${x.inventory}`,
  inventory_deprecated: (x) => s`deprecated the inventory ${x.inventory}`,
  inventory_restored: (x) => s`restored an earlier revision of ${x.inventory}`,
  inventory_revised: (x) => s`edited the inventory ${x.inventory}`,
  inventory_schema_changed: (x) => s`changed the schema of ${x.inventory}`,
  inventory_synced: (x) => s`synced the inventory ${x.inventory} from ${x.binding}`,
  // Keel updates (spec 061)
  keel_update_refused: (x) => s`was refused a Keel update${why(x)}`,
  keel_update_requested: (x) => s`asked for a Keel update in ${x.run}`,
  keel_update_result: (x) => s`finished the Keel update ${x.run} (${words(x.c('outcome') ?? 'done')})`,
  keel_updated: (x) => s`updated Keel${x.c('version') ? ` to ${x.c('version') ?? ''}` : ''}`,
  // Reviews and signers
  override_approved: (x) => s`approved an override for ${x.run}`,
  override_denied: (x) => s`denied an override for ${x.run}`,
  signer_added: (x) => s`added the signer ${x.c('label') ?? x.c('fingerprint') ?? 'without a label'}`,
  signer_removed: (x) => s`removed a signer${x.c('fingerprint') ? ` (${x.c('fingerprint') ?? ''})` : ''}`,
  // Policies
  policy_created: () => s`created an approval policy`,
  policy_removed: () => s`removed an approval policy`,
  policy_updated: () => s`changed an approval policy`,
  // Relays and zones (spec 067)
  'relay.quarantine': (x) => s`quarantined ${x.relay}${why(x)}`,
  'relay.refused': (x) => s`refused traffic from ${x.relay}${why(x)}`,
  'relay.register': (x) => s`registered the relay ${x.relay}`,
  'relay.release': (x) => s`released ${x.relay} from quarantine`,
  'relay.revoke': (x) => s`revoked the relay ${x.relay}`,
  'relay.state': (x) => s`saw ${x.relay} go ${words(x.c('state') ?? 'another state')}`,
  'relay.update': (x) => s`changed the relay ${x.relay}`,
  'relay_link_key.activate': () => s`activated a new relay link key`,
  'relay_link_key.create': () => s`created a relay link key`,
  'relay_link_key.retire': () => s`retired a relay link key`,
  'zone.create': (x) => s`created the zone ${x.zone}`,
  'zone.remove': (x) => s`removed the zone ${x.zone}`,
  'zone.update': (x) => s`changed the zone ${x.zone}`,
  // Runs
  'run.checks_failed': (x) => s`failed the required checks of ${x.run}`,
  'run.checks_passed': (x) => s`passed the required checks of ${x.run}`,
  'run.skipped': (x) => s`skipped a run of ${x.t('job', 'a job')}${why(x)}`,
  run_approval_expired: (x) => s`let the approval of ${x.run} expire`,
  run_approval_queued: (x) => s`asked for approval of ${x.run}`,
  run_approval_refused: (x) => s`was refused approving ${x.run}${why(x)}`,
  run_approved: (x) => s`approved ${x.run}`,
  run_cancelled: (x) => s`cancelled ${x.run}`,
  run_created: (x) => s`started ${x.run}`,
  run_denied: (x) => s`denied ${x.run}`,
  run_finished: (x) => s`finished ${x.run} (${words(x.c('state') ?? 'done')})`,
  'run_host.covered': (x) => s`left ${x.host} out of ${x.run}, covered by another run`,
  run_overridden: (x) => s`overrode the review of ${x.run}`,
  run_result_late: (x) => s`reported a late result for ${x.run}`,
}

/** Kinds that are themselves refusals: their own sentence already says so. */
const REFUSALS: ReadonlySet<string> = new Set<AuditKind>([
  'binding_sync_failed',
  'delivery_refused',
  'host_enroll_refused',
  'host_enrollment_roll',
  'join_refused',
  'keel_update_refused',
  'relay.quarantine',
  'relay.refused',
  'run_approval_refused',
])

function isKind(action: string): action is AuditKind {
  return Object.hasOwn(SENTENCES, action)
}

/** Who did it: a person by name, a host (linked), a receiver, or Keel itself. */
export function actorOf(e: AuditEntryInfo, slugOf: SlugOf): Part {
  const [kind, id] = e.actor.split(':', 2) as [string, string | undefined]
  const name = e.actor_name
  if (kind === 'user') return { text: name ?? 'A removed user' }
  if (kind === 'host') {
    const slug = e.workspace === null ? null : slugOf(e.workspace)
    const text = name ? `The host ${name}` : 'A host'
    return name && slug && id ? { text, to: inWorkspace(`/hosts?host=${id}`, slug) } : { text }
  }
  if (kind === 'receiver') return { text: name ? `The receiver ${name}` : 'A receiver' }
  if (e.actor === 'system:enroll') return { text: 'Keel, on enrollment,' }
  return { text: 'Keel' }
}

/** The whole sentence: the actor, then what they did. */
export function describe(e: AuditEntryInfo, slugOf: SlugOf): Part[] {
  const actor = actorOf(e, slugOf)
  const x = new Entry(e, slugOf)
  let rest: Part[]
  if (e.decision === 'denied' && !REFUSALS.has(e.action)) {
    // Keel refusing someone it could not name (a sign-in) reads from Keel's side.
    rest = e.actor.startsWith('system') ? s`refused a ${words(e.action)}${why(x)}` : s`was refused ${words(e.action)}${why(x)}`
  } else if (isKind(e.action)) {
    rest = SENTENCES[e.action](x)
  } else {
    rest = s`did ${words(e.action)}`
  }
  return [actor, { text: ' ' }, ...rest]
}

/** The kinds, as the filter offers them: by what they read as, alphabetically. */
export const KIND_OPTIONS: readonly { value: AuditKind; label: string }[] = AUDIT_KINDS.map((k) => ({
  value: k,
  label: words(k),
})).sort((a, b) => a.label.localeCompare(b.label))
