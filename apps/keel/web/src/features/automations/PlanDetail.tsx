/**
 * What saving or signing off covers (spec 073 FR-003): shown in the shared change dialog with the
 * server's preview. The mode's consequence, when it takes its turn, how long a sign-off holds, and
 * the plan itself: the commit, every host and every step.
 */
import { WarningIcon } from '@phosphor-icons/react'
import { DetailList, DetailRow, H3, Time } from '@companion/ui/kit'

import { PlanView } from '@/features/converge/PlanView'

import { hostsText, modeLabel, MODES, plural, scheduleText, turnWord, YOLO_WARNING } from './derive'
import { useAutomations } from './store'

export function YoloWarning() {
  return (
    <p data-yolo-warning className="flex min-w-0 items-start gap-2 border border-status-err px-3 py-2 text-sm font-medium">
      <WarningIcon aria-hidden weight="fill" className="mt-0.5 size-4 shrink-0 text-status-err" />
      <span className="min-w-0">{YOLO_WARNING}</span>
    </p>
  )
}

export function PlanDetail() {
  const answer = useAutomations((s) => s.plan)
  const subject = useAutomations((s) => s.subject)
  if (answer === null || subject === null) return null
  const { spec, signing } = subject
  const { plan, signoffs_needed, expires_at, voids_signoffs, next_at } = answer
  return (
    <div data-automation-plan className="flex min-w-0 flex-col gap-4">
      {spec.mode === 'yolo' && <YoloWarning />}
      {voids_signoffs && (
        <p data-voids-signoffs className="flex min-w-0 items-start gap-2 border border-status-warn/50 px-3 py-2 text-sm">
          <WarningIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-status-warn" />
          <span className="min-w-0">Saving voids the sign-offs it has. It won’t run until it is signed off again.</span>
        </p>
      )}
      <DetailList label={signing ? 'What you sign off' : 'What it will do'} columns={1}>
        <DetailRow term="Mode" data="mode">
          <span>
            <span className="font-medium">{modeLabel(spec.mode)}.</span> {MODES.find((m) => m.mode === spec.mode)?.does}
          </span>
        </DetailRow>
        <DetailRow term="Schedule" data="schedule">
          {scheduleText(spec.schedule)}
        </DetailRow>
        <DetailRow term={`Next ${turnWord(spec.mode)}`} data="next">
          <Time at={next_at} />
        </DetailRow>
        <DetailRow term="Hosts" data="hosts">
          {spec.hosts.kind === 'all' ? 'All enrolled hosts, including ones added later' : hostsText(spec)}
        </DetailRow>
        <DetailRow term="Profiles" data="profiles">
          {spec.profiles === null ? 'Every profile each host has' : <span className="font-mono">{spec.profiles.join(', ')}</span>}
        </DetailRow>
        <DetailRow term="Sign-offs" data="signoffs">
          {signoffs_needed === 0
            ? 'None needed'
            : `${String(signoffs_needed)} needed, each lasting ${plural(spec.signoff_days, 'day')}`}
        </DetailRow>
        {signing && expires_at !== null && (
          <DetailRow term="Yours expires" data="expires">
            <Time at={expires_at} />
          </DetailRow>
        )}
      </DetailList>
      <section aria-label="Plan at this commit" className="flex min-w-0 flex-col gap-3">
        <h3 className={H3}>{spec.mode === 'dry_run' ? 'What it checks' : 'What it runs'}</h3>
        {spec.mode === 'yolo' && (
          <p className="text-xs text-muted-foreground">
            This is today’s plan. Each new commit brings its own, and that is what runs.
          </p>
        )}
        <PlanView plan={plan} narrowed={spec.profiles !== null} />
      </section>
    </div>
  )
}
