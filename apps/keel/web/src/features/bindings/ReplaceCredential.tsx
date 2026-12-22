/**
 * Replaces a credential's value in place (`PreviewCredentialRotate`): its name, grants and the
 * bindings that fetch with it stay. The value leaves the form as soon as it is sent.
 */
import { Button } from '@companion/ui'
import { H3 } from '@companion/ui/kit'
import { useEffect, useId, useRef, useState } from 'react'

import type { CredentialInfo } from '@/protocol/wire'

import { CredentialValue } from './CredentialValue'
import { credentialValue } from './ssh-keygen'
import { useRepos } from './store'

export function ReplaceCredential({ credential, onClose }: { credential: CredentialInfo; onClose: () => void }) {
  const propose = useRepos((s) => s.propose)
  const form = useRef<HTMLFormElement>(null)
  const [value, setValue] = useState('')
  const id = useId()

  useEffect(() => {
    form.current?.querySelector<HTMLElement>('input, textarea')?.focus()
  }, [])

  return (
    <form
      ref={form}
      aria-label={`Replace the value of ${credential.name}`}
      data-replace-credential={credential.id}
      onSubmit={(e) => {
        e.preventDefault()
        propose(`Replace ${credential.name}`, { type: 'PreviewCredentialRotate', data: { credential: credential.id, value: credentialValue(credential.kind, value) } })
        setValue('')
        onClose()
      }}
      className="flex min-w-0 scroll-mt-4 flex-col gap-3 border border-border bg-muted/20 p-3"
    >
      <h3 className={H3}>
        Replace the value of <span className="font-mono break-all">{credential.name}</span>
      </h3>
      <CredentialValue
        id={`${id}-value`}
        label="New value"
        hint="The name, grants and bindings stay as they are. Keel can’t bring the old value back."
        kind={credential.kind}
        name={credential.name}
        value={value}
        onChange={setValue}
        required
      />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm">
          Preview new value
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
