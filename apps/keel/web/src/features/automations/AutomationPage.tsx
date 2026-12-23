/**
 * One automatic run (spec 073): whether it is running and, if not, why and what to do; who signed it
 * off and until when; its latest check; and every turn it took or skipped.
 */
import { ArrowLeftIcon, CheckCircleIcon, PauseIcon, PencilSimpleIcon, PlayIcon, SealCheckIcon, TrashIcon } from '@phosphor-icons/react'
import { Button } from '@companion/ui'
import {
  DataTable,
  DetailList,
  DetailRow,
  ExpiryBadge,
  H2,
  Link,
  LINK,
  LoadFailed,
  LoadState,
  navigate,
  Page,
  PageHeader,
  Time,
  type Params,
} from '@companion/ui/kit'
import { useEffect } from 'react'

import { useSession } from '@/app/session-store'
import { useRepos } from '@/features/bindings/store'
import { ConvergePreview } from '@/features/converge/ConvergePreview'
import { canOperate } from '@/features/hosts/workspaces'
import { StateBadge } from '@/features/runs/parts'
import type { AutomationInfo, AutomationTurn } from '@/protocol/wire'

import { CheckReportView } from './CheckReportView'
import { cannotSignText, commitText, hostsText, modeLabel, MODES, resumable, scheduleText, turnText, turnWord, waitsFor } from './derive'
import { AutomationState, Drift, Gate, HeldBanner, Stopped } from './parts'
import { PlanDetail } from './PlanDetail'
import { PATH, useAutomations } from './store'

function SignOffs({ automation: a }: { automation: AutomationInfo }) {
  const act = useAutomations((s) => s.act)
  if (a.signoffs_needed === 0 && a.signoffs.length === 0) return null
  const cannot = cannotSignText(a.cannot_sign)
  return (
    <section aria-labelledby="signoffs" data-signoffs={`${String(a.signoffs_held)}/${String(a.signoffs_needed)}`} className="flex min-w-0 flex-col items-start gap-2">
      <h2 id="signoffs" className={H2}>
        Sign-offs
      </h2>
      <p className="text-sm">
        {String(a.signoffs_held)} of {String(a.signoffs_needed)}
        {a.spec.mode === 'yolo' && ', each from a workspace admin'}
      </p>
      {a.signoffs.length > 0 && (
        <ul aria-label="Signed off by" className="flex w-full max-w-xl min-w-0 flex-col divide-y divide-border border border-border text-xs">
          {a.signoffs.map((s) => (
            <li key={`${s.user} ${s.at}`} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
              <span className="min-w-0 font-medium break-words">{s.name}</span>
              <span className="text-muted-foreground">
                <Time at={s.at} relative /> at <span className="font-mono">{commitText(s.commit)}</span>
              </span>
              <ExpiryBadge notAfter={s.expires_at} />
            </li>
          ))}
        </ul>
      )}
      {cannot !== null && (
        <p data-cannot-sign={a.cannot_sign} className="text-xs text-muted-foreground">
          {cannot}
        </p>
      )}
      {(cannot === null || a.cannot_sign === 'already_signed') && (
        <Button
          size="sm"
          variant={cannot === null ? 'default' : 'outline'}
          onClick={() => {
            act(a, 'sign_off', PlanDetail)
          }}
        >
          <SealCheckIcon aria-hidden />
          {cannot === null ? 'Review and sign off' : 'Renew your sign-off'}
        </Button>
      )}
    </section>
  )
}

function Turns({ turns }: { turns: readonly AutomationTurn[] }) {
  return (
    <section aria-labelledby="turns" className="flex min-w-0 flex-col gap-2">
      <h2 id="turns" className={H2}>
        History
      </h2>
      <DataTable<AutomationTurn>
        label="Turns"
        rows={turns}
        rowKey={(t) => t.id}
        rowData={(t) => ({ 'data-turn': t.kind })}
        columns={[
          {
            key: 'at',
            header: 'When',
            cell: (t) => (
              <span>
                <Time at={t.last_at} relative />
                {t.count > 1 && (
                  <span className="text-muted-foreground">
                    {' '}
                    (since <Time at={t.at} relative />)
                  </span>
                )}
              </span>
            ),
          },
          {
            key: 'what',
            header: 'What happened',
            className: 'w-[40%]',
            cell: (t) => (
              <span className="break-words">
                {t.run_id === null ? (
                  turnText({ ...t, drift: null })
                ) : (
                  <Link to={`/runs/${t.run_id}`} className={LINK}>
                    {turnText({ ...t, drift: null })}
                  </Link>
                )}
              </span>
            ),
          },
          {
            key: 'result',
            header: 'Result',
            cell: (t) =>
              t.drift ? <Drift counts={t.drift} /> : t.run_state ? <StateBadge state={t.run_state} /> : <span className="text-muted-foreground">nothing ran</span>,
          },
          { key: 'commit', header: 'Commit', className: 'w-24', cell: (t) => <span className="font-mono">{commitText(t.commit)}</span> },
        ]}
        empty={<p className="text-xs text-muted-foreground">It has not taken a turn yet.</p>}
      />
    </section>
  )
}

function Detail({ automation: a, turns }: { automation: AutomationInfo; turns: readonly AutomationTurn[] }) {
  const me = useSession((s) => s.me)
  const act = useAutomations((s) => s.act)
  const held = useAutomations((s) => s.held)
  const report = useAutomations((s) => s.detail?.report ?? null)
  const load = useAutomations((s) => s.load)
  const loadRepos = useRepos((s) => s.load)
  const binding = useRepos((s) => s.bindings.find((b) => b.id === a.spec.binding_id))
  const { workspace, spec } = a
  useEffect(() => {
    load(workspace)
    loadRepos(workspace)
  }, [load, loadRepos, workspace])
  const canAct = canOperate(me, workspace)
  const failedRun = a.pause?.run_id ?? null
  return (
    <>
      <PageHeader
        id="automation-title"
        title={spec.name}
        guide={{ guide: 'automatic-runs' }}
        description={MODES.find((m) => m.mode === spec.mode)?.does ?? ''}
        actions={
          canAct && (
            <>
              {a.state === 'active' && !held && (
                <Button
                  size="sm"
                  onClick={() => {
                    act(a, 'run_now')
                  }}
                >
                  <PlayIcon aria-hidden />
                  {turnWord(spec.mode) === 'check' ? 'Check now' : 'Run now'}
                </Button>
              )}
              {a.state === 'paused' ? (
                resumable(a) && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      act(a, 'resume')
                    }}
                  >
                    <CheckCircleIcon aria-hidden />
                    Resume
                  </Button>
                )
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    act(a, 'pause')
                  }}
                >
                  <PauseIcon aria-hidden />
                  Pause
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  navigate(`${PATH}/${a.id}/edit`)
                }}
              >
                <PencilSimpleIcon aria-hidden />
                Edit
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  act(a, 'delete')
                }}
              >
                <TrashIcon aria-hidden />
                Delete
              </Button>
            </>
          )
        }
      >
        <AutomationState automation={a} />
      </PageHeader>
      {held && <HeldBanner />}
      <Stopped automation={a}>
        {failedRun !== null && (
          <Link to={`/runs/${failedRun}`} className={`${LINK} text-sm`}>
            Open the run that stopped it
          </Link>
        )}
      </Stopped>
      <DetailList label="About this automatic run">
        <DetailRow term="Mode" data="mode">
          {modeLabel(spec.mode)}
        </DetailRow>
        <DetailRow term="Schedule" data="schedule">
          {scheduleText(spec.schedule)}
        </DetailRow>
        <DetailRow term={`Next ${turnWord(spec.mode)}`} data="next">
          {held || a.state !== 'active' ? waitsFor(a.state, held) : <Time at={a.next_at} />}
        </DetailRow>
        <DetailRow term="Hosts" data="hosts">
          {hostsText(spec)}
        </DetailRow>
        <DetailRow term="Profiles" data="profiles">
          {spec.profiles === null ? 'Every profile each host has' : <span className="font-mono break-words">{spec.profiles.join(', ')}</span>}
        </DetailRow>
        <DetailRow term="Repository" data="repository">
          {binding ? (
            <span className="break-all">
              {binding.url} ({binding.branch})
            </span>
          ) : (
            'Unknown'
          )}
        </DetailRow>
        {spec.mode === 'yolo' && (
          <DetailRow term="Last rolled out" data="rolled">
            <span className="font-mono">{a.rolled_commit === null ? 'nothing yet' : commitText(a.rolled_commit)}</span>
          </DetailRow>
        )}
        <DetailRow term="Made by" data="author">
          {a.author_name}
        </DetailRow>
      </DetailList>
      <SignOffs automation={a} />
      {report && <CheckReportView report={report} workspace={workspace} linkRun />}
      <Turns turns={turns} />
      <ConvergePreview />
    </>
  )
}

function Body({ id }: { id: string }) {
  const detail = useAutomations((s) => s.detail)
  const failed = useAutomations((s) => s.detailFailed)
  const watch = useAutomations((s) => s.watch)
  useEffect(() => {
    watch(id)
    return () => {
      watch(null)
    }
  }, [watch, id])
  const shown = detail?.automation.id === id ? detail : null
  return (
    <Page name="automatic-run" labelledBy="automation-title">
      <Link to={PATH} className={`${LINK} inline-flex items-center gap-1 self-start text-xs`}>
        <ArrowLeftIcon aria-hidden />
        Automatic runs
      </Link>
      {shown === null && <PageHeader id="automation-title" title="Automatic run" />}
      {failed && (
        <LoadFailed
          what="automatic run"
          refusal={failed}
          onRetry={() => {
            watch(id)
          }}
        />
      )}
      {shown === null && !failed && <LoadState loading label="Loading the automatic run…" />}
      {shown && <Detail automation={shown.automation} turns={shown.turns} />}
    </Page>
  )
}

export default function AutomationPage({ params }: { params: Params }) {
  return (
    <Gate>
      <Body id={params.id ?? ''} />
    </Gate>
  )
}
