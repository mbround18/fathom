/** Pure rules and words for automatic runs and check reports (spec 073). */
import type { Refusal } from '@/app/load'
import type {
  AutomationInfo,
  AutomationMode,
  AutomationPauseReason,
  AutomationSchedule,
  AutomationSpec,
  AutomationState,
  AutomationTurn,
  CheckReport,
  DriftCounts,
  HostCheck,
  HostCheckResult,
  PendingChange,
} from '@/protocol/wire'

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${String(n)} ${n === 1 ? one : many}`
}

/** A commit, shortened. */
export function commitText(commit: string | null): string {
  return commit === null ? 'no commit yet' : commit.slice(0, 12)
}

export const MODES: readonly { mode: AutomationMode; label: string; does: string }[] = [
  {
    mode: 'dry_run',
    label: 'Dry run',
    does: 'Checks the hosts on schedule and reports what has drifted. It never changes anything.',
  },
  {
    mode: 'auto',
    label: 'Auto',
    does: 'Runs on schedule exactly what was signed off. A new commit, or any other change, pauses it.',
  },
  {
    mode: 'yolo',
    label: 'YOLO',
    does: 'Rolls out every new commit without anyone looking first. Checks on schedule, and fixes the drift it finds.',
  },
]

export function modeLabel(mode: AutomationMode): string {
  return MODES.find((m) => m.mode === mode)?.label ?? mode
}

export const YOLO_WARNING =
  'Every new commit will be rolled out to these hosts without anyone looking first. Anyone who can push to the branch can change them, with no further approval.'

/** ISO weekdays, 1 = Monday. */
export const DAYS: readonly { day: number; short: string; long: string }[] = [
  { day: 1, short: 'Mon', long: 'Monday' },
  { day: 2, short: 'Tue', long: 'Tuesday' },
  { day: 3, short: 'Wed', long: 'Wednesday' },
  { day: 4, short: 'Thu', long: 'Thursday' },
  { day: 5, short: 'Fri', long: 'Friday' },
  { day: 6, short: 'Sat', long: 'Saturday' },
  { day: 7, short: 'Sun', long: 'Sunday' },
]

const two = (n: number) => String(n).padStart(2, '0')

/** Minutes in the largest unit that holds them exactly. */
export function splitMinutes(minutes: number): { n: number; unit: 'minutes' | 'hours' | 'days' } {
  if (minutes % 1440 === 0) return { n: minutes / 1440, unit: 'days' }
  if (minutes % 60 === 0) return { n: minutes / 60, unit: 'hours' }
  return { n: minutes, unit: 'minutes' }
}

export const UNIT_MINUTES = { minutes: 1, hours: 60, days: 1440 } as const

/** "Every 6 hours"; "Mon and Thu at 03:00 (Europe/Berlin)". */
export function scheduleText(schedule: AutomationSchedule): string {
  if (schedule.kind === 'every') {
    const { n, unit } = splitMinutes(schedule.minutes)
    return n === 1 ? `Every ${unit.slice(0, -1)}` : `Every ${String(n)} ${unit}`
  }
  const days = DAYS.filter((d) => schedule.days.includes(d.day))
  const names = days.map((d) => d.short)
  const on =
    days.length === 7
      ? 'Every day'
      : days.length === 1
        ? `Every ${days[0]?.long ?? ''}`
        : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`
  return `${on} at ${two(schedule.hour)}:${two(schedule.minute)} (${schedule.timezone})`
}

/** The word a schedule's turns go by: YOLO's are checks too, a run follows only on drift. */
export function turnWord(mode: AutomationMode): 'check' | 'run' {
  return mode === 'auto' ? 'run' : 'check'
}

export type Tone = 'ok' | 'warn' | 'err' | 'muted'

export const TONE: Record<Tone, string> = {
  ok: 'text-status-ok',
  warn: 'text-status-warn',
  err: 'text-status-err',
  muted: 'text-muted-foreground',
}

export function stateText(state: AutomationState): string {
  return { awaiting_signoff: 'Waiting for sign-off', active: 'Active', paused: 'Paused' }[state]
}

export function stateTone(state: AutomationState): Tone {
  return state === 'active' ? 'ok' : 'warn'
}

/** The commit people signed off, from the newest sign-off. */
export function signedCommit(a: AutomationInfo): string | null {
  return a.signoffs.reduce<{ at: string; commit: string } | null>((n, s) => (n === null || s.at > n.at ? s : n), null)?.commit ?? null
}

const PAUSED: Record<AutomationPauseReason, { why: string; next: string }> = {
  person: { why: 'Someone paused it.', next: 'Resume it when it should run again.' },
  commit_changed: {
    why: 'The repository has a new commit since it was signed off.',
    next: 'Look at what the new commit changes, then sign it off again.',
  },
  plan_changed: {
    why: 'What it would run is no longer what was signed off: its hosts, their profiles or the inventory changed.',
    next: 'Look at the new plan, then sign it off again.',
  },
  signoff_expired: { why: 'Its sign-off expired.', next: 'Sign it off again to keep it running.' },
  signer_lost: {
    why: 'Someone who signed it off may no longer approve runs here.',
    next: 'Someone who may approve needs to sign it off again.',
  },
  policy_stricter: {
    why: 'The approval policy now asks for more than the sign-offs it has.',
    next: 'Get the sign-offs that are missing.',
  },
  run_failed: {
    why: 'Its last run did not finish: it failed, was cancelled or was denied.',
    next: 'Open that run and fix the cause, then resume.',
  },
}

/** Why it is not running and what to do about it; `null` while it is. */
export function stopped(a: AutomationInfo): { why: string; next: string } | null {
  if (a.state === 'awaiting_signoff') {
    const missing = Math.max(a.signoffs_needed - a.signoffs_held, 1)
    const who = a.spec.mode === 'yolo' ? 'a workspace admin' : 'someone who may approve runs here'
    return {
      why: `It has ${String(a.signoffs_held)} of the ${plural(a.signoffs_needed, 'sign-off')} it needs.`,
      next:
        missing === 1
          ? `It starts once ${who} signs it off.`
          : `It starts once ${String(missing)} people sign it off, each ${who}.`,
    }
  }
  if (a.state !== 'paused') return null
  if (a.pause === null) return { why: 'It is paused.', next: 'Resume it when it should run again.' }
  const text = PAUSED[a.pause.reason]
  if (a.pause.reason === 'commit_changed') {
    const signed = signedCommit(a)
    if (signed !== null)
      return {
        ...text,
        why: `The repository moved from ${commitText(signed)}, which was signed off, to ${commitText(a.commit)}.`,
      }
  }
  return text
}

/** Whether Resume can do anything: the other pauses end with a new sign-off. */
export function resumable(a: AutomationInfo): boolean {
  return a.state === 'paused' && (a.pause === null || a.pause.reason === 'person' || a.pause.reason === 'run_failed')
}

const CANNOT_SIGN: Record<string, string> = {
  not_allowed: 'You can’t approve runs in this workspace, so you can’t sign this off.',
  needs_admin: 'Only a workspace admin can sign off a YOLO run.',
  author: 'You made its last change, so someone else has to sign it off.',
  already_signed: 'You have signed it off. Renew that before it expires.',
  not_needed: 'It needs no sign-off.',
}

/** Why the person can't sign, in words; `null` when they can. */
export function cannotSignText(code: string | null): string | null {
  return code === null ? null : (CANNOT_SIGN[code] ?? 'You can’t sign this off now.')
}

const SKIPPED: Record<string, string> = {
  busy: 'a host was busy with another run',
  late: 'Keel was not running at the time',
  held: 'automatic runs were paused for the workspace',
  no_steps: 'there was nothing to run',
  not_synced: 'the repository was not synced',
  no_profiles: 'the hosts have no profiles',
  not_signed: 'it was not signed off',
}

/** What a turn was, in a few words. */
export function turnText(t: AutomationTurn): string {
  if (t.kind === 'skipped') {
    const times = t.count === 1 ? 'Skipped' : `Skipped ${String(t.count)} times`
    if (t.reason === null) return times
    return `${times}: ${SKIPPED[t.reason] ?? t.reason.replaceAll('_', ' ')}`
  }
  if (t.kind === 'check') return t.drift === null ? 'Check' : `Check: ${driftText(t.drift)}`
  return t.reason === 'drift' ? 'Run: fixes drift' : 'Run'
}

/** "2 drifted, 1 couldn’t be checked"; "3 in sync" when nothing else. */
export function driftText(c: DriftCounts): string {
  const parts: string[] = []
  if (c.drifted > 0) parts.push(`${String(c.drifted)} drifted`)
  if (c.unchecked > 0) parts.push(`${String(c.unchecked)} couldn’t be checked`)
  if (parts.length === 0) return c.in_sync === 0 ? 'no hosts' : `${String(c.in_sync)} in sync`
  return parts.join(', ')
}

export function driftTone(c: DriftCounts): Tone {
  if (c.drifted > 0 || c.unchecked > 0) return 'warn'
  return c.in_sync > 0 ? 'ok' : 'muted'
}

const ORDER: Record<HostCheckResult, number> = { drifted: 0, unchecked: 1, in_sync: 2 }

/** A report's hosts: drifted first, then the ones the check broke off on, then in sync. */
export function sortHosts(hosts: readonly HostCheck[]): HostCheck[] {
  return [...hosts].sort((a, b) => ORDER[a.result] - ORDER[b.result] || a.host.localeCompare(b.host))
}

export interface JobChanges {
  job: string
  run_id: string
  tasks: string[]
}

/** A host's tasks under the job they belong to, both in the order the check met them. */
export function byJob(changes: readonly PendingChange[]): JobChanges[] {
  const out = new Map<string, JobChanges>()
  for (const c of changes) {
    const key = `${c.run_id} ${c.job}`
    const group = out.get(key)
    if (group) group.tasks.push(c.task)
    else out.set(key, { job: c.job, run_id: c.run_id, tasks: [c.task] })
  }
  return [...out.values()]
}

export function driftedHosts(report: CheckReport): HostCheck[] {
  return report.hosts.filter((h) => h.result === 'drifted')
}

export function hostsText(spec: AutomationSpec): string {
  return spec.hosts.kind === 'all' ? 'All hosts' : plural(spec.hosts.ids.length, 'host')
}

/** Plain words for a refused save or action; `null` leaves the server's own message alone. */
export function refusalHint(refusal: Refusal): string | null {
  if (refusal.kind !== 'error') return null
  switch (refusal.code) {
    case 'name_taken':
      return 'Give it another name.'
    case 'invalid_schedule':
      return 'Change the schedule: 15 minutes to 30 days apart, or at least one weekday.'
    case 'invalid_timezone':
      return 'Pick a time zone from the list, such as Europe/Berlin.'
    case 'busy':
      return 'Wait for the run in progress to finish, then try again.'
    case 'held':
      return 'Resume automatic runs for the workspace first.'
    case 'plan_changed':
      return 'Preview it again to see what it covers now.'
    case 'not_signed':
      return 'It needs its sign-offs first.'
    default:
      return null
  }
}

/** What the editor's fields hold, before they make a spec. */
export interface Draft {
  name: string
  binding: string
  reach: 'all' | 'chosen'
  /** Inventory names: the host picker's currency. */
  picked: ReadonlySet<string>
  /** `null` is every profile. */
  profiles: readonly string[] | null
  mode: AutomationMode
  when: 'every' | 'weekly'
  every: string
  unit: keyof typeof UNIT_MINUTES
  days: readonly number[]
  /** `HH:MM`. */
  time: string
  timezone: string
  signoffDays: string
}

export function emptyDraft(binding: string, timezone: string): Draft {
  return {
    name: '',
    binding,
    reach: 'all',
    picked: new Set(),
    profiles: null,
    mode: 'dry_run',
    when: 'every',
    every: '6',
    unit: 'hours',
    days: [1, 2, 3, 4, 5],
    time: '03:00',
    timezone,
    signoffDays: '90',
  }
}

/** `names` maps a host's id to its inventory name. */
export function draftOf(spec: AutomationSpec, names: ReadonlyMap<string, string>, timezone: string): Draft {
  const base = emptyDraft(spec.binding_id, timezone)
  const schedule: Partial<Draft> =
    spec.schedule.kind === 'every'
      ? { when: 'every', every: String(splitMinutes(spec.schedule.minutes).n), unit: splitMinutes(spec.schedule.minutes).unit }
      : {
          when: 'weekly',
          days: spec.schedule.days,
          time: `${two(spec.schedule.hour)}:${two(spec.schedule.minute)}`,
          timezone: spec.schedule.timezone,
        }
  return {
    ...base,
    name: spec.name,
    reach: spec.hosts.kind === 'all' ? 'all' : 'chosen',
    picked: new Set(spec.hosts.kind === 'all' ? [] : spec.hosts.ids.flatMap((id) => names.get(id) ?? [])),
    profiles: spec.profiles,
    mode: spec.mode,
    signoffDays: String(spec.signoff_days),
    ...schedule,
  }
}

export type DraftField = 'name' | 'binding' | 'hosts' | 'profiles' | 'schedule' | 'signoff'

/** What stops the draft from being previewed, by field. */
export function draftProblems(d: Draft): Partial<Record<DraftField, string>> {
  const out: Partial<Record<DraftField, string>> = {}
  if (d.name.trim() === '') out.name = 'Give it a name.'
  if (d.binding === '') out.binding = 'Choose a repository.'
  if (d.reach === 'chosen' && d.picked.size === 0) out.hosts = 'Choose at least one host.'
  if (d.profiles?.length === 0) out.profiles = 'Choose at least one profile.'
  if (d.when === 'every') {
    const minutes = Number(d.every) * UNIT_MINUTES[d.unit]
    if (!Number.isInteger(minutes) || minutes < 15 || minutes > 43_200) out.schedule = 'Choose 15 minutes to 30 days.'
  } else if (d.days.length === 0) out.schedule = 'Choose at least one day.'
  else if (!/^\d{2}:\d{2}$/.test(d.time)) out.schedule = 'Choose a time.'
  const days = Number(d.signoffDays)
  if (!Number.isInteger(days) || days < 1 || days > 365) out.signoff = 'Choose 1 to 365 days.'
  return out
}

/** The spec a draft without problems makes. `ids` maps an inventory name to its host's id. */
export function specOf(d: Draft, ids: ReadonlyMap<string, string>): AutomationSpec {
  const [hour = 0, minute = 0] = d.time.split(':').map(Number)
  return {
    name: d.name.trim(),
    binding_id: d.binding,
    hosts: d.reach === 'all' ? { kind: 'all' } : { kind: 'hosts', ids: [...d.picked].flatMap((n) => ids.get(n) ?? []) },
    profiles: d.profiles === null ? null : [...d.profiles],
    mode: d.mode,
    schedule:
      d.when === 'every'
        ? { kind: 'every', minutes: Number(d.every) * UNIT_MINUTES[d.unit] }
        : { kind: 'weekly', days: [...d.days].sort((a, b) => a - b), hour, minute, timezone: d.timezone },
    signoff_days: Number(d.signoffDays),
  }
}

/** Stands where the next turn would be while there is none. */
export function waitsFor(state: AutomationInfo['state'], held: boolean): string {
  if (held) return 'None until all are resumed'
  return state === 'awaiting_signoff' ? 'None until it is signed off' : 'None while it is paused'
}
