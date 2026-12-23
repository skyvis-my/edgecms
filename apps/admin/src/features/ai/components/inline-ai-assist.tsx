import { Check, ChevronDown, ChevronUp, Loader2, Sparkles, X } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { useAiCommand } from '../api'
import { getCurrentTenantSlug } from '@/lib/tenant-storage'
import { logger } from '@/lib/logger'

type InlineAiAssistProps = {
  fieldName: string
  fieldType: string
  currentValue: unknown
  collectionSlug: string
  onAcceptSuggestion: (value: unknown) => void
  entryId?: string
}

export function InlineAiAssist({
  fieldName,
  fieldType,
  currentValue,
  collectionSlug,
  onAcceptSuggestion,
  entryId,
}: InlineAiAssistProps) {
  const [source, setSource] = useState<unknown>(null)
  const [notice, setNotice] = useState('')
  const [suggestion, setSuggestion] = useState<unknown>(null)
  const [showSuggestion, setShowSuggestion] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const aiCommandMutation = useAiCommand()

  const handleRequestSuggestion = async () => {
    const routeTenant = window.location.pathname.match(/^\/tenants\/([^/]+)\//)?.[1]
    if (routeTenant && routeTenant !== getCurrentTenantSlug()) {
      setNotice('Workspace changed. Reopen this entry to request a suggestion.')
      return
    }
    setNotice('')
    setSource(currentValue)
    setShowSuggestion(false)
    setExpanded(false)
    const prompt = 'Suggest a ' + fieldType + ' value for ' + fieldName + ' in ' + collectionSlug +
      '. Current field text: ' + JSON.stringify(currentValue)

    try {
      const response = await aiCommandMutation.mutateAsync({
        prompt,
        context: {
          collectionSlug,
          entryId,
        },
        dryRun: true,
      })

      const updateCommand = response.commands.find(
        (cmd) => cmd.type === 'updateEntry' || cmd.type === 'createEntry'
      )

      if (updateCommand?.payload?.data) {
        const suggestedValue = (updateCommand.payload.data as Record<string, unknown>)[fieldName]
        if (typeof suggestedValue === 'string' && suggestedValue.trim()) {
          setSuggestion(suggestedValue)
          setShowSuggestion(true)
          return
        }
      }
      setNotice('No text suggestion available.')
    } catch (error) {
      logger.error('AI suggestion error:', error)
    }
  }

  const handleAccept = () => {
    if (suggestion !== null && currentValue === source) {
      onAcceptSuggestion(suggestion)
      setShowSuggestion(false)
      setSuggestion(null)
    }
  }

  const handleReject = () => {
    setShowSuggestion(false)
    setSuggestion(null)
  }

  const isLoading = aiCommandMutation.isPending

  return (
    <div className='relative inline-block'>
      <Button
        type='button'
        variant='ghost'
        size='sm'
        className='h-6 w-6 p-0 hover:bg-accent'
        onClick={handleRequestSuggestion}
        disabled={isLoading}
        title='AI Suggest'
        aria-label={'AI tools for ' + fieldName}
        aria-expanded={showSuggestion || isLoading || !!notice}
      >
        {isLoading ? (
          <Loader2 className='h-3.5 w-3.5 animate-spin text-muted-foreground' />
        ) : (
          <Sparkles className='h-3.5 w-3.5 text-muted-foreground hover:text-purple-500' />
        )}
      </Button>

      {notice && <span role='status' className='ms-2 text-xs text-muted-foreground'>{notice}</span>}
      {showSuggestion && source !== currentValue && (
        <span role='status' className='text-xs text-muted-foreground'>Text changed. Request a new suggestion.</span>
      )}
      {showSuggestion && source === currentValue && (
        <div className='mt-2 p-3 border rounded-md bg-purple-50 dark:bg-purple-950/20 border-purple-200 dark:border-purple-800 animate-in slide-in-from-top-2'>
          <div className='flex items-start justify-between gap-2'>
            <div className='flex-1 min-w-0'>
              <p className='text-xs font-medium text-purple-700 dark:text-purple-300 mb-1'>
                AI Suggestion
              </p>
              <p className='text-sm break-words'>
                {typeof suggestion === 'string' && suggestion.length > 100 && !expanded ? (
                  <>
                    {suggestion.slice(0, 100)}...
                    <button
                      type='button'
                      className='inline-flex items-center gap-0.5 text-purple-600 dark:text-purple-400 underline ml-1'
                      onClick={() => setExpanded(true)}
                    >
                      Show more
                      <ChevronDown className='h-3 w-3' />
                    </button>
                  </>
                ) : typeof suggestion === 'string' && suggestion.length > 100 && expanded ? (
                  <>
                    {suggestion}
                    <button
                      type='button'
                      className='inline-flex items-center gap-0.5 text-purple-600 dark:text-purple-400 underline ml-1'
                      onClick={() => setExpanded(false)}
                    >
                      Show less
                      <ChevronUp className='h-3 w-3' />
                    </button>
                  </>
                ) : (
                  String(suggestion)
                )}
              </p>
            </div>
            <div className='flex gap-1 flex-shrink-0'>
              <Button
                type='button'
                variant='ghost'
                size='sm'
                className='h-7 w-7 p-0 hover:bg-purple-200 dark:hover:bg-purple-900'
                onClick={handleAccept}
                title='Accept suggestion'
              >
                <Check className='h-3.5 w-3.5 text-green-600 dark:text-green-400' />
              </Button>
              <Button
                type='button'
                variant='ghost'
                size='sm'
                className='h-7 w-7 p-0 hover:bg-purple-200 dark:hover:bg-purple-900'
                onClick={handleReject}
                title='Reject suggestion'
              >
                <X className='h-3.5 w-3.5 text-red-600 dark:text-red-400' />
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
