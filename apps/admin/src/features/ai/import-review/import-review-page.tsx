import { Check, FileText, Loader2, Play, Upload, WandSparkles, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Separator } from '@/components/ui/separator'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import {
  useAnalyzeImportBatch,
  useApplySuggestionSet,
  useCreateImportBatch,
  useDryRunSuggestionSet,
  useImportBatch,
  useUpdateSuggestion,
  useUploadImportSource,
  type AiSuggestion,
} from '../api'

type ImportBatchDetail = NonNullable<ReturnType<typeof useImportBatch>['data']>
type ImportSource = ImportBatchDetail['sources'][number]
type DryRunResult = NonNullable<ReturnType<typeof useDryRunSuggestionSet>['data']>
type FieldChangeHandler = (value: string) => void

function stringifyValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function statusVariant(status: string): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'accepted' || status === 'ready' || status === 'ready_for_review') return 'default'
  if (status === 'rejected' || status === 'failed' || status === 'unsupported') return 'destructive'
  if (status === 'warning') return 'outline'
  return 'secondary'
}

function StatusBadge({ status }: { status?: string | null }) {
  return status ? <Badge variant={statusVariant(status)}>{status}</Badge> : null
}

function parseTargetLocales(value: string): string[] {
  return value
    .split(',')
    .map((locale) => locale.trim())
    .filter(Boolean)
}

function isIntakeReady(input: {
  intent: string
  targetCollectionSlug: string
  sourceText: string
  file: File | null
}): boolean {
  if (!input.intent.trim()) return false
  if (!input.targetCollectionSlug.trim()) return false
  return Boolean(input.sourceText.trim()) || Boolean(input.file)
}

function SuggestionCitations({ suggestion }: { suggestion: AiSuggestion }) {
  return (
    <div className='max-w-64 space-y-1 text-xs text-muted-foreground'>
      {(suggestion.citationsJson ?? []).slice(0, 3).map((citation) => (
        <div key={citation.id}>
          <span className='font-medium text-foreground'>{citation.label}</span>
          {citation.snippet ? `: ${citation.snippet}` : null}
        </div>
      ))}
    </div>
  )
}

function SuggestionBadges({ suggestion }: { suggestion: AiSuggestion }) {
  return (
    <div className='flex flex-wrap items-center gap-2'>
      <Badge variant={statusVariant(suggestion.status)}>{suggestion.status}</Badge>
      <Badge variant='outline'>{suggestion.operation.replace('_', ' ')}</Badge>
      {suggestion.locale ? <Badge variant='secondary'>{suggestion.locale}</Badge> : null}
    </div>
  )
}

function SuggestionRow({
  batchId,
  suggestion,
}: {
  batchId: string
  suggestion: AiSuggestion
}) {
  const updateSuggestion = useUpdateSuggestion()
  const [editedValue, setEditedValue] = useState(
    stringifyValue(suggestion.editedValueJson ?? suggestion.suggestedValueJson)
  )
  const accepted = suggestion.status === 'accepted'
  const disabled = suggestion.status === 'warning' || updateSuggestion.isPending

  return (
    <TableRow>
      <TableCell className='align-top'>
        <Checkbox
          checked={accepted}
          disabled={disabled}
          onCheckedChange={(checked) => {
            updateSuggestion.mutate({
              batchId,
              suggestionId: suggestion.id,
              status: checked ? 'accepted' : 'pending',
              editedValue,
            })
          }}
        />
      </TableCell>
      <TableCell className='align-top'>
        <div className='space-y-2'>
          <SuggestionBadges suggestion={suggestion} />
          <div className='text-sm font-medium'>{suggestion.fieldPath ?? 'New entry'}</div>
          {suggestion.warning ? (
            <div className='text-xs text-destructive'>{suggestion.warning}</div>
          ) : null}
        </div>
      </TableCell>
      <TableCell className='align-top'>
        <Textarea
          value={editedValue}
          disabled={disabled}
          className='min-h-24 font-mono text-xs'
          onChange={(event) => setEditedValue(event.target.value)}
          onBlur={() => {
            if (!disabled) {
              updateSuggestion.mutate({
                batchId,
                suggestionId: suggestion.id,
                editedValue,
              })
            }
          }}
        />
      </TableCell>
      <TableCell className='align-top text-sm'>{suggestion.confidence > 0 ? `${suggestion.confidence}%` : '—'}</TableCell>
      <TableCell className='align-top'>
        <SuggestionCitations suggestion={suggestion} />
      </TableCell>
      <TableCell className='align-top'>
        <div className='flex gap-2'>
          <Button
            size='sm'
            variant='outline'
            disabled={disabled}
            onClick={() =>
              updateSuggestion.mutate({
                batchId,
                suggestionId: suggestion.id,
                status: 'accepted',
                editedValue,
              })
            }
          >
            <Check className='size-4' />
          </Button>
          <Button
            size='sm'
            variant='outline'
            disabled={updateSuggestion.isPending}
            onClick={() =>
              updateSuggestion.mutate({
                batchId,
                suggestionId: suggestion.id,
                status: 'rejected',
                editedValue,
              })
            }
          >
            <X className='size-4' />
          </Button>
        </div>
      </TableCell>
    </TableRow>
  )
}

type IntakeCardProps = {
  intent: string
  targetCollectionSlug: string
  targetEntryId: string
  sourceLocale: string
  targetLocales: string
  sourceText: string
  pending: boolean
  disabled: boolean
  onIntentChange: FieldChangeHandler
  onTargetCollectionSlugChange: FieldChangeHandler
  onTargetEntryIdChange: FieldChangeHandler
  onSourceLocaleChange: FieldChangeHandler
  onTargetLocalesChange: FieldChangeHandler
  onSourceTextChange: FieldChangeHandler
  onFileChange: (file: File | null) => void
  onAnalyze: () => void
}

function IntakeCard({
  intent,
  targetCollectionSlug,
  targetEntryId,
  sourceLocale,
  targetLocales,
  sourceText,
  pending,
  disabled,
  onIntentChange,
  onTargetCollectionSlugChange,
  onTargetEntryIdChange,
  onSourceLocaleChange,
  onTargetLocalesChange,
  onSourceTextChange,
  onFileChange,
  onAnalyze,
}: IntakeCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className='text-base'>Intake</CardTitle>
      </CardHeader>
      <CardContent className='grid gap-4'>
        <div className='grid gap-2'>
          <Label htmlFor='intent'>Intent</Label>
          <Textarea
            id='intent'
            value={intent}
            onChange={(event) => onIntentChange(event.target.value)}
            placeholder='Turn this brochure into draft product content.'
          />
        </div>
        <div className='grid gap-4 md:grid-cols-2'>
          <div className='grid gap-2'>
            <Label htmlFor='targetCollectionSlug'>Target collection slug</Label>
            <Input
              id='targetCollectionSlug'
              value={targetCollectionSlug}
              onChange={(event) => onTargetCollectionSlugChange(event.target.value)}
              placeholder='products'
            />
          </div>
          <div className='grid gap-2'>
            <Label htmlFor='targetEntryId'>Existing entry id</Label>
            <Input
              id='targetEntryId'
              value={targetEntryId}
              onChange={(event) => onTargetEntryIdChange(event.target.value)}
              placeholder='optional'
            />
          </div>
        </div>
        <div className='grid gap-4 md:grid-cols-2'>
          <div className='grid gap-2'>
            <Label htmlFor='sourceLocale'>Source locale</Label>
            <Input
              id='sourceLocale'
              value={sourceLocale}
              onChange={(event) => onSourceLocaleChange(event.target.value)}
            />
          </div>
          <div className='grid gap-2'>
            <Label htmlFor='targetLocales'>Target locales</Label>
            <Input
              id='targetLocales'
              value={targetLocales}
              onChange={(event) => onTargetLocalesChange(event.target.value)}
              placeholder='ms-MY, zh-CN'
            />
          </div>
        </div>
        <div className='grid gap-2'>
          <Label htmlFor='sourceText'>Raw text</Label>
          <Textarea
            id='sourceText'
            value={sourceText}
            className='min-h-32'
            onChange={(event) => onSourceTextChange(event.target.value)}
          />
        </div>
        <div className='grid gap-2'>
          <Label htmlFor='sourceFile'>File source</Label>
          <Input
            id='sourceFile'
            type='file'
            onChange={(event) => onFileChange(event.target.files?.[0] ?? null)}
          />
        </div>
        <Button className='w-fit gap-2' disabled={disabled} onClick={onAnalyze}>
          {pending ? <Loader2 className='size-4 animate-spin' /> : <WandSparkles className='size-4' />}
          Analyze
        </Button>
      </CardContent>
    </Card>
  )
}

function AnalysisSourceItem({ source }: { source: ImportSource }) {
  return (
    <div className='flex items-center justify-between gap-3 text-sm'>
      <span className='flex min-w-0 items-center gap-2'>
        {source.kind === 'file' ? <Upload className='size-4' /> : <FileText className='size-4' />}
        <span className='truncate'>{source.filename ?? source.kind}</span>
      </span>
      <StatusBadge status={source.extractionStatus} />
    </div>
  )
}

function AnalysisProgressCard({ detail, sourceLocale }: { detail?: ImportBatchDetail; sourceLocale: string }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className='text-base'>Analysis Progress</CardTitle>
      </CardHeader>
      <CardContent className='space-y-4'>
        <div className='space-y-2'>
          {(detail?.sources ?? []).length === 0 ? (
            <div className='text-sm text-muted-foreground'>Ready for first import</div>
          ) : (
            detail?.sources.map((source) => <AnalysisSourceItem key={source.id} source={source} />)
          )}
        </div>
        <Separator />
        <div className='space-y-2 text-sm'>
          <div>Source locale: {detail?.localeMatrix.sourceLocale ?? sourceLocale}</div>
          <div>
            Target locales:{' '}
            {detail?.localeMatrix.targetLocales.length
              ? detail.localeMatrix.targetLocales.join(', ')
              : 'none'}
          </div>
          {detail?.warnings.map((warning) => (
            <div key={warning} className='text-destructive'>
              {warning}
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  )
}

type ReviewToolbarProps = {
  canDryRun: boolean
  canApply: boolean
  dryRunPending: boolean
  applyPending: boolean
  onDryRun: () => void
  onApply: () => void
}

function ReviewToolbar({
  canDryRun,
  canApply,
  dryRunPending,
  applyPending,
  onDryRun,
  onApply,
}: ReviewToolbarProps) {
  return (
    <div className='flex flex-wrap items-center justify-between gap-3'>
      <h2 className='text-lg font-semibold tracking-normal'>Suggestion Review</h2>
      <div className='flex flex-wrap gap-2'>
        <Button variant='outline' disabled={!canDryRun || dryRunPending} onClick={onDryRun}>
          <Play className='size-4' />
          Dry-run
        </Button>
        <Button disabled={!canApply || applyPending} onClick={onApply}>
          Apply selected
        </Button>
      </div>
    </div>
  )
}

function SuggestionTable({ rows, batchId }: { rows: AiSuggestion[]; batchId?: string }) {
  return (
    <div className='overflow-hidden rounded-md border'>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className='w-12'>Accept</TableHead>
            <TableHead>Target</TableHead>
            <TableHead>Suggested value</TableHead>
            <TableHead>Confidence</TableHead>
            <TableHead>Citations</TableHead>
            <TableHead className='w-28'>Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 || !batchId ? (
            <TableRow>
              <TableCell colSpan={6} className='h-24 text-center text-muted-foreground'>
                Ready for first import
              </TableCell>
            </TableRow>
          ) : (
            rows.map((suggestion) => (
              <SuggestionRow key={suggestion.id} batchId={batchId} suggestion={suggestion} />
            ))
          )}
        </TableBody>
      </Table>
    </div>
  )
}

function ApplyPreviewCard({ dryRun }: { dryRun?: DryRunResult | null }) {
  return (
    <section className='space-y-3'>
      <h2 className='text-lg font-semibold tracking-normal'>Apply Preview</h2>
      <div className='rounded-md border p-4 text-sm'>
        {dryRun ? (
          <div className='space-y-2'>
            <div>Command count: {dryRun.commands.length}</div>
            <div>Dry-run hash: {dryRun.dryRunHash}</div>
            <pre className='max-h-72 overflow-auto rounded bg-muted p-3 text-xs'>
              {JSON.stringify(dryRun.commandResults, null, 2)}
            </pre>
          </div>
        ) : (
          <div className='text-muted-foreground'>Accept suggestions, then run preview.</div>
        )}
      </div>
    </section>
  )
}

export function ImportReviewPage() {
  const [batchId, setBatchId] = useState<string>()
  const [intent, setIntent] = useState('')
  const [targetCollectionSlug, setTargetCollectionSlug] = useState('')
  const [targetEntryId, setTargetEntryId] = useState('')
  const [sourceLocale, setSourceLocale] = useState('en')
  const [targetLocales, setTargetLocales] = useState('')
  const [sourceText, setSourceText] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [dryRunHash, setDryRunHash] = useState<string>()

  const createBatch = useCreateImportBatch()
  const uploadSource = useUploadImportSource()
  const analyzeBatch = useAnalyzeImportBatch()
  const dryRunSet = useDryRunSuggestionSet()
  const applySet = useApplySuggestionSet()
  const batchQuery = useImportBatch(batchId)
  const detail = batchQuery.data

  const acceptedCount = useMemo(
    () => detail?.suggestions.rows.filter((suggestion) => suggestion.status === 'accepted').length ?? 0,
    [detail]
  )
  const suggestionSetId = detail?.suggestionSet?.id
  const canDryRun = Boolean(suggestionSetId && acceptedCount > 0)
  const canApply = Boolean(suggestionSetId && (dryRunHash || detail?.suggestionSet?.dryRunHash))
  const intakePending = createBatch.isPending || uploadSource.isPending || analyzeBatch.isPending
  const intakeDisabled =
    intakePending || !isIntakeReady({ intent, targetCollectionSlug, sourceText, file })

  async function startImport() {
    const created = await createBatch.mutateAsync({
      intent,
      targetCollectionSlug: targetCollectionSlug || undefined,
      targetEntryId: targetEntryId || undefined,
      sourceLocale,
      targetLocales: parseTargetLocales(targetLocales),
    })
    setBatchId(created.batch.id)
    if (sourceText.trim()) {
      await uploadSource.mutateAsync({ batchId: created.batch.id, text: sourceText })
    }
    if (file) {
      await uploadSource.mutateAsync({ batchId: created.batch.id, file })
    }
    await analyzeBatch.mutateAsync(created.batch.id)
  }

  async function runDryRun() {
    if (!suggestionSetId || !batchId) return
    const result = await dryRunSet.mutateAsync({ suggestionSetId, batchId })
    setDryRunHash(result.dryRunHash)
  }

  function applySelected() {
    if (!suggestionSetId || !batchId) return
    applySet.mutate({
      suggestionSetId,
      batchId,
      dryRunHash: dryRunHash ?? detail?.suggestionSet?.dryRunHash ?? '',
    })
  }

  return (
    <div className='flex flex-col gap-6 p-6'>
      <div className='flex flex-wrap items-start justify-between gap-4'>
        <div>
          <h1 className='text-2xl font-semibold tracking-normal'>AI Import Review</h1>
          <p className='text-sm text-muted-foreground'>
            Suggestions only. Nothing changes until dry-run passes and selected changes are applied.
          </p>
        </div>
        <StatusBadge status={detail?.batch.status} />
      </div>

      <section className='grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]'>
        <IntakeCard
          intent={intent}
          targetCollectionSlug={targetCollectionSlug}
          targetEntryId={targetEntryId}
          sourceLocale={sourceLocale}
          targetLocales={targetLocales}
          sourceText={sourceText}
          pending={intakePending}
          disabled={intakeDisabled}
          onIntentChange={setIntent}
          onTargetCollectionSlugChange={setTargetCollectionSlug}
          onTargetEntryIdChange={setTargetEntryId}
          onSourceLocaleChange={setSourceLocale}
          onTargetLocalesChange={setTargetLocales}
          onSourceTextChange={setSourceText}
          onFileChange={setFile}
          onAnalyze={startImport}
        />
        <AnalysisProgressCard detail={detail} sourceLocale={sourceLocale} />
      </section>

      <section className='space-y-3'>
        <ReviewToolbar
          canDryRun={canDryRun}
          canApply={canApply}
          dryRunPending={dryRunSet.isPending}
          applyPending={applySet.isPending}
          onDryRun={runDryRun}
          onApply={applySelected}
        />
        <SuggestionTable rows={detail?.suggestions.rows ?? []} batchId={detail?.batch.id} />
      </section>

      <ApplyPreviewCard dryRun={dryRunSet.data} />
    </div>
  )
}
