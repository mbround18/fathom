/**
 * Replaces a credential's value in place (`PreviewCredentialRotate`): its name, grants and the
 * bindings that fetch with it stay. The value leaves the form as soon as it is sent.
 */
import { Button } from '@companion/ui'
import { Field, FIELD, H3, SecretInput } from '@companion/ui/kit'
import { useEffect, useId, useRef, useState } from 'react'

import type { CredentialInfo, CredentialKind } from '@/protocol/wire'

import { useRepos } from './store'

/** Kinds whose value has line breaks, which a one-line field would drop. */
const MULTILINE = new Set<CredentialKind>(['git_ssh_key', 'env', 'secret_vars'])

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
        propose(`Replace ${credential.name}`, { type: 'PreviewCredentialRotate', data: { credential: credential.id, value } })
        setValue('')
        onClose()
      }}
      className="flex min-w-0 scroll-mt-4 flex-col gap-3 border border-border bg-muted/20 p-3"
    >
      <h3 className={H3}>
        Replace the value of <span className="font-mono break-all">{credential.name}</span>
      </h3>
      <Field
        label="New value"
        htmlFor={`${id}-value`}
        hint="The name, grants and bindings stay as they are. Keel can’t bring the old value back."
      >
        {MULTILINE.has(credential.kind) ? (
          <textarea
            id={`${id}-value`}
            className={`${FIELD} h-auto min-h-24 py-1.5 font-mono`}
            rows={5}
            value={value}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={(e) => {
              setValue(e.target.value)
            }}
            required
          />
        ) : (
          <SecretInput
            id={`${id}-value`}
            value={value}
            onChange={(e) => {
              setValue(e.target.value)
            }}
            required
          />
        )}
      </Field>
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
