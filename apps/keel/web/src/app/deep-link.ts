/**
 * Opens what the address names once the page's list has loaded: `/hosts?host=<id>` opens that
 * host's detail, `/bindings?binding=<id>` that binding's (the audit log links to both). Each id
 * opens once, so closing the detail keeps it closed until the address names another.
 */
import { useSearchParam } from '@companion/ui/kit'
import { useEffect, useRef } from 'react'

export function useOpenFromAddress(param: string, ready: boolean, open: (id: string) => void): void {
  const asked = useSearchParam(param)
  const opened = useRef<string | null>(null)
  useEffect(() => {
    if (!ready || asked === null || asked === '' || opened.current === asked) return
    opened.current = asked
    open(asked)
  }, [asked, ready, open])
}
