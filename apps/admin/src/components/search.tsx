import { SearchIcon } from 'lucide-react'
import { useOptionalSearch } from '@/context/search-provider'
import { cn } from '@/lib/utils'
import { Button } from './ui/button'

type SearchProps = {
  className?: string
  type?: React.HTMLInputTypeAttribute
  placeholder?: string
}

export function Search({ className = '', placeholder = 'Search' }: SearchProps) {
  const search = useOptionalSearch()
  const apple = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
  const openSearch = () => search?.setOpen(true)
  return (
    <Button
      variant='outline'
      className={cn(
        'group relative h-8 w-full flex-1 justify-start rounded-md bg-muted/25 text-sm font-normal text-muted-foreground shadow-none hover:bg-accent sm:w-40 sm:pe-16 md:flex-none lg:w-52 xl:w-64',
        className
      )}
      aria-keyshortcuts='Control+k Meta+k'
      onClick={openSearch}
    >
      <SearchIcon
        aria-hidden='true'
        className='absolute start-1.5 top-1/2 -translate-y-1/2'
        size={16}
      />
      <span className='ms-4'>{placeholder}</span>
      <kbd aria-hidden='true' className='pointer-events-none absolute end-[0.3rem] top-[0.3rem] hidden h-5 items-center gap-1 rounded border bg-muted px-1.5 font-mono text-xs font-medium opacity-100 select-none group-hover:bg-accent sm:flex'>
        <span>{apple ? '⌘' : 'Ctrl'}</span>K
      </kbd>
    </Button>
  )
}
