/**
 * The empty Runs page in a workspace that isn't set up: the five steps to a first run, each done
 * (with what Keel found) or with the one place it's done. The next step this person can take is
 * the page's one filled button; the others are links, and someone who can't take a step reads who
 * can. Once there is a run the Runs page lists runs and this never loads.
 *
 * Built from reads the other pages already make (catalog, primary binding, hosts, receivers). If
 * one of them is refused, the page falls back to its plain empty state rather than guess.
 */
import { CheckCircleIcon, CircleDashedIcon, CircleIcon, WarningOctagonIcon } from '@phosphor-icons/react'
import { Button } from '@companion/ui'
import { GuideLink, Link, LINK, LoadState } from '@companion/ui/kit'
import { cn } from '@companion/theme'
import { useEffect, type ReactNode } from 'react'

import { useSession } from '@/app/session-store'
import { useCurrentWorkspace } from '@/app/workspace-store'
import { useRepos } from '@/features/bindings/store'
import { useHosts } from '@/features/hosts/store'
import { canAdminister, canOperate } from '@/features/hosts/workspaces'
import { refusalCode, useCatalog } from '@/features/repository/store'

import { setupChecklist, type SetupChecklist as Checklist, type SetupInput, type SetupStep, type StepState } from './checklist'

const MARK: Record<StepState, { Icon: typeof CircleIcon; className: string; word: string }> = {
  done: { Icon: CheckCircleIcon, className: 'text-status-ok', word: 'Done' },
  todo: { Icon: CircleIcon, className: 'text-muted-foreground', word: 'To do' },
  stuck: { Icon: WarningOctagonIcon, className: 'text-status-err', word: 'Stuck' },
  blocked: { Icon: CircleDashedIcon, className: 'text-muted-foreground/70', word: 'Waiting' },
}

/** The checklist's input from the stores, or `'loading'`, or `'failed'` when a read was refused. */
function useSetupInput(runs: number): SetupInput | 'loading' | 'failed' {
  const workspace = useCurrentWorkspace()
  const me = useSession((s) => s.me)
  const cat = useCatalog()
  const hosts = useHosts()
  const repos = useRepos()
  const id = workspace?.id ?? null
  const primary = workspace?.primary_binding ?? null

  useEffect(() => {
    if (id === null) return
    useCatalog.getState().load({ id, primary_binding: primary })
    useHosts.getState().load(id)
    useRepos.getState().load(id)
  }, [id, primary])

  if (id === null || cat.workspace !== id || hosts.workspace !== id || repos.workspace !== id) return 'loading'
  const code = refusalCode(cat.failed)
  const noCatalog = code === 'no_catalog' || code === 'no_primary_repository'
  if ((cat.failed && !noCatalog) || hosts.failed || repos.failed.receivers || repos.failed.bindings) return 'failed'
  const binding = primary === null ? null : (cat.repo?.id === primary ? cat.repo : repos.bindings.find((b) => b.id === primary)) ?? null
  if ((cat.catalog === undefined && !noCatalog) || !hosts.loaded || !repos.loaded.receivers || !repos.loaded.bindings) return 'loading'
  return {
    primary,
    repo: binding,
    catalog: cat.catalog ? { commit: cat.catalog.commit, playbooks: cat.catalog.playbooks.length } : null,
    receivers: repos.receivers,
    hosts: hosts.hosts,
    runs,
    can: { administer: canAdminister(me, id), operate: canOperate(me, id) },
  }
}

function Step({ step, next }: { step: SetupStep; next: boolean }) {
  const mark = MARK[step.state]
  const done = step.state === 'done'
  let action: ReactNode = null
  if (step.action && next) {
    action = (
      <Button asChild size="sm">
        <Link to={step.action.to}>{step.action.label}</Link>
      </Button>
    )
  } else if (step.action) {
    action = (
      <Link to={step.action.to} className={cn(LINK, 'text-sm')}>
        {step.action.label}
      </Link>
    )
  }
  return (
    <li
      data-setup-step={step.key}
      data-state={step.state}
      data-setup-next={next ? '' : undefined}
      aria-current={next ? 'step' : undefined}
      className={cn('flex min-w-0 items-start gap-3 border-t border-border/60 py-3 first:border-t-0', next && 'border-l-2 border-l-primary pl-3')}
    >
      <mark.Icon aria-hidden weight={done || step.state === 'stuck' ? 'fill' : 'regular'} className={cn('mt-0.5 size-4 shrink-0', mark.className)} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className={cn('font-medium', done && 'text-muted-foreground')}>{step.title}</span>
          <span className={step.state === 'stuck' ? 'text-xs font-medium text-status-err' : 'sr-only'}>{mark.word}</span>
        </p>
        {step.found !== undefined && (
          <p data-setup-found className="min-w-0 text-sm break-all text-muted-foreground">
            {step.found}
          </p>
        )}
        {step.note !== undefined && <p className={cn('max-w-prose text-sm', step.state === 'stuck' ? 'text-foreground/85' : 'text-muted-foreground')}>{step.note}</p>}
        {step.whoCan !== undefined && (
          <p data-who-can className="text-sm text-muted-foreground">
            {step.whoCan}
          </p>
        )}
        {action !== null && <div className="pt-1">{action}</div>}
      </div>
    </li>
  )
}

export function SetupChecklistView({ checklist }: { checklist: Checklist }) {
  const { steps, next, done } = checklist
  return (
    <section data-setup-checklist data-pane-state="empty" aria-labelledby="setup-title" className="flex min-w-0 flex-col gap-3 border border-border px-4 py-4">
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="setup-title" className="font-display text-base font-semibold">
          Set up this workspace
        </h2>
        <p data-setup-progress className="text-sm text-muted-foreground tabular-nums">
          {done} of {steps.length} done
        </p>
      </div>
      <p className="max-w-prose text-sm text-muted-foreground">No runs yet. These steps get the workspace to its first one.</p>
      <ol aria-label="Setup steps" className="flex min-w-0 flex-col">
        {steps.map((s) => (
          <Step key={s.key} step={s} next={s.key === next} />
        ))}
      </ol>
      <GuideLink to={{ guide: 'getting-started', anchor: 'the-setup-checklist' }} />
    </section>
  )
}

/** The setup checklist for the current workspace, or `fallback` when Keel can't tell where it stands. */
export default function SetupChecklist({ runs, fallback }: { runs: number; fallback: ReactNode }) {
  const input = useSetupInput(runs)
  if (input === 'loading') return <LoadState loading label="Loading the workspace…" />
  if (input === 'failed') return <>{fallback}</>
  return <SetupChecklistView checklist={setupChecklist(input)} />
}
