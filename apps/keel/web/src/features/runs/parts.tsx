/** Small pieces the run pages share (spec 055 US2, T072). */
import { ErrorLine as Alert, Link, LINK, STATUS } from '@companion/ui/kit'

import type { HostPhase, RunInfo, RunPhase } from '@/protocol/wire'

import { names } from './names'
import { useRuns } from './store'

function tone(state: RunPhase | HostPhase): string {
  switch (state) {
    case 'succeeded':
    case 'covered':
      return 'text-status-ok'
    case 'waiting_checks':
      return 'text-status-warn'
    case 'failed':
    case 'refused':
    case 'denied':
    case 'lost':
      return 'text-status-err'
    case 'running':
    case 'sent':
      return 'text-accent-neon'
    default:
      return 'text-muted-foreground'
  }
}

/** States whose code reads poorly with its underscores replaced (spec 068). */
const WORD: Partial<Record<RunPhase | HostPhase, string>> = {
  waiting_checks: 'waiting for checks',
}

/** A state, in words; `label` replaces them (spec 064: "Waiting · 1 of 2" for a held run). */
export function StateBadge({ state, label }: { state: RunPhase | HostPhase; label?: string | null }) {
  return <span className={`${STATUS} ${tone(state)}`}>{label ?? WORD[state] ?? state.replace(/_/g, ' ')}</span>
}

/**
 * "Started by the automatic run nightly, signed off by Ada and Grace" (spec 073). Nothing for a run
 * something else started; one whose automatic run was deleted since says only that.
 */
export function StartedBy({ run }: { run: RunInfo }) {
  const { automation } = run
  if (!automation)
    return run.trigger === 'automatic' ? (
      <p data-started-by className="text-xs text-muted-foreground">
        Started by an automatic run that was deleted since.
      </p>
    ) : null
  return (
    <p data-started-by className="min-w-0 text-xs break-words text-muted-foreground">
      Started by the automatic run{' '}
      <Link to={`/automatic-runs/${automation.id}`} className={LINK}>
        {automation.name}
      </Link>
      {automation.signed_by.length > 0 && `, signed off by ${names(automation.signed_by)}`}.
    </p>
  )
}

export function ErrorLine() {
  const error = useRuns((s) => s.error)
  const clear = useRuns((s) => s.clearError)
  return <Alert message={error} onDismiss={clear} />
}
