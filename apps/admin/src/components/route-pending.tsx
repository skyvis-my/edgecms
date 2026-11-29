import { Loader2 } from 'lucide-react'

/**
 * Default route pending fallback (root route `pendingComponent`).
 * Shown while a route's loader/lazy chunk is loading past `defaultPendingMs`,
 * so navigations never paint a blank screen.
 */
export function RoutePending() {
  return (
    <div
      role='status'
      aria-label='Loading page'
      className='flex h-svh w-full items-center justify-center'
    >
      <Loader2 className='text-muted-foreground h-8 w-8 animate-spin' aria-hidden='true' />
    </div>
  )
}