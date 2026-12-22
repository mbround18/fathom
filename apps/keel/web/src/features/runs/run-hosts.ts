/**
 * Which hosts a run started by hand reaches (spec 072 US2): every host the job covers, or chosen
 * ones sent as the run's `limit`. The server resolves and authorises the limit; these are the
 * dialog's rules, so a choice it would refuse is refused here with the reason.
 */
import type { HostInfo, JobInfo } from '@/protocol/wire'

/** The job Upgrade starts, by the name it has in `.keel/jobs.yaml`. */
export const UPGRADE_JOB = 'upgrade'

/** The longest `limit` the server takes (keel-protocol `Pattern`). */
export const MAX_LIMIT = 256

/** `job` can reach `host`: it is not revoked, and has one of the job's profiles. */
export function covers(job: Pick<JobInfo, 'profiles'>, host: Pick<HostInfo, 'state' | 'profiles'>): boolean {
  return host.state !== 'revoked' && host.profiles.some((p) => job.profiles.includes(p))
}

/** The startable `upgrade` job, if the repository declares one. */
export function upgradeJob(jobs: readonly JobInfo[] | null): JobInfo | null {
  return jobs?.find((j) => j.name === UPGRADE_JOB && j.blocked === null) ?? null
}

/**
 * Chosen host names as a `limit`, or why they can't be one. Naming every host stays a list of
 * names: `null` would also reach a host enrolled since.
 */
export function chosenLimit(names: readonly string[]): { limit: string } | { problem: string } {
  if (names.length === 0) return { problem: 'Choose at least one host.' }
  const limit = [...names].sort((a, b) => a.localeCompare(b)).join(',')
  if (limit.length > MAX_LIMIT) return { problem: 'Too many hosts for one run. Choose fewer, or all hosts the job covers.' }
  return { limit }
}
