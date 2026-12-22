/**
 * Makes an SSH key pair for a Git SSH key credential. The private half goes to the form that
 * opened it and is never shown; the public half is shown to add on the Git host as a deploy key.
 */
import { KeyIcon } from '@phosphor-icons/react'
import { Button, Input } from '@companion/ui'
import { CopyBlock, Dialog, ErrorLine, Field, LABEL } from '@companion/ui/kit'
import { useId, useState } from 'react'

import { generateSshKey, type KeyType, type SshKeyPair } from './ssh-keygen'

const TYPES: { type: KeyType; label: string; hint: string }[] = [
  { type: 'ed25519', label: 'Ed25519 (recommended)', hint: 'Short and fast. GitHub, GitLab, Forgejo and Gitea accept it.' },
  { type: 'rsa', label: 'RSA, 4096 bits', hint: 'For older Git hosts that refuse Ed25519. Takes a few seconds to make.' },
]

export function GenerateKeyDialog({
  name,
  onUse,
  onClose,
}: {
  /** The credential's name, for the comment. */
  name: string
  onUse: (key: SshKeyPair) => void
  onClose: () => void
}) {
  const [type, setType] = useState<KeyType>('ed25519')
  const [comment, setComment] = useState(`keel-${name.trim().replace(/\s+/g, '-') || 'deploy-key'}`)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [key, setKey] = useState<SshKeyPair | null>(null)
  const id = useId()

  const generate = () => {
    setBusy(true)
    setError(null)
    generateSshKey(type, comment)
      .then(setKey, () => {
        setError(
          type === 'ed25519'
            ? 'This browser can’t make an Ed25519 key. Update it, or choose RSA.'
            : 'This browser couldn’t make the key. Try again, or paste one made with ssh-keygen.',
        )
      })
      .finally(() => {
        setBusy(false)
      })
  }

  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      data-generate-key={key ? 'made' : 'options'}
      title={key ? 'Add the public key to your Git host' : 'Generate an SSH key'}
      description={
        key
          ? 'Copy it now: Keel keeps only the private key, and can’t show either one later.'
          : 'Makes a key pair in this browser. Keel gets the private key; your Git host gets the public one.'
      }
      footer={
        key ? (
          <>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setKey(null)
              }}
            >
              Back
            </Button>
            <Button
              type="button"
              onClick={() => {
                onUse(key)
              }}
            >
              Use this key
            </Button>
          </>
        ) : (
          <>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" form={`${id}-form`} disabled={busy}>
              <KeyIcon aria-hidden />
              {busy ? 'Generating…' : 'Generate'}
            </Button>
          </>
        )
      }
    >
      {key ? (
        <>
          <CopyBlock label="Public key" value={key.publicKey} data="public-key" />
          <CopyBlock label="Key fingerprint" value={key.fingerprint} data="key-fingerprint" />
          <p className="text-xs text-muted-foreground">
            On GitHub and Forgejo it goes under the repository’s Settings → Deploy keys. Keel only fetches, so leave write
            access off.
          </p>
        </>
      ) : (
        <form
          id={`${id}-form`}
          aria-label="Key options"
          className="flex min-w-0 flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            // React bubbles a dialog's submit to the form that opened it.
            e.stopPropagation()
            if (!busy) generate()
          }}
        >
          <fieldset className="flex min-w-0 flex-col gap-2" disabled={busy}>
            <legend className={`${LABEL} mb-1`}>Type</legend>
            {TYPES.map((t) => (
              <div key={t.type} className="flex min-w-0 items-start gap-2 text-sm">
                <input
                  id={`${id}-${t.type}`}
                  type="radio"
                  name={`${id}-type`}
                  className="mt-1 accent-primary"
                  checked={type === t.type}
                  aria-describedby={`${id}-${t.type}-hint`}
                  onChange={() => {
                    setType(t.type)
                  }}
                />
                <div className="min-w-0">
                  <label htmlFor={`${id}-${t.type}`}>{t.label}</label>
                  <p id={`${id}-${t.type}-hint`} className="text-xs text-muted-foreground">
                    {t.hint}
                  </p>
                </div>
              </div>
            ))}
          </fieldset>
          <Field label="Comment" htmlFor={`${id}-comment`} hint="Ends the public key, so you can tell it apart on the Git host.">
            <Input
              id={`${id}-comment`}
              value={comment}
              autoComplete="off"
              disabled={busy}
              onChange={(e) => {
                setComment(e.target.value)
              }}
            />
          </Field>
          <ErrorLine message={error} />
        </form>
      )}
    </Dialog>
  )
}
