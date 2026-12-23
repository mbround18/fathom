/**
 * Makes or edits an automatic run (spec 073): what it covers, which mode, when, and how long a
 * sign-off lasts. The server's preview shows the plan and the next turn before anything is saved.
 */
import { ArrowLeftIcon } from '@phosphor-icons/react'
import { Button, Checkbox, Input } from '@companion/ui'
import { Field, H2, Link, LINK, LoadFailed, LoadState, navigate, Page, PageHeader, Select, type Params } from '@companion/ui/kit'
import { useEffect, useId, useState, type ReactNode } from 'react'

import { loadList, type Refusal } from '@/app/load'
import { useSession } from '@/app/session-store'
import { CurrentWorkspace } from '@/app/WorkspacePicker'
import { useCurrentWorkspace } from '@/app/workspace-store'
import { useRepos } from '@/features/bindings/store'
import { canOperate } from '@/features/hosts/workspaces'
import { HostPicker, type HostPickerWords } from '@/features/runs/HostPicker'
import type { AutomationInfo, HostInfo } from '@/protocol/wire'

import { DAYS, draftOf, draftProblems, emptyDraft, MODES, plural, specOf, UNIT_MINUTES, type Draft, type DraftField } from './derive'
import { Gate } from './parts'
import { PlanDetail, YoloWarning } from './PlanDetail'
import { PATH, useAutomations } from './store'

const WORDS: HostPickerWords = {
  all: 'All enrolled hosts, including ones added later',
  none: 'No host is enrolled in this workspace yet.',
  list: 'Hosts to cover',
}

const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

/** The workspace's enrolled hosts, read here: the Hosts page's own list may be filtered. */
function useEnrolled(workspace: string): { hosts: HostInfo[] | null; failed: Refusal | null } {
  const [state, setState] = useState<{ hosts: HostInfo[] | null; failed: Refusal | null }>({ hosts: null, failed: null })
  useEffect(() => {
    let live = true
    loadList(
      { type: 'ListHosts', data: { workspace, profile: null, drift: null, changed_outside: null } },
      (e) => (e.type === 'Hosts' ? e.data.items : undefined),
      {
        loaded: (all) => {
          const hosts = all
            .filter((h) => h.state !== 'revoked')
            .sort((a, b) => a.inventory_name.localeCompare(b.inventory_name))
          if (live) setState({ hosts, failed: null })
        },
        failed: (failed) => {
          if (live) setState({ hosts: null, failed })
        },
      },
    )
    return () => {
      live = false
    }
  }, [workspace])
  return state
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId()
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-3 border-t border-border pt-4">
      <h2 id={id} className={H2}>
        {title}
      </h2>
      {children}
    </section>
  )
}

function Problem({ id, text }: { id: string; text: string | undefined }) {
  return text === undefined ? null : (
    <p id={id} role="alert" className="text-xs text-status-err">
      {text}
    </p>
  )
}

/** One of a few choices, its whole row a target. */
function Choice({
  group,
  value,
  checked,
  label,
  hint,
  onPick,
}: {
  group: string
  value: string
  checked: boolean
  label: string
  hint?: string
  onPick: () => void
}) {
  const id = useId()
  return (
    <div
      data-choice={value}
      className={`relative flex min-w-0 items-start gap-2 border px-3 py-2 text-sm ${checked ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/50'}`}
    >
      <input
        id={id}
        type="radio"
        name={group}
        className="relative z-10 mt-1 shrink-0 accent-primary"
        checked={checked}
        aria-describedby={hint === undefined ? undefined : `${id}-hint`}
        onChange={onPick}
      />
      <div className="min-w-0">
        <label htmlFor={id} className="font-medium after:absolute after:inset-0 after:cursor-pointer after:content-['']">
          {label}
        </label>
        {hint !== undefined && (
          <p id={`${id}-hint`} className="text-xs text-muted-foreground">
            {hint}
          </p>
        )}
      </div>
    </div>
  )
}

function Tick({ checked, set, children }: { checked: boolean; set: (on: boolean) => void; children: ReactNode }) {
  const id = useId()
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={(c) => {
          set(c === true)
        }}
      />
      <label htmlFor={id} className="min-w-0 break-words">
        {children}
      </label>
    </div>
  )
}

const toggled = <T,>(list: readonly T[], item: T, on: boolean): T[] =>
  on ? [...list.filter((x) => x !== item), item] : list.filter((x) => x !== item)

function Form({ workspace, editing, hosts, hostsFailed }: {
  workspace: string
  editing: AutomationInfo | null
  hosts: HostInfo[] | null
  hostsFailed: Refusal | null
}) {
  const id = useId()
  const bindings = useRepos((s) => s.bindings)
  const save = useAutomations((s) => s.save)
  const primary = useCurrentWorkspace()?.primary_binding ?? null
  const [draft, setDraft] = useState<Draft>(() =>
    editing
      ? draftOf(editing.spec, new Map(hosts?.map((h) => [h.id, h.inventory_name])), browserZone())
      : emptyDraft(primary ?? (bindings.length === 1 ? (bindings[0]?.id ?? '') : ''), browserZone()),
  )
  const [asked, setAsked] = useState(false)
  const change = (part: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...part }))
  }

  const found = draftProblems(draft)
  if (draft.reach === 'chosen' && hosts === null) found.hosts = 'The hosts are not loaded.'
  const problem = (field: DraftField) => (asked ? found[field] : undefined)
  const invalid = (field: DraftField) =>
    problem(field) === undefined ? {} : { 'aria-invalid': true, 'aria-describedby': `${id}-${field}-problem` }

  const choices = [...new Set([...(hosts ?? []).flatMap((h) => h.profiles), ...(editing?.spec.profiles ?? [])])].sort()
  const zones = [...new Set([draft.timezone, browserZone(), 'UTC', ...Intl.supportedValuesOf('timeZone')])]
  const known = new Set(hosts?.map((h) => h.id))
  const gone =
    editing?.spec.hosts.kind === 'hosts' && hosts !== null ? editing.spec.hosts.ids.filter((h) => !known.has(h)).length : 0

  const submit = () => {
    setAsked(true)
    const first = (['name', 'binding', 'hosts', 'profiles', 'schedule', 'signoff'] as const).find((f) => found[f] !== undefined)
    if (first !== undefined) {
      document.getElementById(`${id}-${first}`)?.focus()
      return
    }
    save(workspace, editing?.id ?? null, specOf(draft, new Map(hosts?.map((h) => [h.inventory_name, h.id]))), PlanDetail)
  }

  return (
    <form
      aria-label={editing ? 'Edit automatic run' : 'New automatic run'}
      noValidate
      className="relative flex max-w-2xl min-w-0 flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <Field label="Name" htmlFor={`${id}-name`}>
        <Input
          id={`${id}-name`}
          value={draft.name}
          maxLength={64}
          autoComplete="off"
          placeholder="Nightly drift check"
          {...invalid('name')}
          onChange={(e) => {
            change({ name: e.target.value })
          }}
        />
        <Problem id={`${id}-name-problem`} text={problem('name')} />
      </Field>

      <Section title="What it does">
        <fieldset className="flex min-w-0 flex-col gap-2">
          <legend className="sr-only">Mode</legend>
          {MODES.map((m) => (
            <Choice
              key={m.mode}
              group={`${id}-mode`}
              value={m.mode}
              checked={draft.mode === m.mode}
              label={m.label}
              hint={m.does}
              onPick={() => {
                change({ mode: m.mode })
              }}
            />
          ))}
        </fieldset>
        {draft.mode === 'yolo' && <YoloWarning />}
      </Section>

      <Section title="What it covers">
        <Field label="Repository" htmlFor={`${id}-binding`}>
          <Select
            id={`${id}-binding`}
            value={draft.binding}
            {...invalid('binding')}
            onChange={(e) => {
              change({ binding: e.target.value })
            }}
          >
            <option value="">Choose a repository</option>
            {bindings.map((b) => (
              <option key={b.id} value={b.id}>
                {b.url} ({b.branch})
              </option>
            ))}
          </Select>
          <Problem id={`${id}-binding-problem`} text={problem('binding')} />
        </Field>
        <div id={`${id}-hosts`} tabIndex={-1} className="min-w-0 outline-none">
          <HostPicker
            hosts={hosts}
            failed={hostsFailed}
            reach={draft.reach}
            picked={draft.picked}
            leftOut={[]}
            problem={problem('hosts') ?? null}
            words={WORDS}
            onReach={(reach) => {
              change({ reach })
            }}
            onPicked={(picked) => {
              change({ picked })
            }}
          />
          {gone > 0 && (
            <p data-hosts-gone className="mt-1 text-xs text-status-warn">
              {plural(gone, 'host')} it covered {gone === 1 ? 'is' : 'are'} no longer enrolled and will be left out when you save.
            </p>
          )}
        </div>
        <fieldset id={`${id}-profiles`} tabIndex={-1} className="flex min-w-0 flex-col gap-1.5 text-xs outline-none">
          <legend className="mb-1 font-medium">Profiles</legend>
          <Tick
            checked={draft.profiles === null}
            set={(all) => {
              change({ profiles: all ? null : [] })
            }}
          >
            Every profile each host has
          </Tick>
          {draft.profiles !== null && (
            <div className="flex min-w-0 flex-col gap-1.5 pl-6">
              {choices.length === 0 && <p className="text-muted-foreground">No enrolled host has a profile yet.</p>}
              {choices.map((p) => (
                <Tick
                  key={p}
                  checked={draft.profiles?.includes(p) ?? false}
                  set={(on) => {
                    change({ profiles: toggled(draft.profiles ?? [], p, on).sort() })
                  }}
                >
                  <span className="font-mono">{p}</span>
                </Tick>
              ))}
            </div>
          )}
          <Problem id={`${id}-profiles-problem`} text={problem('profiles')} />
        </fieldset>
      </Section>

      <Section title={draft.mode === 'auto' ? 'When it runs' : 'When it checks'}>
        <fieldset id={`${id}-schedule`} tabIndex={-1} className="flex min-w-0 flex-col gap-2 text-sm outline-none">
          <legend className="sr-only">Schedule</legend>
          <div className="grid min-w-0 gap-2 sm:grid-cols-2">
            <Choice
              group={`${id}-when`}
              value="every"
              checked={draft.when === 'every'}
              label="Every so often"
              onPick={() => {
                change({ when: 'every' })
              }}
            />
            <Choice
              group={`${id}-when`}
              value="weekly"
              checked={draft.when === 'weekly'}
              label="On chosen days"
              onPick={() => {
                change({ when: 'weekly' })
              }}
            />
          </div>
          {draft.when === 'every' ? (
            <div className="flex min-w-0 items-center gap-2">
              <label htmlFor={`${id}-every`}>Every</label>
              <Input
                id={`${id}-every`}
                type="number"
                inputMode="numeric"
                min={1}
                className="w-20"
                value={draft.every}
                {...invalid('schedule')}
                onChange={(e) => {
                  change({ every: e.target.value })
                }}
              />
              <Select
                aria-label="Unit"
                className="w-auto"
                value={draft.unit}
                onChange={(e) => {
                  change({ unit: e.target.value as keyof typeof UNIT_MINUTES })
                }}
              >
                {Object.keys(UNIT_MINUTES).map((u) => (
                  <option key={u}>{u}</option>
                ))}
              </Select>
            </div>
          ) : (
            <>
              <div role="group" aria-label="Days" className="flex min-w-0 flex-wrap gap-x-4 gap-y-2">
                {DAYS.map((d) => (
                  <Tick
                    key={d.day}
                    checked={draft.days.includes(d.day)}
                    set={(on) => {
                      change({ days: toggled(draft.days, d.day, on) })
                    }}
                  >
                    <abbr title={d.long} className="no-underline">
                      {d.short}
                    </abbr>
                  </Tick>
                ))}
              </div>
              <div className="grid min-w-0 gap-3 sm:grid-cols-[8rem_1fr]">
                <Field label="Time" htmlFor={`${id}-time`}>
                  <Input
                    id={`${id}-time`}
                    type="time"
                    value={draft.time}
                    {...invalid('schedule')}
                    onChange={(e) => {
                      change({ time: e.target.value })
                    }}
                  />
                </Field>
                <Field label="Time zone" htmlFor={`${id}-zone`}>
                  <Select
                    id={`${id}-zone`}
                    value={draft.timezone}
                    onChange={(e) => {
                      change({ timezone: e.target.value })
                    }}
                  >
                    {zones.map((z) => (
                      <option key={z}>{z}</option>
                    ))}
                  </Select>
                </Field>
              </div>
            </>
          )}
          <Problem id={`${id}-schedule-problem`} text={problem('schedule')} />
        </fieldset>
      </Section>

      <Section title="Sign-off">
        <Field
          label="Days a sign-off lasts"
          htmlFor={`${id}-signoff`}
          hint={
            draft.mode === 'dry_run'
              ? 'A dry run needs a sign-off only when an approval policy covers checks.'
              : 'When it runs out, the automatic run pauses until someone signs it off again.'
          }
        >
          <Input
            id={`${id}-signoff`}
            type="number"
            inputMode="numeric"
            min={1}
            max={365}
            className="w-24"
            value={draft.signoffDays}
            {...invalid('signoff')}
            onChange={(e) => {
              change({ signoffDays: e.target.value })
            }}
          />
          <Problem id={`${id}-signoff-problem`} text={problem('signoff')} />
        </Field>
      </Section>

      <div className="flex flex-wrap gap-2 border-t border-border pt-4">
        <Button type="submit">Preview</Button>
        <Button
          type="button"
          variant="ghost"
          onClick={() => {
            navigate(editing ? `${PATH}/${editing.id}` : PATH)
          }}
        >
          Cancel
        </Button>
      </div>
    </form>
  )
}

/** Waits for what the form's first values need, so none of them change under the person. */
function Ready({ workspace, id }: { workspace: string; id: string | null }) {
  const me = useSession((s) => s.me)
  const { hosts, failed } = useEnrolled(workspace)
  const loaded = useRepos((s) => s.loaded.bindings)
  const reposFailed = useRepos((s) => s.failed.bindings)
  const loadRepos = useRepos((s) => s.load)
  const watch = useAutomations((s) => s.watch)
  const detail = useAutomations((s) => s.detail)
  const detailFailed = useAutomations((s) => s.detailFailed)
  // The answer that opened the form stays its start: a pushed change must not reset what was typed.
  useEffect(() => {
    loadRepos(workspace)
  }, [loadRepos, workspace])
  useEffect(() => {
    watch(id)
    return () => {
      watch(null)
    }
  }, [watch, id])

  if (!canOperate(me, workspace))
    return <p className="text-sm">You need the operate permission in this workspace to make or edit automatic runs.</p>
  if (detailFailed)
    return (
      <LoadFailed
        what="automatic run"
        refusal={detailFailed}
        onRetry={() => {
          watch(id)
        }}
      />
    )
  if (reposFailed)
    return (
      <LoadFailed
        what="repositories"
        refusal={reposFailed}
        onRetry={() => {
          loadRepos(workspace)
        }}
      />
    )
  const editing = id === null ? null : detail?.automation.id === id ? detail.automation : undefined
  if (!loaded || editing === undefined || (hosts === null && failed === null))
    return <LoadState loading label="Loading the form…" />
  return <Form key={id ?? 'new'} workspace={workspace} editing={editing} hosts={hosts} hostsFailed={failed} />
}

const nothing = () => undefined

export default function EditorPage({ params }: { params: Params }) {
  const workspace = useCurrentWorkspace()
  const id = params.id ?? null
  return (
    <Gate>
      <Page name="automatic-run-editor" labelledBy="automation-editor-title">
        <Link to={id === null ? PATH : `${PATH}/${id}`} className={`${LINK} inline-flex items-center gap-1 self-start text-xs`}>
          <ArrowLeftIcon aria-hidden />
          {id === null ? 'Automatic runs' : 'Back to the automatic run'}
        </Link>
        <PageHeader
          id="automation-editor-title"
          title={id === null ? 'New automatic run' : 'Edit automatic run'}
          guide={{ guide: 'automatic-runs', anchor: 'create-one' }}
          description="Nothing is saved until you have seen the plan and confirmed it."
        >
          <CurrentWorkspace load={nothing} />
        </PageHeader>
        {workspace && <Ready key={workspace.id} workspace={workspace.id} id={id} />}
      </Page>
    </Gate>
  )
}
