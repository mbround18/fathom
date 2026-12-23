/**
 * A finished check's report (spec 073 US1): which hosts still match the repository, which drifted
 * and on what tasks, and which the check could not finish. Tasks are named, never what they would
 * change, which can hold secrets and stays in the step's log.
 */
import { CheckCircleIcon, QuestionIcon, WarningCircleIcon, WrenchIcon, type Icon } from '@phosphor-icons/react'
import { Button } from '@companion/ui'
import { H2, H3, Link, LINK, LoadFailed, LoadState, Time } from '@companion/ui/kit'
import { useCallback, useEffect, useState } from 'react'

import { loadList, type Refusal } from '@/app/load'
import { useSession } from '@/app/session-store'
import { useConverge } from '@/features/converge/store'
import { canOperate } from '@/features/hosts/workspaces'
import type { CheckReport, HostCheck, HostCheckResult, RunInfo } from '@/protocol/wire'

import { byJob, commitText, driftedHosts, plural, sortHosts, TONE, type Tone } from './derive'

const RESULT: Record<HostCheckResult, { label: string; tone: Tone; Mark: Icon }> = {
  in_sync: { label: 'In sync', tone: 'ok', Mark: CheckCircleIcon },
  drifted: { label: 'Drifted', tone: 'warn', Mark: WarningCircleIcon },
  unchecked: { label: 'Couldn’t check', tone: 'err', Mark: QuestionIcon },
}

const logOf = (run: string, host: string) => `/runs/${run}?host=${encodeURIComponent(host)}`

function Count({ n, result }: { n: number; result: HostCheckResult }) {
  const { label, tone, Mark } = RESULT[result]
  return (
    <div data-count={result} className={`flex items-center gap-1.5 text-sm ${n === 0 ? TONE.muted : TONE[tone]}`}>
      <Mark aria-hidden className="size-4 shrink-0" />
      <dt>{label}</dt>
      <dd className="order-first font-semibold tabular-nums">{n}</dd>
    </div>
  )
}

function Host({ host }: { host: HostCheck }) {
  const { label, tone, Mark } = RESULT[host.result]
  const jobs = byJob(host.changes)
  const total = host.changes.length + host.more
  return (
    <li data-check-host={host.host} data-check-result={host.result} className="flex min-w-0 flex-col gap-2 px-3 py-2.5">
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3">
        <h3 className={`${H3} min-w-0 font-mono break-all`}>{host.host}</h3>
        <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${TONE[tone]}`}>
          <Mark aria-hidden className="size-3.5 shrink-0" />
          {label}
          {total > 0 && `: ${plural(total, 'task')} would change it`}
        </span>
      </div>
      {host.result === 'unchecked' && (
        <p className="text-xs">
          {host.failed_job === null ? (
            'The check did not finish on this host.'
          ) : (
            <>
              The check broke off in <span className="font-mono break-all">{host.failed_job}</span>, so the rest is unknown.
            </>
          )}
        </p>
      )}
      {jobs.map((j) => (
        <div key={`${j.run_id} ${j.job}`} data-check-job={j.job} className="min-w-0 text-xs">
          <p className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <span className="min-w-0 font-mono break-all text-muted-foreground">{j.job}</span>
            <Link to={logOf(j.run_id, host.host)} className={LINK} aria-label={`Log of ${j.job} on ${host.host}`}>
              Log
            </Link>
          </p>
          <ul className="list-disc pl-5">
            {j.tasks.map((t, i) => (
              <li key={i} className="break-words">
                {t}
              </li>
            ))}
          </ul>
        </div>
      ))}
      {host.more > 0 && (
        <p data-more className="text-xs text-muted-foreground">
          And {plural(host.more, 'more task')}, in the logs.
        </p>
      )}
    </li>
  )
}

/** `ConvergePreview` must be on the page: both buttons open it. */
export function CheckReportView({ report, workspace, linkRun = false }: { report: CheckReport; workspace: string; linkRun?: boolean }) {
  const me = useSession((s) => s.me)
  const preview = useConverge((s) => s.preview)
  const drifted = driftedHosts(report)
  const canAct = canOperate(me, workspace)
  const ask = (hosts: readonly HostCheck[], check: boolean) => {
    preview({
      binding_id: report.binding_id,
      hosts: { kind: 'hosts', ids: hosts.map((h) => h.host_id) },
      check,
      profiles: report.profiles,
      ...(check ? {} : { expect_commit: report.commit }),
    })
  }
  const checkAgain = (
    <Button
      size="sm"
      variant="outline"
      onClick={() => {
        ask(report.hosts, true)
      }}
    >
      Check again
    </Button>
  )
  return (
    <section aria-labelledby="check-report" data-check-report={report.run_id} className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <h2 id="check-report" className={H2}>
          Check report
        </h2>
        <p className="text-xs text-muted-foreground">
          {linkRun ? (
            <Link to={`/runs/${report.run_id}`} className={LINK}>
              Checked
            </Link>
          ) : (
            'Checked'
          )}{' '}
          <Time at={report.finished_at} relative /> at <span className="font-mono">{commitText(report.commit)}</span>
          {report.profiles !== null && (
            <>
              , only <span className="font-mono break-words">{report.profiles.join(', ')}</span>
            </>
          )}
          . Nothing was changed.
        </p>
      </div>
      <dl aria-label="Hosts by result" className="flex flex-wrap gap-x-5 gap-y-1">
        <Count n={report.counts.drifted} result="drifted" />
        <Count n={report.counts.unchecked} result="unchecked" />
        <Count n={report.counts.in_sync} result="in_sync" />
      </dl>
      {report.outdated && (
        <div role="note" data-outdated className="flex min-w-0 flex-col items-start gap-2 border border-status-warn/50 px-3 py-2 text-sm">
          <p>The repository has moved on since this check, so these changes can’t be applied as checked.</p>
          {canAct && checkAgain}
        </div>
      )}
      {canAct && !report.outdated && drifted.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button
            size="sm"
            data-apply-changes
            onClick={() => {
              ask(drifted, false)
            }}
          >
            <WrenchIcon aria-hidden />
            Apply these changes
          </Button>
          <span className="text-xs text-muted-foreground">
            Shows the plan for {plural(drifted.length, 'drifted host')} first.
          </span>
        </div>
      )}
      <ul aria-label="Hosts checked" className="flex min-w-0 flex-col divide-y divide-border border border-border">
        {sortHosts(report.hosts).map((h) => (
          <Host key={h.host_id} host={h} />
        ))}
      </ul>
      <p className="max-w-prose text-xs text-muted-foreground">
        Check mode can’t foresee every task: some are skipped because they depend on an earlier change. A run may change more
        than is listed here.
      </p>
    </section>
  )
}

/** The report of a finished check, on that run's page. */
export function RunCheckReport({ run }: { run: RunInfo }) {
  const [answer, setAnswer] = useState<{ run: string; report: CheckReport | null; failed: Refusal | null } | null>(null)
  const id = run.id
  const read = useCallback(() => {
    let live = true
    loadList(
      { type: 'GetCheckReport', data: { run_id: id } },
      (e) => (e.type === 'CheckReport' ? e.data : undefined),
      {
        loaded: (report) => {
          if (live) setAnswer({ run: id, report, failed: null })
        },
        failed: (failed) => {
          if (live) setAnswer({ run: id, report: null, failed })
        },
      },
    )
    return () => {
      live = false
    }
  }, [id])
  useEffect(read, [read])

  if (answer?.run !== id) return <LoadState loading label="Loading the check report…" />
  if (answer.report) return <CheckReportView report={answer.report} workspace={run.workspace} />
  if (answer.failed?.kind === 'error' && answer.failed.code === 'not_found')
    return (
      <p data-no-report className="text-xs text-muted-foreground">
        This check has no report: it was cancelled, or ran before Keel kept them.
      </p>
    )
  return answer.failed ? <LoadFailed what="check report" refusal={answer.failed} onRetry={read} /> : null
}
