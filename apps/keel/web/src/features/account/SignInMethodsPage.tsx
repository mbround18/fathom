/**
 * Account → Sign-in methods (spec 069): every way the person can sign in to Keel, adding another
 * provider account, and removing one they no longer use.
 *
 * The list is a table from 640 px up and stacked cards below it (the kit's `DataTable`). The only
 * method shows "This is your only way in" where Remove would be. Adding and removing go through
 * the shared preview → confirm dialog with step-up; a confirmed add leaves for the provider, which
 * sends the person back here with `?link=<outcome>`. The banner for it is shown once, and the
 * query is stripped so a reload does not show it again.
 */
import { CaretDownIcon, FingerprintIcon, InfoIcon, PlusIcon, TrashIcon, WarningIcon, CheckCircleIcon } from '@phosphor-icons/react'
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@companion/ui'
import { DataTable, LINK, Link, LoadFailed, LoadState, Page, PageHeader, Time, type Column } from '@companion/ui/kit'
import { useEffect, useState } from 'react'

import { ACCOUNT_PASSKEYS, ACCOUNT_SIGN_IN } from '@/app/nav'
import { useSession } from '@/app/session-store'
import type { IdentityInfo } from '@/protocol/wire'

import {
  linkOutcome,
  newestOf,
  outcomeBanner,
  PROVIDER_LABEL,
  PROVIDERS,
  removable,
  type Banner,
} from './identities'
import { ProviderIcon } from './ProviderChips'
import { takeLinkProvider, useSignInMethods } from './store'

function ProviderCell({ identity }: { identity: IdentityInfo }) {
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
      <ProviderIcon provider={identity.provider} className="size-4 shrink-0" />
      <span data-field="provider">{PROVIDER_LABEL[identity.provider]}</span>
      {identity.current && (
        <Badge variant="secondary" data-current title="You signed in with this method this session.">
          This session
        </Badge>
      )}
    </span>
  )
}

function AccountCell({ identity }: { identity: IdentityInfo }) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span data-field="account" className="break-all">
        {identity.account_name}
      </span>
      {identity.sets_role && (
        <span data-sets-role className="text-xs text-muted-foreground">
          Role set by your identity provider
        </span>
      )}
    </span>
  )
}

const COLUMNS: readonly Column<IdentityInfo>[] = [
  { key: 'provider', header: 'Provider', className: 'w-56', cell: (i) => <ProviderCell identity={i} /> },
  { key: 'account', header: 'Account', cell: (i) => <AccountCell identity={i} /> },
  {
    key: 'email',
    header: 'Email',
    cell: (i) =>
      i.email === null ? <span className="text-muted-foreground">None</span> : <span className="break-all">{i.email}</span>,
  },
  { key: 'linked', header: 'Linked', className: 'w-36', cell: (i) => <Time at={i.linked_at} relative /> },
  {
    key: 'last-used',
    header: 'Last used',
    className: 'w-36',
    cell: (i) => (i.last_used_at === null ? <span className="text-muted-foreground">Not yet</span> : <Time at={i.last_used_at} relative />),
  },
]

function RowAction({ identity, items }: { identity: IdentityInfo; items: readonly IdentityInfo[] }) {
  const remove = useSignInMethods((s) => s.remove)
  if (!removable(items, identity))
    return (
      <span data-only-way-in className="text-xs text-muted-foreground">
        This is your only way in
      </span>
    )
  const name = `${PROVIDER_LABEL[identity.provider]} ${identity.account_name}`
  return (
    <Button variant="ghost" size="xs" className="text-status-err" aria-label={`Remove ${name}`} onClick={() => remove(identity)}>
      <TrashIcon aria-hidden />
      Remove
    </Button>
  )
}

function Methods() {
  const status = useSignInMethods((s) => s.status)
  const items = useSignInMethods((s) => s.items)
  const refusal = useSignInMethods((s) => s.refusal)
  const load = useSignInMethods((s) => s.load)
  if (status === 'error' && refusal) return <LoadFailed what="your sign-in methods" refusal={refusal} onRetry={load} />
  if (status !== 'ready') return <LoadState loading label="Loading sign-in methods…" />
  return (
    <DataTable
      label="Your sign-in methods"
      columns={COLUMNS}
      rows={items}
      rowKey={(i) => i.id}
      rowLabel={(i) => `${PROVIDER_LABEL[i.provider]} ${i.account_name}`}
      rowData={(i) => ({ 'data-identity': i.id, 'data-provider': i.provider })}
      actions={(i) => <RowAction identity={i} items={items} />}
      empty="No sign-in methods."
    />
  )
}

function AddMethod() {
  const link = useSignInMethods((s) => s.link)
  const enrolled = useSession((s) => s.me?.verification.enrolled === true)
  if (!enrolled)
    return (
      <Button size="sm" disabled title="Add a passkey first">
        <PlusIcon aria-hidden />
        Add a sign-in method
      </Button>
    )
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm">
          <PlusIcon aria-hidden />
          Add a sign-in method
          <CaretDownIcon aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-48">
        <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">Sign in with</DropdownMenuLabel>
        {PROVIDERS.map((p) => {
          return (
            <DropdownMenuItem key={p} onSelect={() => link(p)}>
              <ProviderIcon provider={p} className="size-3.5" />
              {PROVIDER_LABEL[p]}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Shown in place of adding while the person has no passkey: linking needs one. */
function PasskeyFirst() {
  const need = useSession((s) => s.me !== null && !s.me.verification.enrolled)
  if (!need) return null
  return (
    <p
      role="status"
      data-notice="passkey-first"
      className="flex min-w-0 items-start gap-2 border border-status-warn/40 px-3 py-2 text-sm text-status-warn"
    >
      <FingerprintIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0">
        Add a passkey first. Keel asks for it before adding a sign-in method.{' '}
        <Link to={ACCOUNT_PASSKEYS} className={LINK}>
          Go to Passkeys
        </Link>
      </span>
    </p>
  )
}

const TONE: Record<Banner['tone'], string> = {
  ok: 'border-status-ok/40 text-status-ok',
  info: 'border-border text-foreground',
  warn: 'border-status-warn/40 text-status-warn',
}

const TONE_ICON = { ok: CheckCircleIcon, info: InfoIcon, warn: WarningIcon } as const

/** The `?link=` outcome, read once on arrival; the query is stripped right away. */
function useLinkBanner(): { banner: Banner | null; dismiss: () => void } {
  const items = useSignInMethods((s) => s.items)
  const [arrival] = useState(() => {
    const outcome = linkOutcome(new URLSearchParams(globalThis.location.search).get('link'))
    return outcome === null ? null : { outcome, provider: takeLinkProvider() }
  })
  const [shown, setShown] = useState(arrival !== null)
  useEffect(() => {
    if (arrival !== null) globalThis.history.replaceState(globalThis.history.state, '', ACCOUNT_SIGN_IN)
  }, [arrival])
  if (!arrival || !shown) return { banner: null, dismiss: () => setShown(false) }
  const name = arrival.outcome === 'linked' ? (newestOf(items, arrival.provider)?.account_name ?? null) : null
  return { banner: outcomeBanner(arrival.outcome, arrival.provider, name), dismiss: () => setShown(false) }
}

function LinkBanner() {
  const { banner, dismiss } = useLinkBanner()
  if (!banner) return null
  const Icon = TONE_ICON[banner.tone]
  return (
    <div
      role={banner.tone === 'ok' ? 'status' : 'alert'}
      data-link-banner={banner.tone}
      className={`flex min-w-0 items-start gap-2 border px-3 py-2 text-sm ${TONE[banner.tone]}`}
    >
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{banner.text}</span>
      <Button variant="ghost" size="xs" onClick={dismiss}>
        Dismiss
      </Button>
    </div>
  )
}

export default function SignInMethodsPage() {
  const load = useSignInMethods((s) => s.load)
  const reset = useSignInMethods((s) => s.reset)
  useEffect(() => {
    load()
    return reset
  }, [load, reset])
  return (
    <Page name="sign-in-methods" labelledBy="sign-in-title">
      <PageHeader
        id="sign-in-title"
        title="Sign-in methods"
        description="The accounts you can sign in to Keel with. Keep more than one, in case you lose access to a provider."
        actions={<AddMethod />}
      />
      <LinkBanner />
      <PasskeyFirst />
      <Methods />
    </Page>
  )
}
