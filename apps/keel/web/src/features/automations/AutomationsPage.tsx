/**
 * Automatic runs (spec 073): a workspace's checks and runs that happen by themselves, what each is
 * doing, and one switch that stops them all.
 */
import { ClockClockwiseIcon, PauseIcon, PlayIcon, PlusIcon } from '@phosphor-icons/react'
import { Button } from '@companion/ui'
import { DataTable, EmptyState, H3, Link, LINK, LoadFailed, LoadState, navigate, Page, PageHeader, Time } from '@companion/ui/kit'

import { useSession } from '@/app/session-store'
import { CurrentWorkspace } from '@/app/WorkspacePicker'
import { useCurrentWorkspace } from '@/app/workspace-store'
import { canOperate } from '@/features/hosts/workspaces'
import { StateBadge } from '@/features/runs/parts'
import type { AutomationInfo } from '@/protocol/wire'

import { hostsText, modeLabel, MODES, scheduleText, stopped, turnText, turnWord, waitsFor } from './derive'
import { AutomationState, Drift, Gate, HeldBanner } from './parts'
import { PATH, useAutomations } from './store'

function Modes() {
  return (
    <dl aria-label="The three modes" className="flex max-w-prose flex-col gap-3 text-left text-sm">
      {MODES.map((m) => (
        <div key={m.mode}>
          <dt className={H3}>{m.label}</dt>
          <dd className="text-muted-foreground">{m.does}</dd>
        </div>
      ))}
    </dl>
  )
}

function LastTurn({ automation }: { automation: AutomationInfo }) {
  const turn = automation.last_turn
  if (turn === null) return <span className="text-muted-foreground">none yet</span>
  const text = turn.kind === 'check' && turn.drift === null ? 'Check' : turnText({ ...turn, drift: null })
  return (
    <span className="flex min-w-0 flex-col">
      <span className="break-words">
        {turn.run_id === null ? (
          text
        ) : (
          <Link to={`/runs/${turn.run_id}`} className={LINK}>
            {text}
          </Link>
        )}{' '}
        {turn.run_state !== null && turn.drift === null && <StateBadge state={turn.run_state} />}
        {turn.drift !== null && <Drift counts={turn.drift} />}
      </span>
      <span className="text-muted-foreground">
        <Time at={turn.last_at} relative />
      </span>
    </span>
  )
}

function NextTurn({ automation, held }: { automation: AutomationInfo; held: boolean }) {
  if (held || automation.state !== 'active') return <span className="text-muted-foreground">{waitsFor(automation.state, held)}</span>
  return (
    <span>
      {turnWord(automation.spec.mode) === 'run' ? 'Run' : 'Check'} <Time at={automation.next_at} relative />
    </span>
  )
}

function List() {
  const workspace = useCurrentWorkspace()
  const me = useSession((s) => s.me)
  const automations = useAutomations((s) => s.automations)
  const held = useAutomations((s) => s.held)
  const failed = useAutomations((s) => s.failed)
  const load = useAutomations((s) => s.load)
  const hold = useAutomations((s) => s.hold)
  const canAct = workspace !== null && canOperate(me, workspace.id)
  const empty = automations?.length === 0
  const create = (
    <Button
      size="sm"
      onClick={() => {
        navigate(`${PATH}/new`)
      }}
    >
      <PlusIcon aria-hidden />
      New automatic run
    </Button>
  )
  return (
    <Page name="automatic-runs" labelledBy="automations-title">
      <PageHeader
        id="automations-title"
        title="Automatic runs"
        guide={{ guide: 'automatic-runs' }}
        description="Check hosts for drift, or run their profiles, without starting each run by hand."
        actions={
          canAct &&
          automations !== null &&
          !empty && (
            <>
              {!held && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    hold(workspace.id, true)
                  }}
                >
                  <PauseIcon aria-hidden />
                  Pause all
                </Button>
              )}
              {create}
            </>
          )
        }
      >
        <CurrentWorkspace load={load} />
      </PageHeader>
      {held && (
        <HeldBanner>
          {canAct && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                hold(workspace.id, false)
              }}
            >
              <PlayIcon aria-hidden />
              Resume all
            </Button>
          )}
        </HeldBanner>
      )}
      {workspace && failed && (
        <LoadFailed
          what="automatic runs"
          refusal={failed}
          onRetry={() => {
            load(workspace.id)
          }}
        />
      )}
      {workspace && !failed && automations === null && <LoadState loading label="Loading automatic runs…" />}
      {!failed && empty && (
        <EmptyState
          page="automatic-runs"
          guide={{ guide: 'automatic-runs', anchor: 'the-three-modes' }}
          icon={<ClockClockwiseIcon aria-hidden />}
          title={canAct ? 'Make the first automatic run' : 'No automatic runs yet'}
          reason="Pick hosts, a schedule and one of three modes. Dry run is the one to start with: it changes nothing."
          action={canAct ? create : undefined}
          whoCan="An operator"
          verb="make automatic runs"
        >
          <Modes />
        </EmptyState>
      )}
      {!failed && automations !== null && !empty && (
        <DataTable<AutomationInfo>
          label="Automatic runs"
          rows={automations}
          rowKey={(a) => a.id}
          rowLabel={(a) => a.spec.name}
          rowData={(a) => ({ 'data-automation': a.spec.name })}
          columns={[
            {
              key: 'name',
              header: 'Name',
              className: 'w-[22%]',
              cell: (a) => (
                <span className="flex min-w-0 flex-col">
                  <Link to={`${PATH}/${a.id}`} className={`${LINK} font-medium break-words`}>
                    {a.spec.name}
                  </Link>
                  <span className="text-muted-foreground">{hostsText(a.spec)}</span>
                </span>
              ),
            },
            { key: 'mode', header: 'Mode', className: 'w-20', cell: (a) => modeLabel(a.spec.mode) },
            {
              key: 'state',
              header: 'State',
              className: 'w-[26%]',
              cell: (a) => (
                <span className="flex min-w-0 flex-col">
                  <AutomationState automation={a} />
                  {a.state !== 'active' && <span className="break-words text-muted-foreground">{stopped(a)?.why}</span>}
                </span>
              ),
            },
            {
              key: 'next',
              header: 'Next',
              cell: (a) => (
                <span className="flex min-w-0 flex-col">
                  <NextTurn automation={a} held={held} />
                  <span className="break-words text-muted-foreground">{scheduleText(a.spec.schedule)}</span>
                </span>
              ),
            },
            { key: 'last', header: 'Last turn', cell: (a) => <LastTurn automation={a} /> },
          ]}
          empty={null}
        />
      )}
    </Page>
  )
}

export default function AutomationsPage() {
  return (
    <Gate>
      <List />
    </Gate>
  )
}
