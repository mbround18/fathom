/**
 * Accept selected join requests in one batch (spec 070 US1 T025). Loaded on demand.
 *
 * Each selected request is a row the operator can edit: inventory name, and profiles picked from
 * the host's own allowed list only (the only ones Keel would accept). The prefill says where the
 * profiles came from. Names already hosts, or repeated in the batch, are flagged as they are typed;
 * the server checks again on Preview and may list problems, and then "Accept the other N" sends the
 * batch again skipping those rows. Confirm asks for a passkey when the preview says so.
 *
 * The rows are one list: a table-like grid from 640px, and stacked cards below it.
 */
import { CheckIcon, PencilSimpleIcon, TrashIcon, WarningIcon } from '@phosphor-icons/react'
import { Button, Checkbox } from '@companion/ui'
import { Dialog, FIELD, Fingerprint, PreviewDetails, RefusalText, STATUS } from '@companion/ui/kit'
import { useId } from 'react'

import { useConverge } from '@/features/converge/store'

import { blocksSend, ORIGIN_TEXT, PROBLEM_TEXT, rowProblems, type BatchRow, type RowProblem } from './join'
import { useBulkAccept, type Bulk } from './join-store'
import { useHosts } from './store'

/** Name, fingerprint (wide enough for its shortened value on one line), host's claim, profiles, prefill, remove. */
const GRID = 'sm:grid sm:grid-cols-[minmax(8rem,1.1fr)_12.5rem_minmax(8rem,1fr)_minmax(6rem,0.8fr)_minmax(7rem,0.9fr)_1.75rem] sm:items-start sm:gap-x-4'

/** Small label above a field on phones; read by screen readers only from 640px. */
const CELL_LABEL = 'text-[0.7rem] text-muted-foreground sm:sr-only'

function Row({ row, problem, locked }: { row: BatchRow; problem: RowProblem | null; locked: boolean }) {
  const editRow = useBulkAccept((s) => s.editRow)
  const removeRow = useBulkAccept((s) => s.removeRow)
  const nameId = useId()
  const problemId = useId()
  const label = row.hostname || row.inventoryName
  return (
    <li
      data-batch-row={row.request}
      data-batch-problem={problem ?? undefined}
      className={`flex min-w-0 flex-col gap-2.5 border p-3 sm:border-0 sm:border-t sm:border-border sm:px-3 sm:py-2.5 ${GRID} ${problem ? 'border-status-err/50 bg-status-err/5' : 'border-border'}`}
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <label htmlFor={nameId} className={CELL_LABEL}>
          Inventory name
        </label>
        <input
          id={nameId}
          className={`${FIELD} font-mono`}
          value={row.inventoryName}
          disabled={locked}
          aria-invalid={problem !== null}
          aria-describedby={problem ? problemId : undefined}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            editRow(row.request, { inventoryName: e.target.value.trim() })
          }}
        />
        {problem && (
          <span id={problemId} data-row-problem={problem} className="flex items-start gap-1 pt-0.5 text-xs text-status-err">
            <WarningIcon aria-hidden className="mt-0.5 shrink-0" />
            {PROBLEM_TEXT[problem]}
          </span>
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className={CELL_LABEL}>Key fingerprint</span>
        <span className="min-w-0 font-mono text-xs sm:pt-1.5 [&_code]:break-normal [&_code]:whitespace-nowrap [&>span]:flex-nowrap">
          <Fingerprint value={row.fingerprint} label={`fingerprint of ${label}`} />
        </span>
      </div>
      <div className="flex min-w-0 flex-col gap-0.5 text-xs sm:pt-1.5">
        <span className={CELL_LABEL}>Host says</span>
        <span className="font-mono break-all">{row.hostname || '—'}</span>
        <span className="break-words text-muted-foreground">
          {row.os || '—'} · <span className="font-mono">{row.arch}</span>
        </span>
      </div>
      <fieldset className="flex min-w-0 flex-col gap-1 sm:pt-1.5" disabled={locked}>
        <legend className={CELL_LABEL}>Profiles</legend>
        {row.allowed.length === 0 ? (
          <span className="text-xs text-muted-foreground">The host allows none.</span>
        ) : (
          row.allowed.map((p) => {
            const on = row.profiles.includes(p)
            return (
              <label key={p} className="flex min-w-0 items-center gap-1.5 text-xs">
                <Checkbox
                  checked={on}
                  disabled={locked}
                  aria-label={`${p} for ${row.inventoryName || label}`}
                  onCheckedChange={(c) => {
                    const next = c === true ? row.allowed.filter((a) => a === p || row.profiles.includes(a)) : row.profiles.filter((x) => x !== p)
                    editRow(row.request, { profiles: next })
                  }}
                />
                <span className="font-mono">{p}</span>
              </label>
            )
          })
        )}
      </fieldset>
      <div className="flex min-w-0 flex-col gap-0.5 text-xs sm:pt-1.5">
        <span className={CELL_LABEL}>Prefilled</span>
        <span data-origin={row.origin} className="text-muted-foreground">
          {ORIGIN_TEXT[row.origin]}
        </span>
      </div>
      <div className="flex justify-end sm:justify-center sm:pt-1">
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          className="text-muted-foreground hover:text-status-err"
          disabled={locked}
          aria-label={`Remove ${row.inventoryName || label} from the batch`}
          onClick={() => {
            removeRow(row.request)
          }}
        >
          <TrashIcon aria-hidden />
        </Button>
      </div>
    </li>
  )
}

function describe(b: Bulk): string {
  switch (b.phase) {
    case 'editing':
      return 'Check each name and its profiles. Compare fingerprints with keel-runner fingerprint on each host.'
    case 'checking':
      return 'Asking Keel to check the batch…'
    case 'problems':
      return 'Keel found problems with some rows. Fix them, or accept the others.'
    case 'preview':
    case 'stepping':
      return b.preview?.summary ?? ''
    case 'confirming':
      return 'Accepting…'
    case 'refused':
      return 'Keel refused the batch. Nothing was accepted.'
    case 'done':
      return b.result
        ? `Accepted ${String(b.result.accepted)} ${b.result.accepted === 1 ? 'host' : 'hosts'}${b.result.skipped > 0 ? `, skipped ${String(b.result.skipped)}` : ''}.`
        : 'Done.'
  }
}

export default function BulkAcceptDialog() {
  const bulk = useBulkAccept((s) => s.bulk)
  const close = useBulkAccept((s) => s.close)
  const check = useBulkAccept((s) => s.check)
  const confirm = useBulkAccept((s) => s.confirm)
  const edit = useBulkAccept((s) => s.edit)
  const setConverge = useBulkAccept((s) => s.setConverge)
  const hostNames = useHosts((s) => s.hosts).map((h) => h.inventory_name)
  const convergeOff = useConverge((s) => s.disabled)
  const convergeId = useId()
  if (!bulk) return null

  const local = rowProblems(bulk.rows, hostNames)
  const server = new Map(bulk.problems.map((p) => [p.request, p.problem]))
  const problems = bulk.rows.map((r, i): RowProblem | null => server.get(r.request) ?? local[i] ?? null)
  const blocked = problems.some(blocksSend)
  const failing = bulk.rows.filter((r) => server.has(r.request)).length
  const others = bulk.rows.length - failing
  const locked = bulk.phase !== 'editing' && bulk.phase !== 'problems' && bulk.phase !== 'refused'
  const showTable = bulk.phase !== 'preview' && bulk.phase !== 'confirming' && bulk.phase !== 'done'

  const footer = (() => {
    switch (bulk.phase) {
      case 'done':
        return <Button onClick={close}>Done</Button>
      case 'preview':
      case 'confirming':
      case 'stepping':
        return (
          <>
            <Button type="button" variant="ghost" onClick={edit} disabled={bulk.phase !== 'preview'}>
              <PencilSimpleIcon aria-hidden />
              Back
            </Button>
            <Button disabled={bulk.phase !== 'preview'} onClick={() => void confirm()}>
              <CheckIcon aria-hidden />
              Confirm
            </Button>
          </>
        )
      case 'problems':
        return (
          <>
            <Button type="button" variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button type="button" variant="outline" disabled={blocked || bulk.rows.length === 0} onClick={() => {
              check(false)
            }}>
              Check again
            </Button>
            <Button disabled={others === 0 || blocked} onClick={() => {
              check(true)
            }}>
              Accept the other {String(others)}
            </Button>
          </>
        )
      default:
        return (
          <>
            <Button type="button" variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button disabled={bulk.phase === 'checking' || blocked || bulk.rows.length === 0} onClick={() => {
              check(false)
            }}>
              Preview {String(bulk.rows.length)}
            </Button>
          </>
        )
    }
  })()

  return (
    <Dialog
      open={bulk.phase !== 'stepping'}
      onClose={close}
      size="xl"
      data-bulk-accept={bulk.phase}
      title={`Accept ${String(bulk.rows.length)} ${bulk.rows.length === 1 ? 'host' : 'hosts'}`}
      description={describe(bulk)}
      footer={footer}
    >
      <div className="flex min-w-0 flex-col gap-3 overflow-y-auto">
        {bulk.phase === 'problems' && bulk.problems.length > 0 && (
          <ul aria-label="Problems" data-batch-problems className="flex min-w-0 flex-col gap-1 border border-status-err/40 p-2 text-xs">
            {bulk.problems.map((p) => (
              <li key={p.request} className="flex min-w-0 items-start gap-1.5 text-status-err">
                <WarningIcon aria-hidden className="mt-0.5 shrink-0" />
                <span className="break-words">
                  <span className="font-mono">{p.inventory_name}</span>: {PROBLEM_TEXT[p.problem]}
                </span>
              </li>
            ))}
          </ul>
        )}
        {bulk.preview && (bulk.phase === 'preview' || bulk.phase === 'confirming') && (
          <PreviewDetails preview={bulk.preview} stepUp="Needs your passkey." />
        )}
        {bulk.refusal && <RefusalText refusal={bulk.refusal} />}
        {showTable &&
          (bulk.rows.length === 0 ? (
            <p className="text-xs text-muted-foreground">Nothing left to accept.</p>
          ) : (
            <div className="min-w-0 sm:border sm:border-border">
              <div aria-hidden data-batch-head className={`hidden border-border bg-muted/20 px-3 py-1.5 text-[0.7rem] text-muted-foreground ${GRID}`}>
                <span>Inventory name</span>
                <span>Key fingerprint</span>
                <span>Host says</span>
                <span>Profiles</span>
                <span>Prefilled</span>
                <span className="sr-only">Remove</span>
              </div>
              <ul aria-label="Hosts to accept" className="flex min-w-0 flex-col gap-2 sm:gap-0">
                {bulk.rows.map((r, i) => (
                  <Row key={r.request} row={r} problem={problems[i] ?? null} locked={locked} />
                ))}
              </ul>
            </div>
          ))}
        {!convergeOff && bulk.phase !== 'done' && (
          <div data-auto-converge={bulk.converge} className="flex min-w-0 items-start gap-2">
            <Checkbox
              id={convergeId}
              className="mt-0.5"
              checked={bulk.converge}
              disabled={locked}
              onCheckedChange={(c) => {
                setConverge(c === true)
              }}
            />
            <label htmlFor={convergeId} className="text-xs break-words">
              <span className="font-medium">Converge after accepting.</span>{' '}
              <span className="text-muted-foreground">
                {bulk.converge ? 'Keel runs each host’s profile steps on it, through the approval policy.' : 'Keel waits for someone to converge them.'}
              </span>
            </label>
          </div>
        )}
        {bulk.phase === 'stepping' && <span className={STATUS}>Waiting for your passkey…</span>}
      </div>
    </Dialog>
  )
}
