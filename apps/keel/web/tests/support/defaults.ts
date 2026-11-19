/**
 * Defaults for protocol fields that later specs add to existing wire types, so fixtures written
 * before a field existed spread one constant instead of repeating its value. Data only, so unit
 * tests import it too.
 *
 * Spec 068 (converge): `RunInfo`, `RunHostInfo`, `BindingInfo` and `HostInfo` gained the fields
 * below; the values are what the server sends for a run, host or binding converge never touched.
 */
import type { BindingInfo, HostInfo, JoinRequestInfo, RunHostInfo, RunInfo } from '../../src/protocol/wire'

type Added<T, K extends keyof T> = Pick<T, K>

/** A plain (non-converge, non-check) run. */
export const RUN_068: Added<RunInfo, 'kind' | 'check' | 'parent_run'> = {
  kind: 'normal',
  check: false,
  parent_run: null,
}

/** A run host neither covered by a converge nor skipped. */
export const RUN_HOST_068: Added<RunHostInfo, 'covered_by' | 'skip_reason'> = {
  covered_by: null,
  skip_reason: null,
}

/** A binding with no required checks and no runner refusing its manifest (server default timeout). */
export const BINDING_068: Added<BindingInfo, 'required_checks' | 'checks_timeout_secs' | 'runners_refusing_manifest'> = {
  required_checks: [],
  checks_timeout_secs: 3600,
  runners_refusing_manifest: [],
}

/** A host with no open converge and no profile suggestions. */
export const HOST_068: Added<HostInfo, 'converge' | 'suggestions'> = {
  converge: null,
  suggestions: 0,
}

/** A run host row as fixtures before spec 068 wrote it; `runHost` fills the newer fields. */
export type RunHostInput = Omit<RunHostInfo, keyof typeof RUN_HOST_068> & Partial<typeof RUN_HOST_068>

export function runHost(row: RunHostInput): RunHostInfo {
  return { ...RUN_HOST_068, ...row }
}

/**
 * Spec 070 (bulk enrolment): `HostInfo` and `HostDetail` gained `preapproved_by`, and
 * `JoinRequestInfo` gained the fields below; the values are what the server sends for a host an
 * operator enrolled and a request from an ordinary join token.
 */
export const HOST_070: Added<HostInfo, 'preapproved_by'> = {
  preapproved_by: null,
}

/** A request whose prefill came from its token, not pre-approved. */
export const JOIN_070: Added<JoinRequestInfo, 'suggested_from' | 'preapproval_miss' | 'via_preapproval'> = {
  suggested_from: 'token',
  preapproval_miss: null,
  via_preapproval: false,
}
