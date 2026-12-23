/**
 * The hosts a run started by hand reaches (spec 072 FR-011): all the job covers, or chosen ones.
 */
import { Checkbox } from '@companion/ui'
import { LoadState, RefusalText } from '@companion/ui/kit'
import { useId } from 'react'

import type { Refusal } from '@/app/load'
import type { HostInfo } from '@/protocol/wire'

export type Reach = 'all' | 'chosen'

/** What the picker calls its hosts, for the thing they are picked for. */
export interface HostPickerWords {
  all: string
  none: string
  list: string
}

const JOB_WORDS: HostPickerWords = {
  all: 'All hosts the job covers',
  none: 'No enrolled host has one of this job’s profiles.',
  list: 'Hosts to run on',
}

export function HostPicker({
  hosts,
  failed,
  reach,
  picked,
  leftOut,
  problem,
  words = JOB_WORDS,
  onReach,
  onPicked,
}: {
  hosts: HostInfo[] | null
  failed: Refusal | null
  reach: Reach
  picked: ReadonlySet<string>
  leftOut: readonly string[]
  problem: string | null
  words?: HostPickerWords
  onReach: (reach: Reach) => void
  onPicked: (names: ReadonlySet<string>) => void
}) {
  const id = useId()
  const radio = (value: Reach, label: string) => (
    <div className="flex min-w-0 items-center gap-2">
      <input
        id={`${id}-${value}`}
        type="radio"
        name={`${id}-reach`}
        className="accent-primary"
        checked={reach === value}
        onChange={() => {
          onReach(value)
        }}
      />
      <label htmlFor={`${id}-${value}`}>{label}</label>
    </div>
  )
  return (
    <fieldset data-run-hosts className="flex min-w-0 flex-col gap-1.5 text-xs">
      <legend className="mb-1 font-medium">Hosts</legend>
      {radio('all', `${words.all}${hosts ? ` (${String(hosts.length)})` : ''}`)}
      {radio('chosen', 'Chosen hosts')}
      {reach === 'chosen' && (
        <div className="flex min-w-0 flex-col gap-1.5 pl-5">
          {failed && <RefusalText refusal={failed} lead="Hosts could not be read." />}
          {!failed && hosts === null && <LoadState loading label="Loading hosts…" />}
          {hosts?.length === 0 && <p className="text-muted-foreground">{words.none}</p>}
          {hosts !== null && hosts.length > 0 && (
            <ul aria-label={words.list} className="flex max-h-48 min-w-0 flex-col gap-2 overflow-y-auto border border-border p-2">
              {hosts.map((h) => (
                <li key={h.id} className="flex min-w-0 items-center gap-2">
                  <Checkbox
                    id={`${id}-${h.id}`}
                    checked={picked.has(h.inventory_name)}
                    onCheckedChange={(on) => {
                      const next = new Set(picked)
                      if (on === true) next.add(h.inventory_name)
                      else next.delete(h.inventory_name)
                      onPicked(next)
                    }}
                  />
                  <label htmlFor={`${id}-${h.id}`} className="min-w-0 font-mono break-all">
                    {h.inventory_name}
                  </label>
                  {h.state !== 'online' && <span className="text-muted-foreground">{h.state}</span>}
                </li>
              ))}
            </ul>
          )}
          {hosts !== null && problem && (
            <p data-hosts-problem className="text-status-err">
              {problem}
            </p>
          )}
        </div>
      )}
      {leftOut.length > 0 && (
        <p data-left-out className="break-words text-muted-foreground">
          Left out, because the job doesn’t cover {leftOut.length === 1 ? 'it' : 'them'}:{' '}
          <span className="font-mono text-foreground">{leftOut.join(', ')}</span>
        </p>
      )}
    </fieldset>
  )
}
