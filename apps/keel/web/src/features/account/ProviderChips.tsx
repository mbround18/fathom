/** A user's sign-in providers as small chips (spec 069, People). Two GitHub accounts show twice. */
import { createElement } from 'react'

import type { Provider } from '@/protocol/wire'

import { PROVIDER_LABEL, providerIcon } from './identities'

export function ProviderChips({ providers }: { providers: readonly Provider[] }) {
  if (providers.length === 0) return null
  return (
    <span data-sign-in className="inline-flex min-w-0 flex-wrap items-center gap-1" aria-label={`Signs in with ${providers.map((p) => PROVIDER_LABEL[p]).join(', ')}`} role="group">
      {providers.map((p, i) => {
        return (
          <span
            // Duplicates are kept on purpose, so the index is part of the key.
            key={`${p}-${String(i)}`}
            data-provider-chip={p}
            className="inline-flex items-center gap-1 border border-border px-1.5 py-px text-[0.6875rem] leading-4 text-muted-foreground"
          >
            <ProviderIcon provider={p} className="size-3" />
            {PROVIDER_LABEL[p]}
          </span>
        )
      })}
    </span>
  )
}

/** A provider's logo, decorative. One static component, so no component is made during render. */
export function ProviderIcon({ provider, className }: { provider: Provider; className?: string }) {
  return createElement(providerIcon(provider), { 'aria-hidden': true, className })
}
