import { useLocation, useNavigate, useRouteContext } from '@tanstack/react-router'
import { SparklesIcon } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import type { CommandEnvelope } from '@/features/commands/command-builder'
import { useDryRunCommand } from '@/features/commands/use-execute-command'
import { getSidebarNavGroups } from '@/components/layout/data/sidebar-data'
import { resolveTenantSlugFromPathname } from '@/lib/tenant-route'
import { isValidTenantSlug } from '@/lib/tenant-slug'
import { useTenants } from '@/features/tenants/api'
import { hasGlobalAdminAccess } from '@/lib/admin-role'
import { useAiCommand } from '../api'

type StaticCommand = {
  id: string
  label: string
  keywords: string[]
  action: () => void
}

type AICommandResult = {
  id: string
  label: string
  commands: CommandEnvelope[]
  explanation: string
  previewReceipt?: string
}

type CommandPaletteProps = {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  enableKeyboardShortcut?: boolean
}

function WorkspaceResults({ search, close }: { search: string; close: () => void }) {
  const navigate = useNavigate()
  const query = useTenants()
  if (query.isLoading) return <p role='status' className='p-3 text-sm'>Loading workspaces…</p>
  if (query.error) return <p role='status' className='p-3 text-sm'>Workspace list unavailable.</p>
  const matches = query.data?.filter(item =>
    isValidTenantSlug(item.slug) && (!('status' in item) || item.status === 'active') &&
    `open ${item.name} ${item.slug}`.toLowerCase().includes(search.trim().toLowerCase())
  )
  if (!matches?.length) return null
  return (
    <CommandGroup heading='Workspaces'>
      {matches.slice(0, 10).map(item => (
        <CommandItem key={item.id} value={`workspace-${item.slug}`} onSelect={() => {
          close()
          void navigate({ to: '/tenants/$tenantSlug/collections', params: { tenantSlug: item.slug } })
        }}>
          <span className='min-w-0 truncate'>Open {item.name}</span>
          <span className='ms-auto max-w-1/2 truncate text-xs text-muted-foreground'>{item.slug}</span>
        </CommandItem>
      ))}
      {matches.length > 10 && (
        <p className='p-2 text-sm text-muted-foreground'>Showing 10 of {matches.length}. Type to narrow the list.</p>
      )}
    </CommandGroup>
  )
}

export function CommandPalette(props: CommandPaletteProps = {}) {
  const { user } = useRouteContext({ from: '/_authenticated' })
  const tenantSlug = resolveTenantSlugFromPathname(useLocation().pathname)
  return <ScopedPalette key={JSON.stringify([user.id, tenantSlug])} {...props} tenantSlug={tenantSlug} role={user.role} />
}

function ScopedPalette({
  tenantSlug,
  role,
  open: openProp,
  onOpenChange,
  enableKeyboardShortcut = true,
}: CommandPaletteProps & { tenantSlug: string | null; role: unknown }) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [aiResults, setAiResults] = useState<AICommandResult[]>([])
  const latestAiRequestRef = useRef(0)
  const latestSearchRef = useRef(search)
  const navigate = useNavigate()
  const { mutate: mutateAiCommand, mutateAsync: mutateAiCommandAsync, isPending } = useAiCommand()
  const { mutateAsync: dryRunCommandMutation } = useDryRunCommand()
  const isControlled = openProp !== undefined
  const open = isControlled ? openProp : uncontrolledOpen

  const setOpen = useCallback(
    (nextOpen: boolean | ((previousOpen: boolean) => boolean)) => {
      const resolvedOpen = typeof nextOpen === 'function' ? nextOpen(open) : nextOpen
      if (!isControlled) {
        setUncontrolledOpen(resolvedOpen)
      }
      onOpenChange?.(resolvedOpen)
    },
    [isControlled, onOpenChange, open]
  )

  useEffect(() => {
    latestSearchRef.current = search
  }, [search])

  const staticCommands = useMemo<StaticCommand[]>(() => {
    const groups = getSidebarNavGroups(tenantSlug, hasGlobalAdminAccess(role))
    const commands: StaticCommand[] = [{
      id: 'dashboard', label: 'Go to Dashboard', keywords: ['home', 'workspaces'],
      action: () => navigate({ to: '/' }),
    }]
    for (const group of groups) {
      for (const item of group.items) {
        for (const { title, url } of item.items ?? [item]) {
          if (!url || url === '/') continue
          const to = tenantSlug ? `/tenants/${tenantSlug}${url}` : url
          const label = url === '/collections' ? 'Collections' : url === '/publishing' ? 'Publishing' : title
          const keywords = ['go', 'navigate', title, url]
          if (url === '/collections') keywords.push('entries', 'content')
          if (url === '/publishing') keywords.push('schedule')
          if (url === '/media') keywords.push('gallery', 'assets')
          commands.push({ id: url, label: `Go to ${label}`, keywords, action: () => navigate({ to }) })
        }
      }
    }
    if (tenantSlug) {
      commands.push({
        id: 'create-collection', label: 'Create Collection', keywords: ['new', 'collection'],
        action: () => navigate({ to: '/tenants/$tenantSlug/collections/create', params: { tenantSlug } }),
      })
    }
    return commands
  }, [navigate, tenantSlug, role])

  const filteredStaticCommands = useMemo(() => {
    if (!search) return staticCommands

    const searchLower = search.trim().toLowerCase()
    return staticCommands.filter(
      (cmd) =>
        cmd.label.toLowerCase().includes(searchLower) ||
        cmd.keywords.some((kw) => kw.toLowerCase().includes(searchLower))
    )
  }, [search, staticCommands])

  useEffect(() => {
    if (!open || !tenantSlug || !search.trim() || filteredStaticCommands.length > 0) {
      latestAiRequestRef.current += 1
      setAiResults((prev) => (prev.length === 0 ? prev : []))
      return
    }

    const timer = setTimeout(() => {
      const requestId = latestAiRequestRef.current + 1
      latestAiRequestRef.current = requestId
      const requestedPrompt = search
      mutateAiCommand(
        { prompt: requestedPrompt, dryRun: true },
        {
          onSuccess: (data) => {
            if (
              latestAiRequestRef.current !== requestId ||
              latestSearchRef.current !== requestedPrompt
            ) {
              return
            }
            if (data.commands.length > 0) {
              setAiResults([
                {
                  id: `ai-${Date.now()}`,
                  label: data.explanation || requestedPrompt,
                  commands: data.commands,
                  explanation: data.explanation,
                  previewReceipt: data.previewReceipt ?? data.commands[0]?.previewReceipt,
                },
              ])
            } else {
              setAiResults((prev) => (prev.length === 0 ? prev : []))
            }
          },
          onError: () => {
            if (
              latestAiRequestRef.current !== requestId ||
              latestSearchRef.current !== requestedPrompt
            ) {
              return
            }
            setAiResults((prev) => (prev.length === 0 ? prev : []))
          },
        }
      )
    }, 500)

    return () => clearTimeout(timer)
  }, [open, tenantSlug, search, filteredStaticCommands.length, mutateAiCommand])

  const executeCommand = useCallback(
    async (command: StaticCommand | AICommandResult) => {
      if ('action' in command) {
        command.action()
        setOpen(false)
        setSearch('')
        setAiResults([])
        return
      }

      try {
        const dryRunDiffs = await Promise.all(
          command.commands.map(async (envelope) => dryRunCommandMutation(envelope))
        )
        const diffCount = dryRunDiffs.flat().length
        const confirmed = window.confirm(
          `Execute AI command?\n${command.explanation}\n\nPreviewed ${diffCount} field change(s).`
        )
        if (!confirmed) return

        // Execute the reviewed plan through the AI endpoint with its preview
        // receipt: the server replays exactly the staged commands (batch
        // receipt stripping + consume handled there). Looping the commands
        // endpoint instead fails receipt verification on the rewritten actor
        // and again from the second command on (single-use receipt). MAIN parity.
        const previewReceipt = command.previewReceipt ?? command.commands[0]?.previewReceipt
        if (!previewReceipt) {
          throw new Error('Preview receipt missing — re-run the AI command to preview it again.')
        }
        const response = await mutateAiCommandAsync({ previewReceipt, dryRun: false })
        const results = response.results ?? []
        if (results.length > 0 && !results.every((r) => r.status === 'success')) {
          throw new Error('AI command execution failed — see results.')
        }
        toast.success('AI command executed')
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Failed to execute AI command')
      } finally {
        setOpen(false)
        setSearch('')
        setAiResults([])
      }
    },
    [dryRunCommandMutation, mutateAiCommandAsync]
  )

  useEffect(() => {
    if (!enableKeyboardShortcut) return

    const down = (e: KeyboardEvent) => {
      if (e.key === 'k' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        setOpen((prev) => !prev)
      }
    }

    document.addEventListener('keydown', down)
    return () => document.removeEventListener('keydown', down)
  }, [enableKeyboardShortcut, setOpen])

  const handleOpenChange = useCallback((newOpen: boolean) => {
    setOpen(newOpen)
    if (!newOpen) {
      latestAiRequestRef.current += 1
      setSearch('')
      setAiResults([])
    }
  }, [setOpen])

  return (
    <CommandDialog shouldFilter={false} open={open} onOpenChange={handleOpenChange}>
      <CommandInput
        placeholder='Type a command or search...'
        value={search}
        onValueChange={setSearch}
      />
      <CommandList>
        <CommandEmpty>{isPending ? 'Thinking...' : 'No results found.'}</CommandEmpty>

        {filteredStaticCommands.length > 0 && (
          <CommandGroup heading='Commands'>
            {filteredStaticCommands.map((cmd) => (
              <CommandItem
                key={cmd.id}
                value={cmd.id}
                onSelect={() => {
                  void executeCommand(cmd)
                }}
              >
                <span>{cmd.label}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}

        {aiResults.length > 0 && (
          <CommandGroup heading='AI Suggestions'>
            {aiResults.map((result) => (
              <CommandItem
                key={result.id}
                value={result.id}
                onSelect={() => {
                  void executeCommand(result)
                }}
              >
                <SparklesIcon className='mr-2 h-4 w-4 text-purple-500' />
                <span>{result.label}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {open && !tenantSlug && hasGlobalAdminAccess(role) && (
          <WorkspaceResults search={search} close={() => setOpen(false)} />
        )}
      </CommandList>
    </CommandDialog>
  )
}
