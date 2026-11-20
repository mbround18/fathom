/**
 * Settings → Enrollment, relay-link key (moved from Hosts → Relays; spec 067 US3): the key Keel
 * signs in to every relay with, for instance admins. One key for the whole instance, so it is
 * managed here; Hosts → Relays shows the active line to copy.
 *
 * Rotate mints a pending key; once its line is on every relay, Activate makes it current and
 * retires the old one. Each step is a governance preview → confirm (`relays-store.ts`).
 */
import { ArrowsClockwiseIcon, CheckIcon, XIcon } from '@phosphor-icons/react'
import { Button } from '@companion/ui'
import { CopyBlock, Fingerprint, H2, LoadFailed, LoadState, SectionIntro, STATUS } from '@companion/ui/kit'
import { useEffect } from 'react'

import type { RelayLinkKey } from '@/protocol/wire'

import { useRelays } from './relays-store'

const SECTION = 'flex min-w-0 flex-col gap-3'
const KEY_GUIDE = { guide: 'relays', anchor: 'paste-the-keys' }

/** Keel's relay-link key: the active line to copy, and rotation. Settings is for admins only. */
export function RelayLinkKey() {
  const keys = useRelays((s) => s.keys)
  const loadKeys = useRelays((s) => s.loadKeys)
  const rotate = useRelays((s) => s.rotateKey)
  const activate = useRelays((s) => s.activateKey)
  const retire = useRelays((s) => s.retireKey)
  useEffect(() => {
    loadKeys()
  }, [loadKeys])
  const active = keys.value?.find((k) => k.state === 'active')
  const pending = keys.value?.find((k) => k.state === 'pending')
  return (
    <section aria-labelledby="relay-link-key" className={SECTION}>
      <h2 id="relay-link-key" className={H2}>
        Relay-link key
      </h2>
      <SectionIntro guide={KEY_GUIDE}>
        Keel signs in to every relay, in every workspace, with this key. Add this to <code className="font-mono">keel_relay_hub_keys</code> on each relay.
      </SectionIntro>
      {keys.refusal ? (
        <LoadFailed what="the relay-link key" refusal={keys.refusal} onRetry={loadKeys} />
      ) : keys.value === null ? (
        <LoadState loading label="Loading the relay-link key…" />
      ) : (
        <>
          {active && <CopyBlock label="Relay-link key" value={active.public_line} data="relay-link-key" />}
          {pending && <PendingKey pending={pending} onActivate={activate} onRetire={retire} />}
          <KeyList keys={keys.value} />
          {!pending && (
            <div>
              <Button size="sm" variant="outline" onClick={rotate}>
                <ArrowsClockwiseIcon aria-hidden />
                Rotate
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  )
}

function PendingKey({ pending, onActivate, onRetire }: { pending: RelayLinkKey; onActivate: (k: RelayLinkKey) => void; onRetire: (k: RelayLinkKey) => void }) {
  return (
    <div data-link-key="pending" className="flex min-w-0 flex-col gap-2 border border-status-warn/50 p-3">
      <p className="text-xs">
        A new key is pending. Add its line to every relay&apos;s <code className="font-mono">keel_relay_hub_keys</code>, then activate it.
        Keel keeps using the active key until then.
      </p>
      <CopyBlock label="Pending relay-link key" value={pending.public_line} data="relay-link-key-pending" />
      <div className="flex min-w-0 flex-wrap gap-2">
        <Button
          size="sm"
          onClick={() => {
            onActivate(pending)
          }}
        >
          <CheckIcon aria-hidden />
          Activate
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            onRetire(pending)
          }}
        >
          <XIcon aria-hidden />
          Retire
        </Button>
      </div>
    </div>
  )
}

function KeyList({ keys }: { keys: RelayLinkKey[] }) {
  if (keys.length < 2) return null
  return (
    <ul aria-label="Relay-link keys" className="flex min-w-0 flex-col gap-1 text-xs">
      {keys.map((k) => (
        <li key={k.fingerprint} className="flex min-w-0 flex-wrap items-center gap-2">
          <span className={`${STATUS} w-16 ${k.state === 'active' ? 'text-status-ok' : k.state === 'pending' ? 'text-status-warn' : 'text-muted-foreground'}`}>
            {k.state}
          </span>
          <Fingerprint value={k.fingerprint} label={`${k.state} key fingerprint`} />
        </li>
      ))}
    </ul>
  )
}
