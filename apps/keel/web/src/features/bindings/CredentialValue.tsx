/**
 * The field for a credential's value, wherever one is typed. Kinds with line breaks get a
 * multi-line field, because a one-line field drops the breaks and an SSH key without them can't be
 * read. A Git SSH key can also be generated; a generated key is named here, never shown.
 */
import { KeyIcon } from '@phosphor-icons/react'
import { Button } from '@companion/ui'
import { Field, FIELD_AREA, SecretInput } from '@companion/ui/kit'
import { useState, type ReactNode } from 'react'

import type { CredentialKind } from '@/protocol/wire'

import { GenerateKeyDialog } from './GenerateKeyDialog'
import type { SshKeyPair } from './ssh-keygen'

const MULTILINE = new Set<CredentialKind>(['git_ssh_key', 'env', 'secret_vars'])

export function CredentialValue({
  id,
  label,
  hint,
  kind,
  name,
  value,
  onChange,
  required = false,
}: {
  id: string
  label: string
  hint?: ReactNode
  kind: CredentialKind
  /** The credential's name, for a generated key's comment. */
  name: string
  value: string
  onChange: (value: string) => void
  required?: boolean
}) {
  const [generating, setGenerating] = useState(false)
  const [made, setMade] = useState<SshKeyPair | null>(null)
  const ssh = kind === 'git_ssh_key'
  const generated = ssh && made !== null && value === made.privateKey ? made : null

  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      {generated ? (
        <div data-generated-key className="flex min-w-0 flex-col gap-1 border border-border p-2 text-xs">
          <span>Generated {generated.type === 'ed25519' ? 'Ed25519' : 'RSA'} key, not saved yet</span>
          <span className="font-mono break-all text-muted-foreground">{generated.fingerprint}</span>
        </div>
      ) : (
        <Field label={label} htmlFor={id} hint={hint}>
          {MULTILINE.has(kind) ? (
            <textarea
              id={id}
              className={`${FIELD_AREA} font-mono`}
              rows={5}
              value={value}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              onChange={(e) => {
                onChange(e.target.value)
              }}
              required={required}
            />
          ) : (
            <SecretInput
              id={id}
              value={value}
              onChange={(e) => {
                onChange(e.target.value)
              }}
              required={required}
            />
          )}
        </Field>
      )}
      {ssh && (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => {
              setGenerating(true)
            }}
          >
            <KeyIcon aria-hidden />
            {generated ? 'Generate another' : 'Generate a key'}
          </Button>
          {generated && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                setMade(null)
                onChange('')
              }}
            >
              Paste one instead
            </Button>
          )}
        </div>
      )}
      {generating && (
        <GenerateKeyDialog
          name={name}
          onClose={() => {
            setGenerating(false)
          }}
          onUse={(key) => {
            setMade(key)
            onChange(key.privateKey)
            setGenerating(false)
          }}
        />
      )}
    </div>
  )
}
