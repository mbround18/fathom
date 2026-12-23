/**
 * The converge preview (spec 068 contracts/ui.md "Converge preview", T026): what Confirm would run,
 * on which hosts, under which policy. Rows are hosts, columns are step positions; under 640 px each
 * host is a card with its steps as an ordered list. Hosts refused a step are listed with the
 * reason and left out of Confirm. Params and credential names show per job; values never do.
 *
 * In signed mode each step's commit is reviewed on the review page: one passkey assertion per step,
 * all of them listed there together. Confirm here carries no step-up.
 */
import { Button, Checkbox, Switch } from '@companion/ui'
import { Dialog, H3, LoadState } from '@companion/ui/kit'
import { useId } from 'react'

import { confirmLabel, planCounts, policyText } from './derive'
import { PlanView } from './PlanView'
import { useConverge } from './store'

/** Which of the hosts' profiles to run (spec 072): all at first, and always at least one. */
function ProfileChoice() {
  const options = useConverge((s) => s.options)
  const chosen = useConverge((s) => (s.asked?.kind === 'target' ? (s.asked.target.profiles ?? s.options) : null))
  const setProfiles = useConverge((s) => s.setProfiles)
  const id = useId()
  if (options === null || chosen === null || options.length < 2) return null
  return (
    <fieldset data-profile-choice className="flex min-w-0 flex-col gap-1.5 text-xs">
      <legend className={`${H3} mb-1.5`}>Profiles</legend>
      <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-2">
        {options.map((p) => {
          const on = chosen.includes(p)
          const last = on && chosen.length === 1
          return (
            <span key={p} className="flex min-w-0 items-center gap-1.5">
              <Checkbox
                id={`${id}-${p}`}
                checked={on}
                disabled={last}
                aria-describedby={last ? `${id}-last` : undefined}
                onCheckedChange={() => {
                  setProfiles(on ? chosen.filter((c) => c !== p) : [...chosen, p])
                }}
              />
              <label htmlFor={`${id}-${p}`} className="min-w-0 font-mono break-all">
                {p}
              </label>
            </span>
          )
        })}
      </div>
      {chosen.length === 1 && (
        <p id={`${id}-last`} className="text-muted-foreground">
          At least one profile runs.
        </p>
      )}
    </fieldset>
  )
}

export function ConvergePreview() {
  const asked = useConverge((s) => s.asked)
  const plan = useConverge((s) => s.plan)
  // The plan shown may be for the choice before this one: only a token makes it confirmable.
  const ready = useConverge((s) => s.token !== null)
  const error = useConverge((s) => s.error)
  const outdated = useConverge((s) => s.outdated)
  const checkAgain = useConverge((s) => s.checkAgain)
  const confirming = useConverge((s) => s.confirming)
  const confirm = useConverge((s) => s.confirm)
  const close = useConverge((s) => s.close)
  const setCheck = useConverge((s) => s.setCheck)
  const checkId = useId()
  const retry = asked?.kind === 'retry'
  const check = asked?.kind === 'target' ? asked.target.check : (plan?.check ?? false)
  const narrowed = asked?.kind === 'target' && (asked.target.profiles ?? null) !== null
  const counts = plan ? planCounts(plan) : null

  return (
    <Dialog
      open={asked !== null}
      onClose={close}
      size="lg"
      title={retry ? 'Retry failed steps' : 'Run profiles'}
      description={
        plan && ready ? policyText(plan.policy, new Set(plan.hosts.flatMap((h) => h.steps.map((s) => s.job))).size) : error ? 'No plan.' : 'Planning…'
      }
      data-converge-preview={plan && ready ? 'plan' : 'loading'}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button
            data-converge-confirm
            disabled={!plan || !ready || confirming || (counts?.hosts ?? 0) === 0}
            onClick={confirm}
          >
            {plan && ready ? confirmLabel(plan, retry) : retry ? 'Retry' : 'Run profiles'}
          </Button>
        </>
      }
    >
      <>
        {asked?.kind === 'target' && (
          <p className="text-xs text-muted-foreground">Listed in Runs as “converge”.</p>
        )}
        <ProfileChoice />
        {asked?.kind === 'target' && (
          <div className="flex items-center gap-2 text-xs">
            <Switch
              id={checkId}
              checked={check}
              onCheckedChange={(on) => {
                setCheck(on)
              }}
            />
            <label htmlFor={checkId}>Check only (dry run, changes nothing)</label>
          </div>
        )}
        {error && (
          <p role="alert" className="text-xs text-status-err">
            {error}
          </p>
        )}
        {outdated && (
          <div className="flex min-w-0 flex-col items-start gap-2 text-xs">
            <p>The repository has moved on since that check. Check again to see what is pending now.</p>
            <Button size="sm" variant="outline" data-check-again onClick={checkAgain}>
              Check again
            </Button>
          </div>
        )}
        {!plan && !error && <LoadState loading label="Working out the plan…" />}
        {plan && (
          <div aria-busy={!ready} className={`flex min-w-0 flex-col gap-4 ${ready ? '' : 'opacity-60'}`}>
            <PlanView plan={plan} narrowed={narrowed} />
          </div>
        )}
      </>
    </Dialog>
  )
}
