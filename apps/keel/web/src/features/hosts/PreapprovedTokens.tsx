/**
 * Hosts → Join requests → Pre-approved tokens (spec 070 US2, US3 T035 T039). Loaded on demand.
 *
 * A pre-approved token lets the hosts it names join without anyone accepting them: the first key
 * to present a listed name gets it. That trade is stated in full where the token is made, and the
 * server's preview repeats it. A workspace admin creates one from typed names or an inventory
 * group, each name with its profiles (prefilled from the repository's groups, editable), and a
 * lifetime in hours. The token is shown once. The list shows each name's state; a claimed name
 * shows the key, where it came from and when, and links to the host. Retiring asks for a passkey.
 */
import { KeyIcon, PlusIcon, SealCheckIcon, WarningIcon, XCircleIcon } from '@phosphor-icons/react'
import { Button, Checkbox } from '@companion/ui'
import {
  ChipList,
  CopyBlock,
  Dialog,
  EmptyState,
  Field,
  FIELD,
  FIELD_AREA,
  H3,
  LINK,
  LoadFailed,
  LoadState,
  navigate,
  Select,
  STATUS,
  Time,
} from '@companion/ui/kit'
import { useEffect, useId, useState } from 'react'

import { useConverge } from '@/features/converge/store'
import { useCatalog } from '@/features/repository/store'
import { useGovernance } from '@/features/teams/store'
import type { PreapprovedName, PreapprovedNameState, PreapprovedTokenInfo } from '@/protocol/wire'

import { clampHours, DEFAULT_HOURS, MAX_BATCH, MAX_HOURS, MIN_HOURS, PREAPPROVED_WARNING, preapprovedNames, tokenState } from './join'
import { usePreapproved } from './join-store'
import { parseProfiles, useHosts } from './store'

const NAME_TONE: Record<PreapprovedNameState, string> = {
  waiting: 'text-status-warn',
  claimed: 'text-status-ok',
  expired: 'text-muted-foreground',
  retired: 'text-muted-foreground',
}

/** The create form's draft, kept by the section so closing for the preview loses nothing. */
interface Draft {
  text: string
  hours: string
  converge: boolean
  /** Profiles typed for a name, over its suggestion. */
  profiles: Record<string, string>
}

const EMPTY: Draft = { text: '', hours: String(DEFAULT_HOURS), converge: true, profiles: {} }

function Warning() {
  return (
    <p data-preapproved-warning className="flex items-start gap-1.5 border border-status-warn/50 p-2 text-xs text-status-warn">
      <WarningIcon aria-hidden className="mt-0.5 shrink-0" />
      <span className="break-words">{PREAPPROVED_WARNING}</span>
    </p>
  )
}

function CreateDialog({ draft, setDraft, onClose, onSubmit }: { draft: Draft; setDraft: (d: Draft) => void; onClose: () => void; onSubmit: () => void }) {
  const suggestions = usePreapproved((s) => s.suggestions)
  const suggest = usePreapproved((s) => s.suggest)
  const catalog = useCatalog((s) => s.catalog)
  const convergeOff = useConverge((s) => s.disabled)
  const textId = useId()
  const groupId = useId()
  const hoursId = useId()
  const convergeId = useId()
  const parsed = preapprovedNames(draft.text)
  const groups = (catalog?.inventories ?? []).flatMap((inv) => inv.groups.filter((g) => g.hosts.length > 0).map((g) => ({ key: `${inv.path}:${g.name}`, label: `${g.name} (${inv.path})`, hosts: g.hosts })))
  const hours = Number(draft.hours)
  const hoursOk = Number.isInteger(hours) && hours >= MIN_HOURS && hours <= MAX_HOURS
  const profilesOf = (name: string): string[] =>
    draft.profiles[name] !== undefined ? parseProfiles(draft.profiles[name]) : (suggestions[name]?.length ?? 0) > 0 ? (suggestions[name] ?? []) : ['base']
  const missingProfiles = parsed.names.filter((n) => profilesOf(n).length === 0)
  const tooMany = parsed.names.length > MAX_BATCH
  const ok = parsed.names.length > 0 && !tooMany && hoursOk && missingProfiles.length === 0
  const key = parsed.names.join(',')

  useEffect(() => {
    if (key.length > 0) suggest(key.split(','))
  }, [key, suggest])

  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      data-preapproved-create
      title="Create a pre-approved token"
      description="Hosts holding it join under a listed name without anyone accepting them."
      footer={
        <>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form={`${textId}-form`} disabled={!ok}>
            <KeyIcon aria-hidden />
            Preview
          </Button>
        </>
      }
    >
      <form
        id={`${textId}-form`}
        className="flex min-w-0 flex-col gap-3 overflow-y-auto"
        onSubmit={(e) => {
          e.preventDefault()
          if (ok) onSubmit()
        }}
      >
        <Warning />
        <Field
          label="Host names"
          htmlFor={textId}
          hint={
            parsed.invalid.length > 0
              ? `Not valid names: ${parsed.invalid.join(', ')}.`
              : tooMany
                ? `At most ${String(MAX_BATCH)} names.`
                : parsed.repeated.length > 0
                  ? `Listed once: ${parsed.repeated.join(', ')}.`
                  : 'One per line, or separated by commas.'
          }
        >
          <textarea
            id={textId}
            className={`${FIELD_AREA} font-mono`}
            value={draft.text}
            aria-invalid={parsed.invalid.length > 0 || tooMany}
            spellCheck={false}
            onChange={(e) => {
              setDraft({ ...draft, text: e.target.value })
            }}
          />
        </Field>
        {groups.length > 0 && (
          <Field label="Add an inventory group" htmlFor={groupId}>
            <Select
              id={groupId}
              value=""
              onChange={(e) => {
                const g = groups.find((x) => x.key === e.target.value)
                if (!g) return
                const have = new Set(parsed.names)
                const add = g.hosts.filter((h) => !have.has(h))
                setDraft({ ...draft, text: [...parsed.names, ...add].join('\n') })
              }}
            >
              <option value="">Pick a group…</option>
              {groups.map((g) => (
                <option key={g.key} value={g.key}>
                  {g.label}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {parsed.names.length > 0 && (
          <fieldset className="flex min-w-0 flex-col gap-1">
            <legend className={`${H3} mb-1`}>Profiles per host</legend>
            <ul aria-label="Profiles per host" className="flex min-w-0 flex-col gap-1">
              {parsed.names.slice(0, MAX_BATCH).map((name) => (
                <li key={name} data-preapproved-row={name} className="grid min-w-0 gap-1 sm:grid-cols-[minmax(8rem,1fr)_2fr] sm:items-center">
                  <label htmlFor={`${textId}-${name}`} className="font-mono text-xs break-all">
                    {name}
                  </label>
                  <input
                    id={`${textId}-${name}`}
                    className={`${FIELD} font-mono`}
                    value={draft.profiles[name] ?? profilesOf(name).join(', ')}
                    aria-invalid={profilesOf(name).length === 0}
                    aria-label={`Profiles for ${name}`}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => {
                      setDraft({ ...draft, profiles: { ...draft.profiles, [name]: e.target.value } })
                    }}
                  />
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">Prefilled from the repository&apos;s groups where it names the host, else base. The host can still narrow them to what it allows.</p>
          </fieldset>
        )}
        <Field label="Lifetime (hours)" htmlFor={hoursId} hint={hoursOk ? `Between ${String(MIN_HOURS)} and ${String(MAX_HOURS)} hours (7 days).` : `Between ${String(MIN_HOURS)} and ${String(MAX_HOURS)} hours.`}>
          <input
            id={hoursId}
            type="number"
            inputMode="numeric"
            min={MIN_HOURS}
            max={MAX_HOURS}
            step={1}
            className={`${FIELD} w-28`}
            value={draft.hours}
            aria-invalid={!hoursOk}
            onChange={(e) => {
              setDraft({ ...draft, hours: e.target.value })
            }}
            onBlur={() => {
              setDraft({ ...draft, hours: String(clampHours(Number(draft.hours === '' ? Number.NaN : draft.hours))) })
            }}
          />
        </Field>
        {!convergeOff && (
          <div data-auto-converge={draft.converge} className="flex min-w-0 items-start gap-2">
            <Checkbox
              id={convergeId}
              className="mt-0.5"
              checked={draft.converge}
              onCheckedChange={(c) => {
                setDraft({ ...draft, converge: c === true })
              }}
            />
            <label htmlFor={convergeId} className="text-xs break-words">
              <span className="font-medium">Converge each host once it joins.</span>{' '}
              <span className="text-muted-foreground">Keel runs its profile steps through the approval policy.</span>
            </label>
          </div>
        )}
      </form>
    </Dialog>
  )
}

function Secret() {
  const secret = usePreapproved((s) => s.secret)
  const drop = usePreapproved((s) => s.dropSecret)
  if (!secret) return null
  return (
    <div data-preapproved-secret className="flex min-w-0 flex-col gap-2 border border-status-warn/50 p-3">
      <CopyBlock label="Pre-approved join token" value={secret.token} masked data="preapproved-token" />
      <p className="flex items-start gap-1.5 text-xs font-medium text-status-warn">
        <WarningIcon aria-hidden className="mt-0.5 shrink-0" />
        <span className="break-words">Copy it now: Keel will not show it again. Anyone holding it can enrol a listed name.</span>
      </p>
      <div>
        <Button size="sm" onClick={drop}>
          Done
        </Button>
      </div>
    </div>
  )
}

function Name({ name }: { name: PreapprovedName }) {
  const show = useHosts((s) => s.show)
  return (
    <li data-preapproved-name={name.name} data-name-state={name.state} className="flex min-w-0 flex-col gap-1 border-t border-border px-3 py-2 first:border-t-0">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="font-mono text-sm break-all">{name.name}</span>
        <span className={`${STATUS} ${NAME_TONE[name.state]}`}>{name.state}</span>
        <ChipList label={`Profiles for ${name.name}`} items={name.profiles} />
      </div>
      {name.state === 'claimed' && (
        <dl data-claim className="grid min-w-0 grid-cols-1 text-xs sm:grid-cols-[auto_1fr] sm:gap-x-4 sm:gap-y-0.5 [&>dd]:mb-1.5 sm:[&>dd]:mb-0">
          <dt className="text-muted-foreground">Key</dt>
          <dd data-claim-fingerprint className="min-w-0 font-mono break-all">
            {name.fingerprint ?? '—'}
          </dd>
          <dt className="text-muted-foreground">Came from</dt>
          <dd data-claim-source className="min-w-0 font-mono break-all">
            {name.source ?? '—'}
          </dd>
          <dt className="text-muted-foreground">Claimed</dt>
          <dd data-claim-at>{name.claimed_at ? <Time at={name.claimed_at} relative /> : '—'}</dd>
          {name.dropped.length > 0 && (
            <>
              <dt className="text-muted-foreground">Not allowed by the host</dt>
              <dd className="min-w-0 font-mono break-all">{name.dropped.join(', ')}</dd>
            </>
          )}
          {name.host !== null && (
            <>
              <dt className="sr-only">Host</dt>
              <dd className="pt-0.5 sm:col-span-2">
                <button
                  type="button"
                  data-claim-host={name.host}
                  className={LINK}
                  onClick={() => {
                    navigate('/hosts')
                    show(name.host)
                  }}
                >
                  Show host {name.name}
                </button>
              </dd>
            </>
          )}
        </dl>
      )}
    </li>
  )
}

function Token({ token, canAdmin }: { token: PreapprovedTokenInfo; canAdmin: boolean }) {
  const propose = useGovernance((s) => s.propose)
  const focus = usePreapproved((s) => s.focus)
  const state = tokenState(token)
  const focused = focus === token.jti
  return (
    <li
      id={`preapproved-${token.jti}`}
      data-preapproved-token={token.jti}
      data-token-state={state.state}
      data-focused={focused || undefined}
      tabIndex={-1}
      className={`flex min-w-0 scroll-mt-3 flex-col border ${focused ? 'border-primary' : 'border-border'}`}
    >
      <div className="flex min-h-10 min-w-0 flex-wrap items-center gap-2 border-b border-border bg-muted/20 px-3 py-1.5 text-xs">
        <SealCheckIcon aria-hidden className="shrink-0" />
        <span className="font-mono break-all">{token.jti}</span>
        <span className={`${STATUS} ${state.usable ? 'text-status-ok' : 'text-muted-foreground'}`}>{state.state}</span>
        <span className="min-w-0 text-muted-foreground">
          {state.text} ·{' '}
          {state.state === 'retired' && token.retired_at ? (
            <>
              retired <Time at={token.retired_at} relative />
            </>
          ) : (
            <>
              expires <Time at={token.expires_at} relative />
            </>
          )}
          {token.created_by !== null && ` · by ${token.created_by}`}
        </span>
        {canAdmin && state.state === 'active' && (
          <Button
            size="xs"
            variant="ghost"
            className="ml-auto text-status-err"
            aria-label={`Retire ${token.jti}`}
            onClick={() => {
              propose('Retire pre-approved token', { type: 'PreviewPreapprovedTokenRetire', data: { jti: token.jti } })
            }}
          >
            <XCircleIcon aria-hidden />
            Retire
          </Button>
        )}
      </div>
      <ul aria-label={`Names on ${token.jti}`} className="flex min-w-0 flex-col">
        {token.names.map((n) => (
          <Name key={n.name} name={n} />
        ))}
      </ul>
    </li>
  )
}

export default function PreapprovedTokens({ workspace, canAdmin }: { workspace: string; canAdmin: boolean }) {
  const tokens = usePreapproved((s) => s.tokens)
  const loaded = usePreapproved((s) => s.loaded)
  const failed = usePreapproved((s) => s.failed)
  const includeRetired = usePreapproved((s) => s.includeRetired)
  const setIncludeRetired = usePreapproved((s) => s.setIncludeRetired)
  const focus = usePreapproved((s) => s.focus)
  const load = usePreapproved((s) => s.load)
  const keepSecret = usePreapproved((s) => s.keepSecret)
  const suggestions = usePreapproved((s) => s.suggestions)
  const propose = useGovernance((s) => s.propose)
  const [draft, setDraft] = useState<Draft>(EMPTY)
  const [creating, setCreating] = useState(false)
  const retiredId = useId()

  useEffect(() => {
    load(workspace)
  }, [workspace, load])

  useEffect(() => {
    if (focus === null || !loaded) return
    const el = document.getElementById(`preapproved-${focus}`)
    if (el) {
      el.scrollIntoView({ block: 'nearest' })
      el.focus()
    } else if (!includeRetired) {
      // The token may be retired: list those too, and look again when they arrive.
      setIncludeRetired(true)
    }
  }, [focus, loaded, tokens, includeRetired, setIncludeRetired])

  const submit = (): void => {
    const { names } = preapprovedNames(draft.text)
    const hours = clampHours(Number(draft.hours))
    const specs = names.map((name) => ({
      name,
      profiles:
        draft.profiles[name] !== undefined ? parseProfiles(draft.profiles[name]) : (suggestions[name]?.length ?? 0) > 0 ? (suggestions[name] ?? []) : ['base'],
    }))
    setCreating(false)
    propose(
      `Pre-approve ${String(names.length)} ${names.length === 1 ? 'host' : 'hosts'}`,
      {
        type: 'PreviewJoinTokenPreapprove',
        data: draft.converge ? { workspace, expires_in_hours: hours, names: specs } : { workspace, expires_in_hours: hours, names: specs, auto_converge: false },
      },
      (event) => {
        if (event.type === 'PreapprovedTokenSecret') {
          keepSecret({ info: event.data.info, token: event.data.token })
          setDraft(EMPTY)
        }
      },
    )
  }

  return (
    <section aria-labelledby={`${retiredId}-title`} data-preapproved-section className="mt-3 flex min-w-0 flex-col gap-3 border-t border-border pt-5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <h2 id={`${retiredId}-title`} className={H3}>
          Pre-approved tokens
        </h2>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Checkbox
            id={retiredId}
            checked={includeRetired}
            onCheckedChange={(c) => {
              setIncludeRetired(c === true)
            }}
          />
          <label htmlFor={retiredId}>Show retired</label>
        </span>
        {canAdmin && (
          <Button
            size="xs"
            variant="outline"
            className="ml-auto"
            onClick={() => {
              setCreating(true)
            }}
          >
            <PlusIcon aria-hidden />
            Create pre-approved token
          </Button>
        )}
      </div>
      <Secret />
      {failed ? (
        <LoadFailed
          what="pre-approved tokens"
          refusal={failed}
          onRetry={() => {
            load(workspace)
          }}
        />
      ) : !loaded ? (
        <LoadState loading label="Loading pre-approved tokens…" />
      ) : tokens.length === 0 ? (
        <EmptyState title="No pre-approved tokens">Every host that joins waits here for someone to compare its key.</EmptyState>
      ) : (
        <ul aria-label="Pre-approved tokens" className="flex min-w-0 flex-col gap-2">
          {tokens.map((t) => (
            <Token key={t.jti} token={t} canAdmin={canAdmin} />
          ))}
        </ul>
      )}
      {creating && (
        <CreateDialog
          draft={draft}
          setDraft={setDraft}
          onClose={() => {
            setCreating(false)
          }}
          onSubmit={submit}
        />
      )}
    </section>
  )
}
