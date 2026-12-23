/**
 * The preview → confirm dialog for every change in Keel, mounted once by the shell.
 *
 * It shows the server's preview as is: the summary, every affected user and object, and whether
 * the change needs a passkey. Nothing changes until Confirm; Cancel and Escape send nothing. A
 * refusal is shown verbatim, in the dialog. A new API token's secret is shown here once and is
 * gone when the dialog closes.
 *
 * Contract the e2e specs rely on: the accessible name is the change's title; `data-change-dialog`
 * is the phase (`asking`, `preview`, `confirming`, `refused`, `done`); `[data-summary]`,
 * `[data-affected]`, `[data-step-up]`; Confirm / Cancel, then Done or Dismiss.
 */
import { FingerprintIcon, WarningIcon } from '@phosphor-icons/react'
import { Button } from '@companion/ui'
import { CopyBlock, Dialog, PreviewDetails, RefusalText } from '@companion/ui/kit'

import { describe, type Change } from './machine'
import { useChange, type ChangeLook } from './store'

function Body({ change, Detail }: { change: Change; Detail: ChangeLook['Detail'] }) {
  const { preview } = change
  return (
    <>
      {preview && (change.phase === 'preview' || change.phase === 'confirming') && (
        <>
          {Detail && <Detail />}
          {preview.affected.length === 0 && <p className="text-xs text-muted-foreground">Affects nothing else.</p>}
          <PreviewDetails preview={preview} stepUp="Needs your passkey." />
          {change.note && (
            <p data-change-note className="flex items-start gap-1 text-xs text-muted-foreground">
              <WarningIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
              <span>{change.note}</span>
            </p>
          )}
        </>
      )}
      {change.hint && (
        <p data-refusal-hint className="text-sm break-words">
          {change.hint}
        </p>
      )}
      {change.refusal && <RefusalText refusal={change.refusal} />}
      {change.created && (
        <CopyBlock
          label={`Secret for ${change.created.token.name}`}
          value={change.created.secret}
          data="token-secret"
          valueData={{ 'data-token-secret': true }}
        />
      )}
    </>
  )
}

export function ChangeDialog() {
  const change = useChange((s) => s.change)
  const look = useChange((s) => s.look)
  const confirm = useChange((s) => s.confirm)
  const dismiss = useChange((s) => s.dismiss)
  // While the passkey prompt is up, this dialog steps aside so only one dialog holds focus.
  const open = change !== null && change.phase !== 'stepping'
  const finished = change?.phase === 'done' || change?.phase === 'refused'
  return (
    <Dialog
      open={open}
      onClose={dismiss}
      size={look.size ?? 'md'}
      data-change-dialog={change?.phase}
      title={change?.title ?? ''}
      description={change ? describe(change) : ''}
      footer={
        finished ? (
          <Button onClick={dismiss}>{change.phase === 'done' ? 'Done' : 'Dismiss'}</Button>
        ) : (
          <>
            <Button type="button" variant="ghost" onClick={dismiss}>
              Cancel
            </Button>
            <Button
              variant={change?.tone === 'destructive' ? 'destructive' : 'default'}
              disabled={change?.phase !== 'preview'}
              onClick={() => void confirm()}
            >
              {change?.preview?.step_up && <FingerprintIcon aria-hidden />}
              {look.confirmLabel ?? 'Confirm'}
            </Button>
          </>
        )
      }
    >
      {change && <Body change={change} Detail={look.Detail} />}
    </Dialog>
  )
}
