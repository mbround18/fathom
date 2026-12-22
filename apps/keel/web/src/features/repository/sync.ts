/**
 * The primary repository's first sync, as stages (Repository page, before the catalog exists):
 * fetch, build the catalog, ready.
 *
 * Only what the server exposes. It records a fetch on the binding (`last_synced_at`, or
 * `last_sync_error` with a stable code) and pushes `BindingSynced` when the head moves, after the
 * catalog is rebuilt. It does not report a build in progress, and a first build that fails leaves
 * no catalog row and no error to read. So a fetch is "in progress" only while this page's own
 * Sync now is waiting for its answer, and a build is "stuck" only once a sync from here came back
 * without a catalog.
 */
import type { Refusal } from '@/app/load'
import type { BindingInfo } from '@/protocol/wire'

const SYNC_ERRORS: Record<string, string> = {
  credential_unavailable: 'The credential is missing or can’t be used for this transport.',
  credential_rejected: 'The repository refused access. The credential may have expired, been revoked or lack access to it.',
  url_refused: 'Keel doesn’t fetch from that URL.',
  branch_not_found: 'That branch doesn’t exist on the remote.',
  known_host_required: 'SSH needs the server’s host key pinned.',
  fetch_failed: 'Keel couldn’t fetch the repository. Check the URL, credential and host key.',
  binding_disabled: 'The binding is disabled.',
  history_rewritten: 'The branch’s history was rewritten, and the binding doesn’t allow force pushes.',
  manifest_invalid: '.keel/jobs.yaml has problems, so Keel can’t read its jobs.',
  internal: 'Keel couldn’t finish the sync. Try again.',
}

/** Codes a person fixes in the repository's settings (Repository → Source), not by trying again. */
const SOURCE_CODES = new Set(['credential_unavailable', 'credential_rejected', 'url_refused', 'branch_not_found', 'known_host_required', 'fetch_failed', 'binding_disabled', 'history_rewritten', 'manifest_invalid'])

/** A binding's `last_sync_error` code, in words. */
export function syncErrorText(code: string): string {
  return SYNC_ERRORS[code] ?? code.replace(/_/g, ' ')
}

/** The reason in a few words, for a list row. */
const SHORT: Record<string, string> = {
  credential_rejected: 'credential refused',
  credential_unavailable: 'credential missing',
  url_refused: 'URL not allowed',
  branch_not_found: 'branch not found',
  known_host_required: 'host key not pinned',
  fetch_failed: 'fetch failed',
  history_rewritten: 'history rewritten',
  manifest_invalid: 'see its page',
  internal: 'Keel couldn’t finish',
}

export interface SyncFault {
  title: string
  text: string
  short: string
  /** New commits are not picked up. False when the sync worked and only the manifest is wrong. */
  stopped: boolean
  /** `last_synced_at` is the last sync that worked; a rewritten history updates it too. */
  dated: boolean
  /** A new value for the binding's credential may fix it. */
  credential: boolean
}

/** What is wrong with a binding's last sync; `null` when nothing is. */
export function syncFault({ last_sync_error: code }: Pick<BindingInfo, 'last_sync_error'>): SyncFault | null {
  if (code === null) return null
  const stopped = code !== 'manifest_invalid'
  return {
    title: stopped ? 'Sync stopped' : 'Manifest invalid',
    text: syncErrorText(code),
    short: SHORT[code] ?? code.replace(/_/g, ' '),
    stopped,
    dated: stopped && code !== 'history_rewritten',
    credential: code === 'credential_rejected' || code === 'credential_unavailable',
  }
}

/** Whether a sync error is fixed in Repository → Source. */
export function fixedInSource(code: string): boolean {
  return SOURCE_CODES.has(code)
}

/** "every 5 minutes" for a poll interval in seconds. */
export function everyText(secs: number): string {
  if (secs % 3600 === 0) return secs === 3600 ? 'every hour' : `every ${String(secs / 3600)} hours`
  if (secs % 60 === 0) return secs === 60 ? 'every minute' : `every ${String(secs / 60)} minutes`
  return `every ${String(secs)} seconds`
}

export interface SyncInput {
  /** The primary binding; `null` while it loads. */
  repo: Pick<BindingInfo, 'last_commit' | 'last_synced_at' | 'last_sync_error' | 'poll_interval'> | null
  /** This page's Sync now is waiting for its answer. */
  syncing: boolean
  /** Why this page's last Sync now was refused, if it was. */
  refusal: Refusal | null
  /** A Sync now from this page came back synced, and there is still no catalog. */
  retried: boolean
}

export type SyncStageState = 'done' | 'current' | 'pending' | 'stuck'

export interface SyncStage {
  key: 'fetch' | 'build' | 'ready'
  title: string
  state: SyncStageState | undefined
  status?: string
  /** When the stage finished (RFC 3339), for a relative time beside `status`. */
  at?: string
  note?: string
}

export interface SyncProgress {
  /** One word for the whole: what the page's heading says. */
  phase: 'loading' | 'waiting' | 'fetching' | 'building' | 'failed'
  stages: SyncStage[]
  /** What gets it moving: sync again, or fix the source. `null` while a sync is under way. */
  fix: 'sync' | 'source' | null
}

const TITLES = { fetch: 'Fetch the repository', build: 'Build the catalog', ready: 'Ready' } as const

function stage(key: SyncStage['key'], state: SyncStageState | undefined, more: Partial<SyncStage> = {}): SyncStage {
  return { key, title: TITLES[key], state, ...more }
}

const READY_NOTE = 'The tabs fill in as soon as the catalog is built.'

function waitingNote(poll: number | null): string {
  return poll === null
    ? 'Keel fetches when the repository is added, then on each push a receiver delivers.'
    : `Keel fetches when the repository is added, then ${everyText(poll)}.`
}

export function syncProgress({ repo, syncing, refusal, retried }: SyncInput): SyncProgress {
  if (repo === null) {
    return { phase: 'loading', stages: [stage('fetch', undefined), stage('build', undefined), stage('ready', undefined)], fix: null }
  }
  const ready = stage('ready', 'pending', { note: READY_NOTE })
  if (syncing) {
    return { phase: 'fetching', stages: [stage('fetch', 'current', { status: 'Fetching…' }), stage('build', 'pending'), ready], fix: null }
  }
  const code = repo.last_sync_error
  if (refusal !== null || (code !== null && code !== 'manifest_invalid')) {
    const note = refusal === null ? syncErrorText(code ?? '') : refusal.kind === 'error' ? refusal.message : `Not allowed: ${refusal.reason}`
    const source = refusal === null ? fixedInSource(code ?? '') : refusal.kind === 'error' && fixedInSource(refusal.code)
    return { phase: 'failed', stages: [stage('fetch', 'stuck', { note }), stage('build', 'pending'), ready], fix: source ? 'source' : 'sync' }
  }
  if (repo.last_synced_at === null) {
    return {
      phase: 'waiting',
      stages: [stage('fetch', 'pending', { status: 'Not fetched yet', note: waitingNote(repo.poll_interval) }), stage('build', 'pending'), ready],
      fix: 'sync',
    }
  }
  const fetchDone = stage('fetch', 'done', {
    status: repo.last_commit ? `Fetched ${repo.last_commit.slice(0, 12)}` : 'Fetched',
    at: repo.last_synced_at,
  })
  if (code === 'manifest_invalid') {
    return { phase: 'failed', stages: [fetchDone, stage('build', 'stuck', { note: syncErrorText(code) }), ready], fix: 'source' }
  }
  if (retried) {
    return {
      phase: 'failed',
      stages: [fetchDone, stage('build', 'stuck', { note: 'Keel synced but couldn’t build the catalog. The Keel server log says why.' }), ready],
      fix: 'sync',
    }
  }
  return {
    phase: 'building',
    stages: [fetchDone, stage('build', 'pending', { status: 'Not built yet', note: 'Keel builds it at the next sync. Sync now to build it now.' }), ready],
    fix: 'sync',
  }
}
