/**
 * Hosts (spec 055 US7, T088; spec 060 US1): the workspace's enrolled hosts with their state,
 * revoking one, and the SSH CA line runners pin as `keel_runner_host_ca`. Enrolling a host opens the
 * Enroll dialog from the header, offered when the caller can operate on some workspace.
 *
 * Spec 066 T053: Add host (into the repository inventory, then enroll), each host's inventory
 * status, its age key, and Propose sops recipient for a workspace admin when no `.sops.yaml` rule
 * names that key yet.
 *
 * Spec 067 US3 (T034): once the workspace has zones, hosts are grouped by zone (`direct` first),
 * each group headed by its relays as chips; the Path column says how each host reaches Keel; the
 * inspector shows the host's zone and path, with Change zone for a workspace admin.
 * Spec 068 T028: a Converge column, "Converge…" on a selection of hosts, and in a host's panel a
 * Converge button and its last converge (features/converge/HostConverge.tsx).
 * Spec 072: "Run profiles…" and "Upgrade…" on a selection and in the panel, and the sync line.
 * Spec 067 US5 (T043): the host's panel asks it typed questions (./QueriesPanel.tsx).
 */
import { CertificateIcon, DesktopTowerIcon, DoorOpenIcon, KeyIcon, ShareNetworkIcon, PlusIcon, XIcon } from '@phosphor-icons/react'
import { Button, Checkbox } from '@companion/ui'
import {
  CopyBlock,
  DataTable,
  EmptyState,
  emptyVariant,
  ErrorLine as Alert,
  Fingerprint,
  H2,
  H3,
  LABEL,
  Link,
  LINK,
  LoadFailed,
  LoadState,
  navigate,
  NoMatch,
  Page,
  PageHeader,
  SectionIntro,
  STATUS,
  Tabs,
  TermTip,
  Time,
  useReveal,
  formatUtc,
  useSearchParam,
  type Column,
  type TabItem,
} from '@companion/ui/kit'
import { lazy, Suspense, useEffect, useId, useMemo, useState, type ReactNode } from 'react'

import { useChange } from '@/app/change/store'
import { useOpenFromAddress } from '@/app/deep-link'
import { useFlag } from '@/app/flags'
import { useSession } from '@/app/session-store'
import { CurrentWorkspace } from '@/app/WorkspacePicker'
import { useCurrentWorkspace } from '@/app/workspace-store'
import { keyInRules } from '@/features/repository/catalog'
import { ChangeOutcomeView } from '@/features/repository/ChangeOutcomeView'
import { useCatalog } from '@/features/repository/store'
import { SyncLine } from '@/features/repository/SyncLine'
import { UpgradeHosts } from '@/features/runs/UpgradeHosts'
import { useRelays } from '@/features/settings/relays-store'
import { ConvergePreview } from '@/features/converge/ConvergePreview'
import { ConvergeCell, ConvergeSelected, HostConverge } from '@/features/converge/HostConverge'
import type { ChangeOutcome, HostInfo, HostStatus } from '@/protocol/wire'

import { AddHostDialog } from './AddHostDialog'
import { useAddHost } from './add-host-store'
import { EnrollDialog } from './EnrollDialog'
import { ProfilesCard, ProfilesDialog, SuggestionDot } from './HostProfiles'
import { useEnroll } from './enroll-store'
import { QueriesPanel } from './QueriesPanel'
import { groupHosts, hasZones } from './reach'
import { useHosts } from './store'
import { canAdminister, canOperate, useWorkspaces } from './workspaces'
import { HostZone, PathCell, ZoneHeader } from './ZoneParts'

const JoinRequestsTab = lazy(() => import('./JoinRequestsTab'))
const EnrollmentTab = lazy(() => import('./EnrollmentTab'))
const RelaysTab = lazy(() => import('@/features/settings/RelaysTab'))

/**
 * The Hosts page's tabs: the list, hosts asking to join (`?tab=join`), how hosts get in
 * (`?tab=enrollment`: join token and pre-approved tokens) and zones and relays
 * (`?tab=relays`). Enrollment is for anyone who may operate the workspace, Relays for its admins;
 * a tab this person can't see falls back to the list.
 */
type HostsTab = 'hosts' | 'join' | 'enrollment' | 'relays'

function hostsTab(asked: string | null, visible: readonly HostsTab[]): HostsTab {
  return visible.find((t) => t === asked) ?? 'hosts'
}

function navigateTab(tab: HostsTab): void {
  navigate(tab === 'hosts' ? '/hosts' : `/hosts?tab=${tab}`, { replace: true })
}

function tone(state: HostStatus): string {
  switch (state) {
    case 'online':
      return 'text-status-ok'
    case 'revoked':
      return 'text-status-err'
    default:
      return 'text-muted-foreground'
  }
}

function StateBadge({ state }: { state: HostStatus }) {
  return <span className={`${STATUS} ${tone(state)}`}>{state}</span>
}

/**
 * The runner's build: its version, then the commit it was built from, muted (`0.1.0+13aab2b1`).
 * Every build of one version reports the same number, so the commit is what shows a rollout.
 */
function RunnerVersion({ version }: { version: string | null }) {
  if (!version) return <span className="text-muted-foreground">—</span>
  const at = version.indexOf('+')
  if (at < 0) return <span className="whitespace-nowrap">{version}</span>
  return (
    <span className="whitespace-nowrap" title={version}>
      {version.slice(0, at)}
      <span className="font-mono text-muted-foreground">{version.slice(at)}</span>
    </span>
  )
}

/** The host reported a run Keel did not make (058 A2). */
function ChangedBadge() {
  return (
    <span
      data-changed-outside
      title="The host reported an ansible-playbook run that Keel did not make."
      className="border border-status-warn/50 px-1.5 text-xs font-medium whitespace-nowrap text-status-warn"
    >
      Changed outside Keel
    </span>
  )
}

/** The host joined under a pre-approved token, with nobody checking its key (spec 070 FR-012). */
function PreapprovedBadge({ by }: { by: string }) {
  return (
    <span
      data-preapproved-by={by}
      title="Joined with a pre-approved token: no one compared its key before it was let in."
      className="border border-border px-1.5 text-xs whitespace-nowrap text-muted-foreground"
    >
      pre-approved by {by}
    </span>
  )
}

/** The primary repository's inventory does not list the host yet (spec 066). */
function PendingInventoryBadge() {
  return (
    <span
      data-pending-inventory
      title="The primary repository's inventory does not list this host yet."
      className="border border-status-warn/50 px-1.5 text-xs font-medium whitespace-nowrap text-status-warn"
    >
      Pending inventory
    </span>
  )
}

/**
 * The host's age key, and Propose sops recipient (spec 066 FR-017) for a workspace admin when no
 * `.sops.yaml` rule names it yet. The outcome stays until another host is opened.
 */
function AgeKey({ host }: { host: HostInfo }) {
  const me = useSession((s) => s.me)
  const catalog = useCatalog((s) => s.catalog)
  const propose = useChange((s) => s.propose)
  const [outcome, setOutcome] = useState<{ host: string; change: ChangeOutcome } | null>(null)
  const key = host.age_recipient
  const shown = outcome?.host === host.id ? outcome.change : null
  const canPropose = key !== null && canAdminister(me, host.workspace) && catalog !== undefined && !keyInRules(catalog, key)
  return (
    <div data-age-key={key === null ? 'none' : 'reported'} className="flex min-w-0 flex-col gap-1">
      <h3 className={H3}>Age key</h3>
      {key === null ? (
        <p className="text-muted-foreground">Not reported yet. The runner reports it when it next checks in.</p>
      ) : (
        <Fingerprint value={key} label="age key" />
      )}
      {key !== null && catalog !== undefined && keyInRules(catalog, key) && <p className="text-muted-foreground">A .sops.yaml rule already names this key.</p>}
      {canPropose && !shown && (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            data-propose-recipient
            onClick={() => {
              propose(`Add ${host.inventory_name} as a sops recipient`, { type: 'PreviewSopsRecipient', data: { host: host.id } }, (event) => {
                if (event.type === 'ChangeProposed') setOutcome({ host: host.id, change: event.data })
              })
            }}
          >
            <KeyIcon aria-hidden />
            Propose sops recipient
          </Button>
          <span className="text-muted-foreground">No .sops.yaml rule names this key, so the host cannot decrypt the workspace&apos;s secrets.</span>
        </div>
      )}
      {shown && <ChangeOutcomeView outcome={shown} />}
    </div>
  )
}

/** Its latest check found something the repository would change (spec 073). */
function DriftedBadge({ at }: { at: string }) {
  return (
    <span
      data-drifted
      title={`Checked ${formatUtc(at)}: the repository would change something on this host.`}
      className="border border-status-warn/50 px-1.5 text-xs font-medium whitespace-nowrap text-status-warn"
    >
      Drifted
    </span>
  )
}

/** Whether the host still matches the repository, and when that was last checked (spec 073). */
function DriftCard({ host }: { host: HostInfo }) {
  const { drift } = host
  if (!drift) return null
  return (
    <div data-host-drift={drift.drifted ? 'drifted' : 'in-sync'} className="flex min-w-0 flex-col gap-1">
      <h3 className={H3}>Drift</h3>
      <p>
        {drift.drifted ? 'The repository would change something on this host.' : 'In sync with the repository.'} Checked{' '}
        <Time at={drift.checked_at} relative />
        {drift.run_id !== null && (
          <>
            {' '}
            in{' '}
            <Link to={`/runs/${drift.run_id}`} className={LINK}>
              {drift.drifted ? 'this check' : 'this run'}
            </Link>
          </>
        )}
        .
      </p>
    </div>
  )
}

/** Narrows the list to one kind of host. */
function HostFilter({ label, on, set }: { label: string; on: boolean; set: (on: boolean) => void }) {
  const id = useId()
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs">
      <Checkbox
        id={id}
        checked={on}
        onCheckedChange={(c) => {
          set(c === true)
        }}
      />
      <label htmlFor={id}>{label}</label>
    </div>
  )
}

/** One host's detail: what it reported was run on it outside Keel, as its claims. */
function HostDetailPanel() {
  const open = useHosts((s) => s.open)
  const detail = useHosts((s) => s.detail)
  const show = useHosts((s) => s.show)
  const reveal = useReveal<HTMLElement>(open)
  const binding = useCurrentWorkspace()?.primary_binding ?? null
  if (open === null) return null
  const name = detail?.host.inventory_name ?? '…'
  const preapprovedBy = detail?.preapproved_by ?? detail?.host.preapproved_by ?? null
  return (
    <section ref={reveal} aria-label={`Host ${name}`} className="flex min-w-0 scroll-mt-3 flex-col border border-border text-xs">
      <div className="flex min-h-10 min-w-0 flex-wrap items-center gap-2 border-b border-border bg-muted/20 px-3 py-1.5">
        <h2 className="min-w-0 font-mono text-sm break-all">{name}</h2>
        {detail && <StateBadge state={detail.host.state} />}
        {detail?.host.changed_outside && <ChangedBadge />}
        {detail?.host.drift?.drifted && <DriftedBadge at={detail.host.drift.checked_at} />}
        {detail?.host.inventory_status === 'pending_inventory' && <PendingInventoryBadge />}
        {preapprovedBy !== null && <PreapprovedBadge by={preapprovedBy} />}
        <Button
          variant="ghost"
          size="xs"
          className="ml-auto"
          onClick={() => {
            show(null)
          }}
        >
          <XIcon aria-hidden />
          Close
        </Button>
      </div>
      {detail && (
        <div className="flex min-w-0 flex-col gap-5 p-3">
          <DriftCard host={detail.host} />
          <HostZone host={detail.host} />
          <ProfilesCard host={detail.host} />
          <AgeKey host={detail.host} />
          <HostConverge
            host={detail.host}
            binding={binding}
            actions={binding !== null && <UpgradeHosts hosts={[detail.host]} workspace={detail.host.workspace} size="xs" />}
          />
          <QueriesPanel host={detail.host} />
          <section aria-label="Runs outside Keel" className="flex min-w-0 flex-col gap-1.5">
          <h3 className={H3}>Runs outside Keel</h3>
          <SectionIntro guide={{ guide: 'hosts', anchor: 'hosts-in-the-list' }}>
            These are the host&apos;s claims, which Keel cannot verify.
          </SectionIntro>
          {detail.outside_runs.length === 0 ? (
            <p data-pane-state="empty" className="border border-dashed border-border px-3 py-3 text-muted-foreground">
              The host has reported none.
            </p>
          ) : (
            <ul aria-label="Runs outside Keel" className="flex min-w-0 flex-col border border-border">
              {detail.outside_runs.map((r) => (
                <li
                  key={`${r.at}-${r.playbook}-${r.commit ?? ''}`}
                  data-outside-check={r.check}
                  className="flex min-w-0 flex-wrap gap-x-3 border-t border-border px-2 py-1 font-mono first:border-t-0"
                >
                  <Time at={r.at} relative />
                  <span>host says: {r.user}</span>
                  <span className="break-all">{r.playbook}</span>
                  <span>{r.commit ? r.commit.slice(0, 12) : 'no commit'}</span>
                  {r.dirty && <span className="text-status-warn">uncommitted changes</span>}
                  {r.check && <span className="text-muted-foreground">--check</span>}
                </li>
              ))}
            </ul>
          )}
          </section>
        </div>
      )}
    </section>
  )
}

function ErrorLine() {
  const error = useHosts((s) => s.error)
  const clear = useHosts((s) => s.clearError)
  return <Alert message={error} onDismiss={clear} />
}

/**
 * Lists the current workspace's hosts (spec 066: the shell's switcher picks it, from every workspace
 * the caller can see, so an owner with no grants still has one).
 */
function WorkspacePicker() {
  const { refusal, retry } = useWorkspaces()
  const load = useHosts((s) => s.load)
  if (refusal) return <LoadFailed what="workspaces" refusal={refusal} onRetry={retry} />
  return <CurrentWorkspace load={load} />
}

/**
 * The page's one way to add a host. With a primary repository it opens Add host, which writes the
 * host into the inventory and enrolls it (and links to plain Enroll for a host already listed);
 * without one, or for someone who may only operate another workspace, it opens Enroll directly.
 */
function useAddHostAction(): { run: () => void; direct: boolean } | null {
  const { operable } = useWorkspaces()
  const workspace = useHosts((s) => s.workspace)
  const current = useCurrentWorkspace()
  const me = useSession((s) => s.me)
  const open = useEnroll((s) => s.open)
  const show = useAddHost((s) => s.show)
  if (operable.length === 0) return null
  const here = workspace !== null && canOperate(me, workspace)
  if (here && current?.id === workspace && current.primary_binding !== null) return { run: () => show(), direct: false }
  const start = operable.some((w) => w.id === workspace) ? workspace : null
  return { run: () => open(start), direct: true }
}

function AddHostButton({ quiet = false }: { quiet?: boolean }) {
  const action = useAddHostAction()
  if (!action) return null
  return (
    <Button
      size="sm"
      variant={quiet ? 'outline' : 'default'}
      data-testid="add-host"
      data-enroll-open={action.direct ? '' : undefined}
      onClick={action.run}
    >
      <PlusIcon aria-hidden />
      Add host
    </Button>
  )
}

/** No hosts in the workspace yet (spec 063 FR-011, FR-012). */
function NoHosts({ canAct }: { canAct: boolean }) {
  return (
    <EmptyState
      page="hosts"
      title={canAct ? 'Add a host' : 'No hosts yet'}
      reason="Keel only runs on hosts that have enrolled."
      steps={[
        'Select Add host to get its one-time command.',
        'Run the command on the host.',
        <span key="base" className="inline-flex items-center gap-1.5">
          Run the base profile on it.
          <TermTip term="base-profile" />
        </span>,
      ]}
      action={
        canAct ? (
          <AddHostButton />
        ) : undefined
      }
      whoCan="An operator or workspace admin"
      verb="enroll hosts"
      guide={{ guide: 'hosts', anchor: 'enroll-a-host' }}
    />
  )
}

/** The host CA line runners pin. */
function SshCaLine() {
  const ssh = useHosts((s) => s.ssh)
  if (!ssh) return null
  return (
    <details className="border border-border text-xs">
      <summary
        className={`flex min-h-10 cursor-pointer items-center px-3 py-1.5 select-none hover:bg-muted/30 focus-visible:ring-1 focus-visible:ring-accent-neon focus-visible:outline-none focus-visible:ring-inset ${H2}`}
      >
        SSH certificate authority
      </summary>
      <div className="flex min-w-0 flex-col gap-2 border-t border-border p-3">
        <SectionIntro guide={{ guide: 'hosts', anchor: 'check-the-fingerprint' }}>
          Runners pin this line as <code className="font-mono">keel_runner_host_ca</code>.
        </SectionIntro>
        <CopyBlock label="keel_runner_host_ca" value={ssh.cert_authority} data="cert-authority" />
        <div className="flex min-w-0 items-center gap-1.5">
          <h3 className={LABEL}>Fingerprints</h3>
          <TermTip term="fingerprint" />
        </div>
        <ul aria-label="SSH CAs" className="flex min-w-0 flex-col gap-1">
          {ssh.cas.map((ca) => (
            <li key={ca.id} className="font-mono break-all text-muted-foreground">
              {ca.kind} ({ca.state}): {ca.fingerprint}
            </li>
          ))}
        </ul>
      </div>
    </details>
  )
}

export default function HostsPage() {
  const hosts = useHosts((s) => s.hosts)
  const opened = useHosts((s) => s.open)
  const workspace = useHosts((s) => s.workspace)
  const revoke = useHosts((s) => s.revoke)
  const show = useHosts((s) => s.show)
  const changedOnly = useHosts((s) => s.changedOnly)
  const driftedOnly = useHosts((s) => s.driftedOnly)
  const setDriftedOnly = useHosts((s) => s.setDriftedOnly)
  const clearFilters = useHosts((s) => s.clearFilters)
  const automatic = useFlag('automatic_runs') === true
  const filtered = changedOnly || driftedOnly
  const setChangedOnly = useHosts((s) => s.setChangedOnly)
  const loaded = useHosts((s) => s.loaded)
  const failed = useHosts((s) => s.failed)
  const load = useHosts((s) => s.load)
  const me = useSession((s) => s.me)
  const zones = useRelays((s) => s.zones.value)
  const relays = useRelays((s) => s.relays.value)
  const loadRelays = useRelays((s) => s.load)
  // `?host=<id>` (from the audit log) opens that host once the list is in.
  useOpenFromAddress('host', loaded && workspace !== null, show)
  const mintedCount = useEnroll((s) => s.mintedCount)
  const current = useCurrentWorkspace()
  const visibleTabs: HostsTab[] =
    workspace === null
      ? ['hosts']
      : [
          'hosts',
          'join',
          ...(canOperate(me, workspace) ? (['enrollment'] as const) : []),
          ...(canAdminister(me, workspace) ? (['relays'] as const) : []),
        ]
  const tab = hostsTab(useSearchParam('tab'), visibleTabs)
  const loadCatalog = useCatalog((s) => s.load)
  const catalogId = current?.id ?? null
  const primary = current?.primary_binding ?? null
  // The catalog gives Add host its groups and tells whether a host's age key is in a sops rule.
  useEffect(() => {
    if (catalogId !== null && primary !== null) loadCatalog({ id: catalogId, primary_binding: primary })
  }, [catalogId, primary, loadCatalog])
  // Zones and relays group the list and name each host's path (spec 067). A server that answers
  // neither leaves the list as it was.
  useEffect(() => {
    if (workspace !== null) loadRelays(workspace)
  }, [workspace, loadRelays])
  // Profiles already in use here, offered as chips in the Enroll dialog.
  const suggestions = useMemo(
    () => [...new Set(['base', ...hosts.flatMap((h) => h.profiles)])].sort(),
    [hosts],
  )

  const columns = useMemo<Column<HostInfo>[]>(
    () => [
      {
        key: 'name',
        header: 'Name',
        className: 'w-[18%]',
        cell: (h) => (
          <span className="flex min-w-0 flex-wrap items-center gap-1">
            <button
              type="button"
              className={`${LINK} font-mono break-all`}
              aria-label={`Show ${h.inventory_name}`}
              onClick={() => {
                show(h.id)
              }}
            >
              {h.inventory_name}
            </button>
            {h.changed_outside && <ChangedBadge />}
            {h.drift?.drifted && <DriftedBadge at={h.drift.checked_at} />}
            {h.inventory_status === 'pending_inventory' && <PendingInventoryBadge />}
            {h.preapproved_by !== null && <PreapprovedBadge by={h.preapproved_by} />}
          </span>
        ),
      },
      { key: 'state', header: 'State', className: 'w-24', cell: (h) => <StateBadge state={h.state} /> },
      { key: 'path', header: 'Path', className: 'w-[12%]', cell: (h) => <PathCell host={h} relays={relays ?? []} /> },
      { key: 'converge', header: 'Converge', className: 'w-[11%]', cell: (h) => <ConvergeCell host={h} /> },
      { key: 'profiles', header: 'Profiles', className: 'w-[14%]', tip: <TermTip term="profile" />, cell: (h) => (
          <span className="flex min-w-0 items-start gap-1">
            {/* Wraps between profiles, never inside one (a name broken at its hyphen reads as two). */}
            <span className="min-w-0 font-mono">
              {h.profiles.map((p, i) => (
                <span key={p}>
                  <span className="whitespace-nowrap">
                    {p}
                    {i < h.profiles.length - 1 && ','}
                  </span>
                  {i < h.profiles.length - 1 && ' '}
                </span>
              ))}
            </span>
            <SuggestionDot host={h} />
          </span>
        ),
      },
      { key: 'runner', header: 'Runner', className: 'w-32', cell: (h) => <RunnerVersion version={h.runner_version} /> },
      { key: 'ansible', header: 'Ansible', className: 'w-20', cell: (h) => h.ansible_version ?? '—' },
      { key: 'seen', header: 'Last seen', cell: (h) => (h.last_seen_at ? <Time at={h.last_seen_at} relative /> : <span className="text-muted-foreground">—</span>) },
    ],
    [show, relays],
  )

  // A token just minted may be for this workspace: re-read so a pending host shows up.
  useEffect(() => {
    if (mintedCount > 0 && workspace) useHosts.getState().load(workspace)
  }, [mintedCount, workspace])

  const variant = emptyVariant({ filtered, canAct: workspace !== null && canOperate(me, workspace) })
  // The guided state replaces the table only once the list has answered empty and unfiltered.
  const guided = !failed && loaded && hosts.length === 0 && variant !== 'no-match'
  // Revoking a host needs Administer (keel-server hosts.rs), more than enrolling one.
  const canRevoke = workspace !== null && canAdminister(me, workspace)
  // Selecting hosts is for running something on them: offered to whoever can operate here.
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const canPick = workspace !== null && primary !== null && canOperate(me, workspace)
  const selected = useMemo(() => hosts.filter((h) => picked.has(h.id)), [hosts, picked])

  const grouped = hasZones(zones ?? [], hosts)
  const groups = grouped ? groupHosts(hosts, zones ?? [], relays ?? [], filtered) : []
  const empty = loaded ? (
    <NoMatch
      what="hosts"
      onClear={() => {
        clearFilters()
      }}
    />
  ) : (
    <LoadState loading label="Loading hosts…" />
  )

  const toolbar = (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
      <HostFilter label="Only hosts changed outside Keel" on={changedOnly} set={setChangedOnly} />
      {(automatic || driftedOnly || hosts.some((h) => h.drift)) && (
        <HostFilter label="Only drifted hosts" on={driftedOnly} set={setDriftedOnly} />
      )}
      {canPick && (
        <span className="inline-flex min-w-0 flex-wrap items-center gap-2">
          <ConvergeSelected hosts={selected} binding={primary} />
          <UpgradeHosts hosts={selected} workspace={workspace} />
        </span>
      )}
    </div>
  )

  const list = (workspace: string) => (
    <div className="flex min-w-0 flex-col gap-3">
      {failed && (
        <LoadFailed
          what="hosts"
          refusal={failed}
          onRetry={() => {
            load(workspace)
          }}
        />
      )}
      {guided && <NoHosts canAct={variant === 'guided'} />}
      {!failed && !guided && (
        <>
          {primary !== null && <SyncLine workspace={workspace} />}
          {grouped ? (
            <>
              {toolbar}
              {groups.map((g) => (
                <section
                  key={g.id ?? 'direct'}
                  aria-labelledby={`zone-${g.id ?? 'direct'}`}
                  data-zone={g.name}
                  className="flex min-w-0 flex-col gap-2"
                >
                  <ZoneHeader group={g} headingId={`zone-${g.id ?? 'direct'}`} />
                  {g.hosts.length === 0 ? (
                    <p data-pane-state="empty" className="border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
                      No hosts in this zone yet. Move one here from its inspector.
                    </p>
                  ) : (
                    table(`Hosts in ${g.name}`, g.hosts, empty)
                  )}
                </section>
              ))}
              {groups.length === 0 && empty}
            </>
          ) : (
            table('Hosts', hosts, empty, toolbar)
          )}
          <HostDetailPanel />
        </>
      )}
    </div>
  )

  function table(label: string, rows: HostInfo[], none: ReactNode, filter?: ReactNode) {
    return (
      <DataTable
        label={label}
        filter={filter}
        {...(canPick ? { selection: { value: picked, onChange: setPicked } } : {})}
        rowLabel={(h) => h.inventory_name}
        columns={columns}
        rows={rows}
        rowKey={(h) => h.id}
        selected={(h) => h.id === opened}
        rowData={(h) => ({
          'data-host-state': h.state,
          'data-host-changed-outside': String(h.changed_outside),
          'data-inventory-status': h.inventory_status,
          'data-host-path': h.reach.kind,
        })}
        actionsWidth="w-20"
        actions={(h) =>
          canRevoke &&
          h.state !== 'revoked' && (
            <Button
              variant="ghost"
              size="xs"
              // Quiet until pointed at: a red word on every row outshouts the hosts themselves.
              className="text-muted-foreground hover:text-status-err focus-visible:text-status-err"
              aria-label={`Revoke ${h.inventory_name}`}
              onClick={() => {
                revoke(h)
              }}
            >
              Revoke
            </Button>
          )
        }
        empty={none}
      />
    )
  }

  return (
    <Page name="hosts" labelledBy="hosts-title">
      <PageHeader
        id="hosts-title"
        title="Hosts"
        description="Machines enrolled in this workspace, and what ran on them."
        guide={{ guide: 'hosts' }}
        actions={guided && variant === 'guided' ? undefined : <AddHostButton />}
      >
        <WorkspacePicker />
      </PageHeader>
      <ErrorLine />
      {workspace && (
        <Tabs
          label="Hosts"
          items={(
            [
              { value: 'hosts', label: 'Hosts', icon: <DesktopTowerIcon aria-hidden /> },
              { value: 'join', label: 'Join requests', icon: <DoorOpenIcon aria-hidden /> },
              { value: 'enrollment', label: 'Enrollment', icon: <CertificateIcon aria-hidden /> },
              { value: 'relays', label: 'Relays', icon: <ShareNetworkIcon aria-hidden /> },
            ] satisfies TabItem<HostsTab>[]
          ).filter((t) => visibleTabs.includes(t.value))}
          value={tab}
          onChange={navigateTab}
        >
          {tab === 'hosts' ? (
            list(workspace)
          ) : (
            <Suspense fallback={<LoadState loading label="Loading…" />}>
              {tab === 'join' && <JoinRequestsTab workspace={workspace} />}
              {tab === 'enrollment' && <EnrollmentTab workspace={workspace} />}
              {tab === 'relays' && <RelaysTab />}
            </Suspense>
          )}
        </Tabs>
      )}
      {workspace && tab === 'hosts' && <SshCaLine />}
      <EnrollDialog suggestions={suggestions} />
      <AddHostDialog />
      <ConvergePreview />
      <ProfilesDialog />
    </Page>
  )
}
