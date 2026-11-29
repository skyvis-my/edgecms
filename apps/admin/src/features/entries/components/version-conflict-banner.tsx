import { AlertTriangle } from 'lucide-react'
import { Button } from '@/components/ui/button'

export function AutosaveConflictNote({ warning }: { warning?: string }) {
  if (!warning) return null

  return (
    <p className='rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900'>
      {warning}
    </p>
  )
}

type VersionConflictBannerProps = {
  visible: boolean
  isSubmitting: boolean
  onDiscardAndReload: () => void
  onForceOverwrite: () => void
}

export function VersionConflictBanner({
  visible,
  isSubmitting,
  onDiscardAndReload,
  onForceOverwrite,
}: VersionConflictBannerProps) {
  if (!visible) return null

  return (
    <div
      data-testid='version-conflict-banner'
      className='flex flex-col gap-3 rounded-md border border-amber-500/50 bg-amber-50 p-4 text-amber-900 dark:border-amber-500/30 dark:bg-amber-950/30 dark:text-amber-200'
      role='alert'
    >
      <div className='flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between'>
        <div className='flex items-center gap-2'>
          <AlertTriangle className='size-5 shrink-0 text-amber-600 dark:text-amber-400' />
          <p className='text-sm font-medium'>
            A newer version of this entry exists on the server. Please review remote changes before saving, or choose to overwrite.
          </p>
        </div>
        <div className='flex items-center gap-2 shrink-0'>
          <Button
            type='button'
            variant='outline'
            size='sm'
            onClick={onDiscardAndReload}
            disabled={isSubmitting}
            data-testid='conflict-discard-button'
          >
            Discard Local Changes
          </Button>
          <Button
            type='button'
            variant='destructive'
            size='sm'
            onClick={onForceOverwrite}
            disabled={isSubmitting}
            data-testid='conflict-overwrite-button'
          >
            Force Overwrite
          </Button>
        </div>
      </div>
    </div>
  )
}
