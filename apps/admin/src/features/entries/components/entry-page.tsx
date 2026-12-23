import { Link } from '@tanstack/react-router'
import { ChevronLeft } from 'lucide-react'
import type { ReactNode } from 'react'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'

type EntryPageProps = {
  children: ReactNode
  mode: 'create' | 'edit'
  entriesPath: string
  collectionName?: string
  loading: boolean
}

export function EntryPage({ children, mode, entriesPath, collectionName, loading }: EntryPageProps) {
  return (
    <Main fluid className='mx-auto flex w-full min-w-0 max-w-7xl relative flex-1 flex-col gap-3 pt-0 [&_form_:focus]:scroll-mt-24 has-[form[data-mode]]:gap-0 has-[form[data-mode]]:[&>header]:-mb-14 has-[form[data-mode]]:[&>header]:self-start md:has-[form[data-mode]]:[&>header]:sticky md:has-[form[data-mode]]:[&>header]:top-0 motion-safe:animate-none has-[form[data-focused]]:max-w-3xl'>
      <Header compact className='-ms-2 relative z-30 h-14 max-w-40 shrink-0 [&>div]:gap-0 [&>div]:p-0'>
        <Button variant='ghost' size='sm' asChild className='min-w-0 gap-1 px-1 text-muted-foreground'>
          <Link to={entriesPath} viewTransition={false} title={collectionName}>
            <ChevronLeft aria-hidden />
            <span className='truncate'>{collectionName || 'Back to Entries'}</span>
          </Link>
        </Button>
        <h1 className='sr-only'>
          {mode === 'create' ? 'Create Entry' : 'Edit Entry'}
        </h1>
      </Header>
      {loading && (
        <div className='space-y-4' role='status' aria-busy='true'>
          <span className='sr-only'>Loading editor…</span>
          <Skeleton className='h-48 w-full' />
          <Skeleton className='h-64 w-full' />
        </div>
      )}
      {children}
    </Main>
  )
}
