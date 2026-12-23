import { useState, type ReactNode } from 'react'
import { Card, CardContent } from '@/components/ui/card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useVersion, useVersionDiff } from '@/features/versioning/api'
import { VersionDiff } from '@/features/versioning/components/version-diff'
import { VersionHistory } from '@/features/versioning/components/version-history'
import type { Entry } from '../api/entries-api'

export type RollbackTarget = {
  id: string
  version: number
  timestamp: string
}

type DiffPair = { v1: string; v2: string }
type ActiveTab = 'content' | 'history' | 'diff'

function EntryHistoryTab({
  entry,
  onDiffRequest,
}: {
  entry: Entry
  onDiffRequest: (v1: string, v2: string) => void
}) {
  return (
    <Card>
      <CardContent className='p-0'>
        <VersionHistory
          entryId={entry.id}
          currentVersion={entry.version}
          isOpen={true}
          onToggle={() => {}}
          onDiffRequest={onDiffRequest}
        />
      </CardContent>
    </Card>
  )
}

function EntryDiffComparison({
  entryId,
  pair,
  onRollbackRequest,
}: {
  entryId: string
  pair: DiffPair | null
  onRollbackRequest: (target: RollbackTarget) => void
}) {
  const versionId = pair?.v1 ?? ''
  const againstId = pair?.v2 ?? ''

  const { data: selectedVersionOne } = useVersion(entryId, versionId)
  const { data: selectedVersionTwo } = useVersion(entryId, againstId)
  const { data: versionDiffs, isLoading } = useVersionDiff(entryId, versionId, againstId)

  const requestRollback = () => {
    if (!selectedVersionOne) return
    onRollbackRequest({
      id: selectedVersionOne.id,
      version: selectedVersionOne.version,
      timestamp: selectedVersionOne.createdAt,
    })
  }

  return (
    <Card>
      <CardContent className='space-y-4 p-5 sm:p-6'>
        <h3 className='text-sm font-medium text-muted-foreground'>Version Diff</h3>
        {isLoading ? (
          <p className='text-sm text-muted-foreground'>Loading diff...</p>
        ) : (
          <VersionDiff
            diffs={versionDiffs ?? []}
            olderVersion={selectedVersionOne?.version ?? 0}
            newerVersion={selectedVersionTwo?.version ?? 0}
            onRollback={requestRollback}
            rollbackDisabled={!selectedVersionOne}
          />
        )}
      </CardContent>
    </Card>
  )
}

export function EntryVersionTabs({
  editableEntry,
  content,
  onRollbackRequest,
}: {
  editableEntry?: Entry
  content: ReactNode
  onRollbackRequest: (target: RollbackTarget) => void
}) {
  const [activeTab, setActiveTab] = useState<ActiveTab>('content')
  const [selectedDiffPair, setSelectedDiffPair] = useState<DiffPair | null>(null)

  if (!editableEntry) return <>{content}</>

  const showDiff = Boolean(editableEntry && selectedDiffPair)

  const handleDiffRequest = (v1: string, v2: string) => {
    setSelectedDiffPair({ v1, v2 })
    setActiveTab('diff')
  }

  return (
    <Tabs
      value={activeTab}
      onValueChange={(value) => setActiveTab(value as ActiveTab)}
      className='gap-3'
    >
      <TabsList aria-label='Entry views' className='-ms-2 gap-1 bg-transparent p-0 [&_button]:text-muted-foreground [&_button[data-state=active]]:border-transparent [&_button[data-state=active]]:bg-muted [&_button[data-state=active]]:text-foreground [&_button[data-state=active]]:shadow-none'>
        <TabsTrigger value='content'>Content</TabsTrigger>
        {editableEntry && <TabsTrigger value='history'>History</TabsTrigger>}
        {showDiff && <TabsTrigger value='diff'>Diff</TabsTrigger>}
      </TabsList>

      <TabsContent value='content' className='space-y-4'>
        {content}
      </TabsContent>

      {editableEntry && (
        <TabsContent value='history'>
          <EntryHistoryTab entry={editableEntry} onDiffRequest={handleDiffRequest} />
        </TabsContent>
      )}

      {showDiff && (
        <TabsContent value='diff'>
          <EntryDiffComparison
            entryId={editableEntry?.id ?? ''}
            pair={selectedDiffPair}
            onRollbackRequest={onRollbackRequest}
          />
        </TabsContent>
      )}
    </Tabs>
  )
}
