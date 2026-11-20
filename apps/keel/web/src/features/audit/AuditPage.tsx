/**
 * Audit (spec 055 T116): who did what, and when, newest first, as plain sentences
 * (./sentences.ts) that link to the host, run, binding or workspace they touched.
 *
 * It lists the current workspace's log. Owners and admins can switch to every workspace's, Keel's
 * own entries (sign-ins, settings, people) included: `?scope=all`. A kind narrows it: `?kind=`.
 * Both stay in the address, so a view can be linked. A page holds 50 entries; "Show older" reads
 * the next.
 */
import { Badge, Button } from '@companion/ui'
import {
  EmptyState,
  Link,
  LINK,
  LoadFailed,
  LoadState,
  navigate,
  NoMatch,
  Page,
  PageHeader,
  Select,
  Time,
  useSearchParam,
} from '@companion/ui/kit'
import { useCallback, useEffect, useId, useMemo } from 'react'

import { useSession } from '@/app/session-store'
import { CurrentWorkspace } from '@/app/WorkspacePicker'
import { useCurrentWorkspace } from '@/app/workspace-store'
import { canSeeSettings } from '@/features/settings/tabs'
import { useGovernance } from '@/features/teams/store'
import type { AuditEntryInfo } from '@/protocol/wire'

import { describe, KIND_OPTIONS, type Part, type SlugOf } from './sentences'
import { useAudit } from './store'

const SEGMENT =
  'h-7 max-w-[14rem] truncate px-2.5 text-xs text-muted-foreground hover:text-foreground focus-visible:ring-1 ' +
  'focus-visible:ring-accent-neon focus-visible:outline-none aria-pressed:bg-muted aria-pressed:text-foreground'

/** `/audit` with the view's query: `scope=all` and `kind=`, each only when set. */
function auditHref(all: boolean, kind: string | null): string {
  const q = new URLSearchParams()
  if (all) q.set('scope', 'all')
  if (kind !== null) q.set('kind', kind)
  const s = q.toString()
  return s === '' ? '/audit' : `/audit?${s}`
}

/** The current workspace or every workspace, for owners and admins. */
function ScopeFilter({ all, kind, current }: { all: boolean; kind: string | null; current: string | null }) {
  const options = [
    { all: false, label: current ?? 'This workspace' },
    { all: true, label: 'All workspaces' },
  ]
  return (
    <div role="group" aria-label="Show entries from" className="inline-flex max-w-full shrink-0 self-start border border-border">
      {options.map((o) => (
        <button
          key={String(o.all)}
          type="button"
          aria-pressed={all === o.all}
          className={`${SEGMENT} border-l border-border first:border-l-0`}
          onClick={() => {
            navigate(auditHref(o.all, kind), { replace: true })
          }}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

function KindFilter({ all, kind }: { all: boolean; kind: string | null }) {
  const id = useId()
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs">
      <label htmlFor={id} className="shrink-0 text-muted-foreground">
        Kind
      </label>
      <Select
        id={id}
        dense
        className="min-w-0 max-w-[16rem]"
        value={kind ?? ''}
        onChange={(e) => {
          navigate(auditHref(all, e.target.value === '' ? null : e.target.value), { replace: true })
        }}
      >
        <option value="">All kinds</option>
        {KIND_OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </Select>
    </div>
  )
}

function Sentence({ parts }: { parts: readonly Part[] }) {
  return (
    <>
      {parts.map((p, i) =>
        p.to ? (
          <Link key={i} to={p.to} className={`${LINK} break-words`}>
            {p.text}
          </Link>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  )
}

function Row({ entry, slugOf, all }: { entry: AuditEntryInfo; slugOf: SlugOf; all: boolean }) {
  const parts = useMemo(() => describe(entry, slugOf), [entry, slugOf])
  const denied = entry.decision === 'denied'
  return (
    <li
      data-audit-kind={entry.action}
      data-audit-decision={entry.decision}
      className="flex flex-col gap-0.5 border-b border-border py-2.5 last:border-b-0 sm:flex-row sm:items-baseline sm:gap-4"
    >
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums sm:w-32">
        <Time at={entry.at} relative />
      </span>
      <span className="min-w-0 flex-1 text-sm">
        {denied && (
          <Badge variant="destructive" className="mr-1.5 align-middle">
            refused
          </Badge>
        )}
        <Sentence parts={parts} />
        {all && entry.workspace_name !== null && (
          <span className="text-muted-foreground"> · {entry.workspace_name}</span>
        )}
      </span>
    </li>
  )
}

export default function AuditPage() {
  const items = useAudit((s) => s.items)
  const loaded = useAudit((s) => s.loaded)
  const failed = useAudit((s) => s.failed)
  const next = useAudit((s) => s.next)
  const loadingMore = useAudit((s) => s.loadingMore)
  const loadAudit = useAudit((s) => s.load)
  const more = useAudit((s) => s.more)
  const role = useSession((s) => s.me?.instance_role)
  const admin = canSeeSettings(role)
  const scope = useSearchParam('scope')
  const all = admin && scope === 'all'
  const kindParam = useSearchParam('kind')
  const kind = kindParam !== null && KIND_OPTIONS.some((o) => o.value === kindParam) ? kindParam : null
  const current = useCurrentWorkspace()
  const workspaces = useGovernance((s) => s.workspaces)

  const slugOf = useCallback<SlugOf>((id) => workspaces?.find((w) => w.id === id)?.slug ?? null, [workspaces])
  // The current workspace's log, unless every workspace's is shown.
  const load = useCallback(
    (ws: string) => {
      if (!all) loadAudit(ws, kind)
    },
    [all, kind, loadAudit],
  )
  useEffect(() => {
    if (all) loadAudit(null, kind)
  }, [all, kind, loadAudit])
  const retry = () => {
    if (all) loadAudit(null, kind)
    else if (current) loadAudit(current.id, kind)
  }
  const ready = all || current !== null

  return (
    <Page name="audit" labelledBy="audit-title">
      <PageHeader
        id="audit-title"
        title="Audit"
        description={
          all
            ? 'Who did what in every workspace and across Keel, newest first.'
            : 'Who did what in this workspace, newest first.'
        }
      >
        {!all && <CurrentWorkspace load={load} />}
      </PageHeader>
      {ready && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {admin && <ScopeFilter all={all} kind={kind} current={current?.name ?? null} />}
          <KindFilter all={all} kind={kind} />
        </div>
      )}
      {ready && failed && <LoadFailed what="the audit log" refusal={failed} onRetry={retry} />}
      {ready && !failed && !loaded && <LoadState loading label="Loading the audit log…" />}
      {ready && !failed && loaded && items.length === 0 && kind !== null && (
        <NoMatch
          what="entries"
          message="No entries of this kind."
          onClear={() => {
            navigate(auditHref(all, null), { replace: true })
          }}
        />
      )}
      {ready && !failed && loaded && items.length === 0 && kind === null && (
        <EmptyState
          page="audit"
          title="Nothing recorded yet"
          reason="Every change, approval and refusal is recorded here as it happens."
          guide={{ guide: 'audit' }}
        />
      )}
      {ready && !failed && items.length > 0 && (
        <section aria-label="Audit log" className="flex flex-col">
          <ol className="flex flex-col">
            {items.map((e) => (
              <Row key={e.seq} entry={e} slugOf={slugOf} all={all} />
            ))}
          </ol>
          {next !== null ? (
            <Button variant="outline" size="sm" className="mt-3 self-start" disabled={loadingMore} onClick={more}>
              {loadingMore ? 'Loading…' : 'Show older'}
            </Button>
          ) : (
            <p className="mt-3 text-xs text-muted-foreground">That is the whole log.</p>
          )}
        </section>
      )}
    </Page>
  )
}
