/**
 * Account → API tokens: the signed-in person's own API tokens, for scripts and CI jobs that talk to
 * Keel. Reached from the account menu, beside Passkeys and Sign-in methods, the way other tools keep
 * personal tokens with the account. Every token on the instance, for owners and admins, is under
 * Settings → Tokens.
 *
 * Creating and revoking go through the preview dialog; a new token's secret is shown once, there.
 */
import { PlusIcon, ProhibitIcon } from '@phosphor-icons/react'
import { Badge, Button, Input } from '@companion/ui'
import { Page, PageHeader, Select } from '@companion/ui/kit'
import { useEffect, useId, useState } from 'react'

import { useChange } from '@/app/change/store'
import { InlineField, InlineForm, ListState, Pane } from '@/features/teams/parts'
import { useGovernance } from '@/features/teams/store'
import type { ApiTokenInfo } from '@/protocol/wire'

const ROW = 'flex min-h-9 min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-border px-3 py-1.5 text-xs first:border-t-0'

/** Day precision is enough for a list; the full timestamp is in the title. */
function day(rfc3339: string): string {
  return rfc3339.slice(0, 10)
}

/** Splits typed actions on commas and whitespace, dropping repeats. */
function actionList(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter(Boolean))]
}

function NewToken({ onDone }: { onDone: () => void }) {
  const propose = useChange((s) => s.propose)
  const workspaces = useGovernance((s) => s.workspaces)
  const [name, setName] = useState('')
  const [workspace, setWorkspace] = useState('')
  const [actions, setActions] = useState('')
  const [days, setDays] = useState('30')
  const nameId = useId()
  const wsId = useId()
  const actionsId = useId()
  const daysId = useId()
  const n = Number(days)
  const ready = name.trim() !== '' && workspace !== '' && actionList(actions).length > 0 && Number.isInteger(n) && n >= 1 && n <= 366
  return (
    <InlineForm
      label="New API token"
      onSubmit={() => {
        if (!ready) return
        propose('New API token', {
          type: 'PreviewApiTokenCreate',
          data: { name: name.trim(), workspace, actions: actionList(actions), expires_in_days: n },
        })
        onDone()
      }}
    >
      <InlineField label="Token name" htmlFor={nameId}>
        <Input id={nameId} value={name} maxLength={64} autoComplete="off" className="text-xs" onChange={(e) => setName(e.target.value)} />
      </InlineField>
      <InlineField label="Workspace" htmlFor={wsId}>
        <Select id={wsId} value={workspace} onChange={(e) => setWorkspace(e.target.value)}>
          <option value="">Choose a workspace…</option>
          {(workspaces ?? [])
            .filter((w) => !w.archived)
            .map((w) => (
              <option key={w.id} value={w.id}>
                {w.slug}
              </option>
            ))}
        </Select>
      </InlineField>
      <InlineField label="Actions" htmlFor={actionsId}>
        <Input
          id={actionsId}
          value={actions}
          placeholder="list_workspaces, list_teams"
          autoComplete="off"
          className="font-mono text-xs"
          onChange={(e) => setActions(e.target.value)}
        />
      </InlineField>
      <InlineField label="Expires in days" htmlFor={daysId}>
        <Input id={daysId} type="number" min={1} max={366} value={days} className="text-xs" onChange={(e) => setDays(e.target.value)} />
      </InlineField>
      <Button type="submit" size="sm" disabled={!ready}>
        Preview
      </Button>
      <Button type="button" variant="ghost" size="sm" onClick={onDone}>
        Cancel
      </Button>
    </InlineForm>
  )
}

function TokenRow({ token }: { token: ApiTokenInfo }) {
  const propose = useChange((s) => s.propose)
  return (
    <li data-token={token.name} className={ROW}>
      <span className="font-medium">{token.name}</span>
      <span className="font-mono text-muted-foreground">{token.workspace_slug}</span>
      {token.revoked && <Badge variant="destructive">revoked</Badge>}
      <span className="min-w-0 break-all font-mono text-muted-foreground">{token.actions.join(', ')}</span>
      <span title={token.expires_at} className="text-muted-foreground tabular-nums">
        expires {day(token.expires_at)}
      </span>
      <span title={token.last_used_at ?? undefined} className="text-muted-foreground tabular-nums">
        {token.last_used_at ? `used ${day(token.last_used_at)}` : 'never used'}
      </span>
      <span className="flex-1" />
      {!token.revoked && (
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={`Revoke ${token.name}`}
          onClick={() => propose('Revoke API token', { type: 'PreviewApiTokenRevoke', data: { token: token.id } })}
        >
          <ProhibitIcon />
        </Button>
      )}
    </li>
  )
}

function Tokens() {
  const tokens = useGovernance((s) => s.tokens)
  const refusal = useGovernance((s) => s.refused.tokens)
  const load = useGovernance((s) => s.load)
  const [creating, setCreating] = useState(false)
  return (
    <Pane
      id="tokens"
      title="Your tokens"
      count={tokens?.length}
      actions={
        !creating && (
          <Button variant="outline" size="xs" onClick={() => setCreating(true)}>
            <PlusIcon aria-hidden />
            New token
          </Button>
        )
      }
    >
      {creating && <NewToken onDone={() => setCreating(false)} />}
      <ListState
        items={tokens}
        refusal={refusal}
        what="your API tokens"
        onRetry={() => {
          load('tokens')
        }}
        empty="No API tokens. Create one for a script or CI job that talks to Keel." />
      {tokens && tokens.length > 0 && (
        <ul aria-label="API tokens" className="min-w-0">
          {tokens.map((t) => (
            <TokenRow key={t.id} token={t} />
          ))}
        </ul>
      )}
    </Pane>
  )
}

export default function ApiTokensPage() {
  const load = useGovernance((s) => s.load)
  useEffect(() => {
    load('tokens')
    load('workspaces')
  }, [load])
  return (
    <Page name="api-tokens" labelledBy="api-tokens-title">
      <PageHeader
        id="api-tokens-title"
        title="API tokens"
        description="Tokens for scripts and CI jobs that call Keel as you. Each is limited to one workspace, the actions you list, and an expiry."
      />
      <Tokens />
    </Page>
  )
}
