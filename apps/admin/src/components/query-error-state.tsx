import { AlertCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/**
 * Shared failed-vs-empty state for query-driven surfaces.
 *
 * A failed fetch must never render as an empty result: destructure
 * `isError`/`refetch` from the query and render this instead of the
 * empty branch, so operators can tell "nothing here" from "could not
 * load" and recover inline without reloading the page.
 */
export function QueryErrorState({
  message = 'Could not load this data. Your session may have expired or the server is unavailable.',
  onRetry,
  className,
}: {
  message?: string
  onRetry?: () => void
  className?: string
}) {
  return (
    <div
      role='alert'
      className={cn('flex flex-col items-center justify-center gap-3 p-6 text-center', className)}
    >
      <AlertCircle className='h-8 w-8 text-destructive' aria-hidden='true' />
      <p className='text-sm text-muted-foreground'>{message}</p>
      {onRetry ? (
        <Button type='button' variant='outline' size='sm' onClick={onRetry}>
          Retry
        </Button>
      ) : null}
    </div>
  )
}
