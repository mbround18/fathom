/**
 * Join tokens and join requests (spec 055 T148, contracts/join.md): the pure parts the Hosts page's
 * Join requests tab and Settings → Hosts share.
 *
 * A join token is a compact JWS. Keel never shows it again after issue or rotate, so the claims are
 * decoded in the page from the one copy it holds, to show what a host will be told. Decoding does
 * not verify anything: the runner cannot either, and the server checks the signature.
 */
import type {
  JoinRequestInfo,
  JoinRequestState,
  JoinRowProblem,
  PreapprovalMiss,
  PreapprovedTokenInfo,
  PreapprovedTokenState,
  SuggestedFrom,
} from '@/protocol/wire'

/** What a join token tells a host, decoded without verifying. */
export interface JoinClaims {
  issuer: string
  workspace: string
  jti: string
  issuedAt: number
  expiresAt: number
  server: string
  hostCa: string
  origin: string
  rpId: string
  inventoryName: string | null
  profiles: string[]
}

function base64url(part: string): string | null {
  if (!/^[A-Za-z0-9_-]*$/.test(part)) return null
  const b64 = part.replace(/-/g, '+').replace(/_/g, '/')
  try {
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
  } catch {
    return null
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** The claims of `token`, or `null` when it does not read as a join token. */
export function decodeJoinClaims(token: string): JoinClaims | null {
  const parts = token.trim().split('.')
  if (parts.length !== 3) return null
  const json = base64url(parts[1] ?? '')
  if (json === null) return null
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const c = raw as Record<string, unknown>
  const issuer = str(c.iss)
  const workspace = str(c.sub)
  const jti = str(c.jti)
  const issuedAt = num(c.iat)
  const expiresAt = num(c.exp)
  const server = str(c['keel.server'])
  const hostCa = str(c['keel.host_ca'])
  const origin = str(c['keel.origin'])
  const rpId = str(c['keel.rp_id'])
  if (
    c.aud !== 'keel-runner' ||
    issuer === null ||
    workspace === null ||
    jti === null ||
    issuedAt === null ||
    expiresAt === null ||
    server === null ||
    hostCa === null ||
    origin === null ||
    rpId === null
  ) {
    return null
  }
  const profiles = Array.isArray(c['keel.profiles']) ? c['keel.profiles'].filter((p): p is string => typeof p === 'string') : []
  return {
    issuer,
    workspace,
    jti,
    issuedAt,
    expiresAt,
    server,
    hostCa,
    origin,
    rpId,
    inventoryName: str(c['keel.inventory_name']),
    profiles,
  }
}

/** Seconds since the epoch to RFC 3339 UTC, without milliseconds. */
export function epochToRfc3339(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** The accept form's starting values: the host's suggested name, and the token's profiles. */
export function acceptPrefill(req: JoinRequestInfo): { inventoryName: string; profiles: string[] } {
  const profiles = req.suggested_profiles.length > 0 ? req.suggested_profiles : req.allowed_profiles.filter((p) => p === 'base')
  return { inventoryName: req.inventory_name, profiles: [...profiles] }
}

/** Profiles the host's own policy does not allow: Keel refuses an accept that names any. */
export function outsideAllowed(profiles: readonly string[], allowed: readonly string[]): string[] {
  return profiles.filter((p) => !allowed.includes(p))
}

/** `items` with `req` in place (or added, newest seen first), keeping only `state` when set. */
export function upsertRequest(items: JoinRequestInfo[], req: JoinRequestInfo, state: JoinRequestState | null): JoinRequestInfo[] {
  const rest = items.filter((r) => r.id !== req.id)
  if (state !== null && req.state !== state) return rest
  return [req, ...rest].sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at))
}

/** Why a request is no longer pending, in words. Unknown reasons are shown as sent. */
export const REASON_TEXT: Record<string, string> = {
  rejected: 'Rejected by an operator',
  token_rotated: 'The join token was rotated or disabled',
  expired: 'Waited 7 days without a decision',
}

export function reasonText(reason: string | null): string | null {
  if (reason === null) return null
  return REASON_TEXT[reason] ?? reason
}

/** Expiry choices for issue and rotate, in days (the server takes 1 to 365). */
export const EXPIRY_DAYS = [1, 7, 30, 90, 365] as const
export const DEFAULT_EXPIRY_DAYS = 30

// --- Spec 070: bulk accept and pre-approved tokens ----------------------------------------------

/** A batch accepts at most this many requests, and a pre-approved token lists at most this many names. */
export const MAX_BATCH = 100

/** The inventory name rule (enroll-store's `HOST_NAME`, kept here so this module stays pure). */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/

export function validName(name: string): boolean {
  return NAME.test(name)
}

/** `profiles` within `allowed`, in their order, once each (keel-core `join::narrow`). */
export function narrow(profiles: readonly string[], allowed: readonly string[]): string[] {
  return [...new Set(profiles.filter((p) => allowed.includes(p)))]
}

/** One row of the bulk accept preview, as the operator edits it. */
export interface BatchRow {
  request: string
  inventoryName: string
  profiles: string[]
  /** The host's own ceiling: the only profiles the row can offer. */
  allowed: string[]
  origin: SuggestedFrom
  fingerprint: string
  hostname: string
  os: string
  arch: string
}

/**
 * The preview's starting rows, one per pending request: the host's suggested name and its
 * suggested profiles (the repository's groups, else the token's) narrowed to what it allows. With
 * nothing suggested it starts at `base`, as a single accept does, when the host allows it.
 */
export function batchPrefill(requests: readonly JoinRequestInfo[]): BatchRow[] {
  return requests
    .filter((r) => r.state === 'pending')
    .map((r) => {
      const suggested = narrow(r.suggested_profiles, r.allowed_profiles)
      return {
        request: r.id,
        inventoryName: r.inventory_name,
        profiles: suggested.length > 0 ? suggested : narrow(['base'], r.allowed_profiles),
        allowed: [...r.allowed_profiles],
        origin: r.suggested_from,
        fingerprint: r.fingerprint,
        hostname: r.hostname,
        os: r.os,
        arch: r.arch,
      }
    })
}

/** A row's problem: the server's (contracts/protocol.md) or one the page catches before sending. */
export type RowProblem = JoinRowProblem | 'bad_name' | 'no_profiles'

/**
 * Each row's problem, or `null`, in the server's order (keel-core `check_batch`): a name already a
 * host, then a name repeated within the batch, then profiles outside what the host allows. A bad
 * name and no profiles are caught first; the server would refuse the whole batch for them.
 */
export function rowProblems(rows: readonly BatchRow[], hostNames: readonly string[]): (RowProblem | null)[] {
  const taken = new Set(hostNames)
  const seen = new Map<string, number>()
  for (const r of rows) seen.set(r.inventoryName, (seen.get(r.inventoryName) ?? 0) + 1)
  return rows.map((r) => {
    if (!validName(r.inventoryName)) return 'bad_name'
    if (r.profiles.length === 0) return 'no_profiles'
    if (taken.has(r.inventoryName)) return 'name_taken'
    if ((seen.get(r.inventoryName) ?? 0) > 1) return 'name_repeated'
    if (outsideAllowed(r.profiles, r.allowed).length > 0) return 'profile_not_allowed'
    return null
  })
}

/** Problems that stop the batch being sent at all: the operator fixes or removes the row. */
export function blocksSend(problem: RowProblem | null): boolean {
  return problem === 'bad_name' || problem === 'no_profiles'
}

export const PROBLEM_TEXT: Record<RowProblem, string> = {
  not_pending: 'No longer pending',
  name_taken: 'A host already has this name',
  name_repeated: 'Name used twice in this batch',
  profile_not_allowed: 'The host does not allow a chosen profile',
  key_known: 'This key is already a host',
  not_found: 'The request is gone',
  bad_name: 'Not a valid inventory name',
  no_profiles: 'Pick at least one profile',
}

export const ORIGIN_TEXT: Record<SuggestedFrom, string> = {
  groups: 'From repository groups',
  token: 'From the join token',
  none: 'No suggestion',
}

/** "Select all pending": the first `MAX_BATCH` pending requests, and how many were pending. */
export function selectAllPending(items: readonly JoinRequestInfo[]): { ids: Set<string>; pending: number } {
  const pending = items.filter((r) => r.state === 'pending')
  return { ids: new Set(pending.slice(0, MAX_BATCH).map((r) => r.id)), pending: pending.length }
}

/**
 * Names typed for a pre-approved token: one per line or comma-separated, trimmed. Valid names are
 * kept once each, in order; `invalid` and `repeated` say what was dropped.
 */
export function preapprovedNames(text: string): { names: string[]; invalid: string[]; repeated: string[] } {
  const names: string[] = []
  const invalid: string[] = []
  const repeated: string[] = []
  for (const raw of text.split(/[\n,]/)) {
    const name = raw.trim()
    if (name.length === 0) continue
    if (!validName(name)) invalid.push(name)
    else if (names.includes(name)) {
      if (!repeated.includes(name)) repeated.push(name)
    } else names.push(name)
  }
  return { names, invalid, repeated }
}

/** A pre-approved token's lifetime, in hours. */
export const MIN_HOURS = 1
export const MAX_HOURS = 168
export const DEFAULT_HOURS = 24

export function clampHours(hours: number): number {
  if (!Number.isFinite(hours)) return DEFAULT_HOURS
  return Math.min(MAX_HOURS, Math.max(MIN_HOURS, Math.round(hours)))
}

/**
 * A pre-approved token as the page shows it: the server's state, except that an `active` token
 * past its expiry reads as expired before the server says so.
 */
export function tokenState(
  info: PreapprovedTokenInfo,
  now: number = Date.now(),
): { state: PreapprovedTokenState; claimed: number; total: number; usable: boolean; text: string } {
  const state: PreapprovedTokenState = info.state === 'active' && Date.parse(info.expires_at) <= now ? 'expired' : info.state
  const claimed = info.names.filter((n) => n.state === 'claimed').length
  const total = info.names.length
  return { state, claimed, total, usable: state === 'active', text: `${String(claimed)} of ${String(total)} names claimed` }
}

export const MISS_TEXT: Record<PreapprovalMiss, string> = {
  not_listed: 'Not on the pre-approved list',
  claimed: 'Name already claimed by another key',
  name_taken: 'Name is already a host',
  preapproval_disabled: 'Pre-approved joins are turned off',
}

/** Why a join with a pre-approved token became an ordinary request, in words. */
export function missText(miss: PreapprovalMiss | null): string | null {
  return miss === null ? null : MISS_TEXT[miss]
}

/** The warning every pre-approved token is created under (spec 070 US2 scenario 2). */
export const PREAPPROVED_WARNING =
  'Anyone holding this token can enrol a machine under a listed name before the real host does, and no one checks its key first.'
