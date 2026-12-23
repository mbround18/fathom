/** Small pieces the automatic run pages share (spec 073). */
import { ClockClockwiseIcon, PauseCircleIcon } from '@phosphor-icons/react'
import { EmptyState, LoadState, Page, PageHeader, STATUS } from '@companion/ui/kit'
import type { ReactNode } from 'react'

import { useFlag } from '@/app/flags'
import type { AutomationInfo, DriftCounts } from '@/protocol/wire'

import { driftText, driftTone, stateText, stateTone, stopped, TONE } from './derive'

/** The pages exist only while the server has automatic runs on (`KEEL_AUTOMATIC_RUNS`). */
export function Gate({ children }: { children: ReactNode }) {
  const on = useFlag('automatic_runs')
  if (on === true) return children
  return (
    <Page name="automatic-runs" labelledBy="automations-title">
      <PageHeader id="automations-title" title="Automatic runs" description="Checks and runs that happen by themselves." />
      {on === null ? (
        <LoadState loading label="Loading automatic runs…" />
      ) : (
        <EmptyState
          page="automatic-runs-off"
          icon={<ClockClockwiseIcon aria-hidden />}
          title="Automatic runs are off on this Keel"
          reason="Whoever runs this server can turn them on in its configuration."
        />
      )}
    </Page>
  )
}

export function AutomationState({ automation }: { automation: AutomationInfo }) {
  return (
    <span data-automation-state={automation.state} className={`${STATUS} ${TONE[stateTone(automation.state)]}`}>
      {stateText(automation.state)}
    </span>
  )
}

/** Why it is not running, then what to do about it. */
export function Stopped({ automation, children }: { automation: AutomationInfo; children?: ReactNode }) {
  const text = stopped(automation)
  if (text === null) return null
  return (
    <div
      role="note"
      aria-label="Why it is not running"
      data-stopped={automation.pause?.reason ?? automation.state}
      className="flex min-w-0 flex-col items-start gap-2 border border-status-warn/50 px-3 py-2 text-sm"
    >
      <p className="flex min-w-0 items-start gap-2">
        <PauseCircleIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-status-warn" />
        <span className="min-w-0 break-words">
          {text.why} {text.next}
        </span>
      </p>
      {children}
    </div>
  )
}

export function Drift({ counts }: { counts: DriftCounts }) {
  return (
    <span data-drift-counts className={TONE[driftTone(counts)]}>
      {driftText(counts)}
    </span>
  )
}

/** Every automatic run in the workspace is paused. */
export function HeldBanner({ children }: { children?: ReactNode }) {
  return (
    <div
      role="status"
      data-held
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 border border-status-warn bg-status-warn/10 px-3 py-2 text-sm"
    >
      <PauseCircleIcon aria-hidden className="size-4 shrink-0 text-status-warn" />
      <p className="min-w-0 flex-1 basis-60">
        All automatic runs in this workspace are paused. None starts until they are resumed. Then missed
        turns are not made up, but YOLO rolls out any new commit right away.
      </p>
      {children}
    </div>
  )
}
