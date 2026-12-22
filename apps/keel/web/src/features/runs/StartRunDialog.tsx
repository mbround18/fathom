/**
 * Start a job by hand (spec 068 T051, T056, T066; contracts/ui.md "Start dialog"): the job's
 * params (an image digest, or a `choice` listed at the binding's current commit), a Check toggle
 * for a dry run, the hosts it reaches (spec 072), and the credentials the run will be sent. Start hands `PreviewRunStart` to
 * governance, whose change dialog shows the server's preview and confirms it.
 */
import { PlayIcon } from '@phosphor-icons/react'
import { Button, Input, Switch } from '@companion/ui'
import { Dialog, Field, navigate, Select } from '@companion/ui/kit'
import { useId, useLayoutEffect, useState } from 'react'

import { useChange } from '@/app/change/store'
import { useConverge } from '@/features/converge/store'
import type { JobInfo, ParamView } from '@/protocol/wire'

import { useCoveredHosts } from './covered-hosts'
import { HostPicker, type Reach } from './HostPicker'
import { chosenLimit } from './run-hosts'
import { initialParams, paramNames, paramProblem, paramRequired, paramsReady, paramsToSend, requiredMissing } from './run-068'

function ParamField({
  name,
  view,
  value,
  shown,
  onChange,
}: {
  name: string
  view: ParamView
  value: string
  shown: boolean
  onChange: (v: string) => void
}) {
  const id = useId()
  const problem = paramProblem(view, value)
  const stuck = view.kind === 'choice' && (view.unavailable !== null || (view.allowed ?? []).length === 0)
  // A choice that can't be listed says so at once; a value problem waits for a Start attempt.
  const hint = stuck || (shown && problem) ? problem : view.kind === 'oci_digest' ? 'sha256: and 64 hex characters' : null
  const hintId = `${id}-hint`
  // A choice with no default (T074): the job is manual-only, and nothing is picked for the user.
  const required = paramRequired(view)
  const placeholder = stuck ? 'Nothing to pick' : required ? `Choose a ${name}…` : 'Pick a value…'
  return (
    <Field
      label={
        <>
          <span className="font-mono">{name}</span>
          {required && <span className="text-muted-foreground"> (required)</span>}
        </>
      }
      htmlFor={id}
    >
      {view.kind === 'choice' ? (
        <Select
          id={id}
          data-param={name}
          value={value}
          required={required}
          disabled={stuck}
          aria-invalid={shown && problem !== null}
          aria-describedby={hint ? hintId : undefined}
          onChange={(e) => {
            onChange(e.target.value)
          }}
        >
          <option value="">{placeholder}</option>
          {(view.allowed ?? []).map((v) => (
            <option key={v} value={v}>
              {v}
            </option>
          ))}
        </Select>
      ) : (
        <Input
          id={id}
          data-param={name}
          value={value}
          spellCheck={false}
          autoComplete="off"
          className="font-mono"
          placeholder="sha256:…"
          aria-invalid={shown && problem !== null}
          aria-describedby={hint ? hintId : undefined}
          onChange={(e) => {
            onChange(e.target.value)
          }}
        />
      )}
      {hint && (
        <p id={hintId} className={`text-xs ${stuck || shown ? 'text-status-err' : 'text-muted-foreground'}`}>
          {hint}
        </p>
      )}
    </Field>
  )
}

/** Hosts chosen before the dialog opened, and those the job left out of that choice. */
export interface HostChoice {
  chosen: readonly string[]
  leftOut: readonly string[]
}

function Form({
  job,
  workspace,
  hosts,
  onClose,
  onBlocked,
}: {
  job: JobInfo
  workspace: string
  hosts: HostChoice | null
  onClose: () => void
  /** Why Start is off, or `null`. */
  onBlocked: (why: string | null) => void
}) {
  const propose = useChange((s) => s.propose)
  const convergeOff = useConverge((s) => s.disabled)
  const [values, setValues] = useState<Record<string, string>>(() => initialParams(job.params))
  const [check, setCheck] = useState(false)
  const [tried, setTried] = useState(false)
  const checkId = useId()
  const names = paramNames(job.params)
  const [reach, setReach] = useState<Reach>(hosts === null ? 'all' : 'chosen')
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(hosts?.chosen))
  const covered = useCoveredHosts(job, workspace)
  // Only hosts still in the list: one revoked since it was picked is not sent.
  const chosen = chosenLimit((covered.hosts ?? []).map((h) => h.inventory_name).filter((n) => picked.has(n)))
  const problem = reach === 'chosen' && 'problem' in chosen ? chosen.problem : null
  const limit = reach === 'chosen' && 'limit' in chosen ? chosen.limit : null
  const blocked = requiredMissing(job.params, values)
    ? 'Fill in the required parameters.'
    : problem === null
      ? null
      : covered.hosts === null
        ? 'The hosts are not loaded.'
        : problem
  // Layout effect: the footer's Start is disabled before the dialog first paints.
  useLayoutEffect(() => {
    onBlocked(blocked)
  }, [blocked, onBlocked])

  const start = () => {
    // Enter submits a form past a disabled button: a missing choice must never become "all hosts".
    if (problem !== null) return
    if (!paramsReady(job.params, values)) {
      setTried(true)
      return
    }
    onClose()
    propose(
      `${check ? 'Check' : 'Run'} ${job.name}`,
      { type: 'PreviewRunStart', data: { job: job.id, limit, params: paramsToSend(job.params, values), check } },
      // Started: go to the run, as a converge does, rather than leave the person on a Done.
      (event) => {
        if (event.type !== 'Run') return
        useChange.getState().dismiss()
        navigate(`/runs/${event.data.run.id}`)
      },
    )
  }

  return (
    <form
      id="start-run"
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault()
        start()
      }}
    >
      {names.length > 0 && (
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-xs font-medium">Params</legend>
          {names.map((n) => {
            const view = job.params?.[n]
            if (!view) return null
            return (
              <ParamField
                key={n}
                name={n}
                view={view}
                value={values[n] ?? ''}
                shown={tried}
                onChange={(v) => {
                  setValues((s) => ({ ...s, [n]: v }))
                }}
              />
            )
          })}
        </fieldset>
      )}
      <HostPicker
        hosts={covered.hosts}
        failed={covered.failed}
        reach={reach}
        picked={picked}
        leftOut={hosts?.leftOut ?? []}
        problem={problem}
        onReach={setReach}
        onPicked={setPicked}
      />
      {!convergeOff && (
        <div className="flex items-start gap-2 text-xs">
          <Switch
            id={checkId}
            data-check-toggle
            checked={check}
            onCheckedChange={(on) => {
              setCheck(on)
            }}
          />
          <label htmlFor={checkId} className="flex flex-col">
            <span className="font-medium">Check only</span>
            <span className="text-muted-foreground">
              Runs <code className="font-mono">ansible-playbook --check --diff</code>: shows what would change, changes
              nothing.
            </span>
          </label>
        </div>
      )}
      <p data-credentials className="text-xs break-words text-muted-foreground">
        {job.credentials.length === 0 ? (
          'No credentials are sent to the hosts.'
        ) : (
          <>
            Credentials sent: <span className="font-mono text-foreground">{job.credentials.join(', ')}</span>
          </>
        )}
      </p>
    </form>
  )
}

/** The Start dialog for `job`; `null` closes it. */
export function StartRunDialog({
  job,
  workspace,
  hosts = null,
  onClose,
}: {
  job: JobInfo | null
  workspace: string
  /** Hosts to start with, chosen on the Hosts page; `null` starts with all the job covers. */
  hosts?: HostChoice | null
  onClose: () => void
}) {
  // A required choice still empty (T074), or no host chosen, keeps Start disabled; the form says why.
  const [blocked, setBlocked] = useState<string | null>(null)
  return (
    <Dialog
      open={job !== null}
      onClose={onClose}
      title={job ? `Run ${job.name}` : 'Run'}
      description="You review the exact change before anything is sent."
      data-start-run
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          {job !== null && blocked !== null && (
            <span id="start-run-why" className="mr-auto self-center text-xs text-muted-foreground">
              {blocked}
            </span>
          )}
          <Button
            type="submit"
            form="start-run"
            disabled={job !== null && blocked !== null}
            aria-describedby={job !== null && blocked !== null ? 'start-run-why' : undefined}
          >
            <PlayIcon aria-hidden />
            Review run
          </Button>
        </>
      }
    >
      {job && <Form key={job.id} job={job} workspace={workspace} hosts={hosts} onClose={onClose} onBlocked={setBlocked} />}
    </Dialog>
  )
}
