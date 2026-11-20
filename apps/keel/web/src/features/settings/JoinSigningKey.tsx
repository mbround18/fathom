/**
 * Settings → Enrollment, join signing key (moved from Hosts → Enrollment): Keel's own key for
 * signing every workspace's join token. Instance-wide, so it is owners' and admins' setting, not a
 * workspace's. Rotating it retires every join token; each workspace's admins issue a new one on
 * Hosts → Enrollment.
 */
import { KeyIcon } from '@phosphor-icons/react'
import { Button } from '@companion/ui'
import { H2 } from '@companion/ui/kit'
import { useState } from 'react'

import { useGovernance } from '@/features/teams/store'

export function JoinSigningKey() {
  const propose = useGovernance((s) => s.propose)
  const [rotated, setRotated] = useState<{ kid: string; retired: number } | null>(null)
  return (
    <section aria-labelledby="join-signing-key-h" className="flex min-w-0 flex-col gap-3">
      <h2 id="join-signing-key-h" className={H2}>
        Join signing key
      </h2>
      <p className="max-w-prose text-xs text-muted-foreground">
        Keel signs join tokens with its own key. Rotate it if a token or the key may have leaked: every workspace&apos;s
        join token stops working, and their admins issue new ones.
      </p>
      {rotated && (
        <p role="status" data-join-signing-key className="text-xs">
          New key <span className="font-mono">{rotated.kid}</span>. {rotated.retired === 1 ? '1 join token' : `${rotated.retired} join tokens`} retired.
        </p>
      )}
      <div>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            propose('Rotate join signing key', { type: 'PreviewJoinSigningKeyRotate' }, (event) => {
              if (event.type === 'JoinSigningKey') setRotated({ kid: event.data.kid, retired: event.data.retired_tokens })
            })
          }}
        >
          <KeyIcon aria-hidden />
          Rotate signing key
        </Button>
      </div>
    </section>
  )
}
