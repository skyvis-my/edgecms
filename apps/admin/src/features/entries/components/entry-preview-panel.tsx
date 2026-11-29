import { type ReactNode, type RefObject } from 'react'
import { EyeOff, Monitor, RefreshCw, Smartphone, Tablet } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type {
  CollectionDefinition,
  FieldDefinition,
} from '@/features/collections/api/collections-api'
import { renderContentToHtml } from '@edgecms/client'

type PreviewViewMode = 'iframe' | 'inspector'
type PreviewDevice = 'desktop' | 'tablet' | 'mobile'

type EntryPreviewPanelProps = {
  iframeReady: boolean
  previewView: PreviewViewMode
  setPreviewView: (view: PreviewViewMode) => void
  previewDevice: PreviewDevice
  setPreviewDevice: (device: PreviewDevice) => void
  computedPreviewUrl: string
  iframeRef: RefObject<HTMLIFrameElement | null>
  onClosePreview: () => void
  previewTargetUrl: string
  setPreviewTargetUrl: (url: string) => void
  previewToken: string | null
  onFetchPreviewToken: () => void
  onIframeLoad: () => void
  slug: string
  status: string
  activeLocale: string
  collection: CollectionDefinition
  entryData?: Record<string, unknown>
}

const previewModeTabClass =
  'px-2 py-0.5 rounded text-[11px] font-medium transition-colors'
const previewDeviceWidthClass: Record<PreviewDevice, string> = {
  desktop: 'w-full',
  tablet: 'w-[768px]',
  mobile: 'w-[375px]',
}

function reloadPreviewFrame(
  iframeRef: RefObject<HTMLIFrameElement | null>,
  url: string,
) {
  if (iframeRef.current) {
    iframeRef.current.src = url
  }
}

function PreviewConnectionStatus({ iframeReady }: { iframeReady: boolean }) {
  return (
    <div className='flex items-center gap-2'>
      <span className='relative flex size-2'>
        <span
          className={`absolute inline-flex size-full rounded-full opacity-75 ${
            iframeReady ? 'animate-ping bg-emerald-400' : 'bg-amber-400'
          }`}
        />
        <span
          className={`relative inline-flex size-2 rounded-full ${
            iframeReady ? 'bg-emerald-500' : 'bg-amber-500'
          }`}
        />
      </span>
      <span className='text-xs font-semibold'>Live Split-Pane Preview</span>
      <Badge
        variant='outline'
        className='text-[10px] py-0 px-1.5 h-4 text-emerald-600 border-emerald-200 bg-emerald-50'
      >
        {iframeReady ? 'Streaming Real-Time' : 'Bridge Active'}
      </Badge>
    </div>
  )
}

function PreviewModeTab({
  active,
  label,
  onSelect,
}: {
  active: boolean
  label: string
  onSelect: () => void
}) {
  return (
    <button
      type='button'
      onClick={onSelect}
      className={`${previewModeTabClass} ${
        active
          ? 'bg-primary text-primary-foreground'
          : 'text-muted-foreground hover:text-foreground'
      }`}
    >
      {label}
    </button>
  )
}

function PreviewModeSwitcher({
  previewView,
  setPreviewView,
}: {
  previewView: PreviewViewMode
  setPreviewView: (view: PreviewViewMode) => void
}) {
  return (
    <div className='flex items-center rounded-md border bg-background p-0.5 text-xs'>
      <PreviewModeTab
        active={previewView === 'iframe'}
        label='Iframe'
        onSelect={() => setPreviewView('iframe')}
      />
      <PreviewModeTab
        active={previewView === 'inspector'}
        label='Inspector'
        onSelect={() => setPreviewView('inspector')}
      />
    </div>
  )
}

function PreviewDeviceButton({
  active,
  onSelect,
  title,
  children,
}: {
  active: boolean
  onSelect: () => void
  title: string
  children: ReactNode
}) {
  return (
    <Button
      type='button'
      variant={active ? 'secondary' : 'ghost'}
      size='icon'
      className='size-6 rounded-sm'
      onClick={onSelect}
      title={title}
    >
      {children}
    </Button>
  )
}

function PreviewDeviceSwitcher({
  previewDevice,
  setPreviewDevice,
}: {
  previewDevice: PreviewDevice
  setPreviewDevice: (device: PreviewDevice) => void
}) {
  return (
    <div className='flex items-center rounded-md border bg-background p-0.5'>
      <PreviewDeviceButton
        active={previewDevice === 'desktop'}
        onSelect={() => setPreviewDevice('desktop')}
        title='Desktop View'
      >
        <Monitor className='size-3.5' />
      </PreviewDeviceButton>
      <PreviewDeviceButton
        active={previewDevice === 'tablet'}
        onSelect={() => setPreviewDevice('tablet')}
        title='Tablet View (768px)'
      >
        <Tablet className='size-3.5' />
      </PreviewDeviceButton>
      <PreviewDeviceButton
        active={previewDevice === 'mobile'}
        onSelect={() => setPreviewDevice('mobile')}
        title='Mobile View (375px)'
      >
        <Smartphone className='size-3.5' />
      </PreviewDeviceButton>
    </div>
  )
}

function PreviewTargetUrlBar({
  onFetchPreviewToken,
  previewTargetUrl,
  previewToken,
  setPreviewTargetUrl,
}: {
  onFetchPreviewToken: () => void
  previewTargetUrl: string
  previewToken: string | null
  setPreviewTargetUrl: (url: string) => void
}) {
  return (
    <div className='flex items-center gap-2 border-b bg-muted/20 px-3 py-2'>
      <Label
        htmlFor='preview-target-url'
        className='text-[11px] text-muted-foreground whitespace-nowrap'
      >
        Target URL:
      </Label>
      <Input
        id='preview-target-url'
        value={previewTargetUrl}
        onChange={(e) => setPreviewTargetUrl(e.target.value)}
        className='h-7 text-xs bg-background'
        placeholder='http://localhost:3000/preview'
      />
      {previewToken ? (
        <Badge
          variant='outline'
          className='text-[10px] font-mono shrink-0 text-emerald-600 bg-emerald-50'
          title={previewToken}
        >
          Token Signed
        </Badge>
      ) : (
        <Button
          type='button'
          variant='outline'
          size='sm'
          className='h-7 text-[11px] shrink-0'
          onClick={onFetchPreviewToken}
        >
          Get Token
        </Button>
      )}
    </div>
  )
}

function PreviewIframePane({
  computedPreviewUrl,
  iframeRef,
  onIframeLoad,
  previewDevice,
}: {
  computedPreviewUrl: string
  iframeRef: RefObject<HTMLIFrameElement | null>
  onIframeLoad: () => void
  previewDevice: PreviewDevice
}) {
  return (
    <div className='p-3 bg-muted/10 flex justify-center min-h-[620px]'>
      <div
        className={`transition-all duration-200 border rounded-lg shadow-inner overflow-hidden bg-white ${previewDeviceWidthClass[previewDevice]}`}
      >
        <iframe
          ref={iframeRef}
          src={computedPreviewUrl}
          className='w-full h-[620px] border-0'
          title='Live Split-Pane Draft Preview'
          data-testid='live-preview-iframe'
          onLoad={onIframeLoad}
        />
      </div>
    </div>
  )
}

function PreviewInspectorHeader({
  activeLocale,
  collection,
  slug,
  status,
}: {
  activeLocale: string
  collection: CollectionDefinition
  slug: string
  status: string
}) {
  return (
    <div className='border-b pb-3 space-y-1'>
      <div className='flex items-center justify-between'>
        <h3 className='text-sm font-semibold truncate'>
          {slug || 'Untitled Entry'}
        </h3>
        <Badge variant='secondary' className='text-xs'>
          {status}
        </Badge>
      </div>
      <p className='text-xs text-muted-foreground'>
        Locale: {activeLocale} • Collection: {collection.name} ({collection.slug})
      </p>
    </div>
  )
}

function isEmptyPreviewValue(value: unknown) {
  return value === undefined || value === null || value === ''
}

function PreviewFieldValue({
  field,
  value,
}: {
  field: FieldDefinition
  value: unknown
}) {
  if (field.type === 'richtext') {
    return (
      <div
        className='prose prose-sm max-w-none text-xs'
        dangerouslySetInnerHTML={{ __html: renderContentToHtml(value) }}
      />
    )
  }
  if (typeof value === 'object') {
    return (
      <pre className='text-[11px] bg-muted/40 p-2 rounded overflow-x-auto'>
        {JSON.stringify(value, null, 2)}
      </pre>
    )
  }
  return <p className='text-xs'>{String(value)}</p>
}

function PreviewFieldCard({
  field,
  value,
}: {
  field: FieldDefinition
  value: unknown
}) {
  if (isEmptyPreviewValue(value)) return null

  return (
    <div className='border rounded-md p-3 space-y-1.5 bg-muted/10'>
      <div className='flex items-center justify-between'>
        <span className='text-xs font-medium'>{field.name}</span>
        <Badge variant='outline' className='text-[10px]'>
          {field.type}
        </Badge>
      </div>
      <PreviewFieldValue field={field} value={value} />
    </div>
  )
}

function PreviewInspectorPane({
  activeLocale,
  collection,
  entryData,
  slug,
  status,
}: {
  activeLocale: string
  collection: CollectionDefinition
  entryData?: Record<string, unknown>
  slug: string
  status: string
}) {
  return (
    <div className='p-4 space-y-4 max-h-[620px] overflow-y-auto bg-background'>
      <PreviewInspectorHeader
        activeLocale={activeLocale}
        collection={collection}
        slug={slug}
        status={status}
      />

      <div className='space-y-3'>
        <h4 className='text-xs font-semibold text-muted-foreground uppercase tracking-wider'>
          Live Draft Data
        </h4>
        {collection.fields.map((field) => (
          <PreviewFieldCard
            key={field.name}
            field={field}
            value={entryData?.[field.name]}
          />
        ))}
      </div>
    </div>
  )
}

export function EntryPreviewPanel({
  iframeReady,
  previewView,
  setPreviewView,
  previewDevice,
  setPreviewDevice,
  computedPreviewUrl,
  iframeRef,
  onClosePreview,
  previewTargetUrl,
  setPreviewTargetUrl,
  previewToken,
  onFetchPreviewToken,
  onIframeLoad,
  slug,
  status,
  activeLocale,
  collection,
  entryData,
}: EntryPreviewPanelProps) {
  return (
    <Card className='overflow-hidden border-primary/20 shadow-lg bg-card'>
      {/* Panel Header */}
      <div className='flex items-center justify-between border-b bg-muted/40 px-3 py-2'>
        <PreviewConnectionStatus iframeReady={iframeReady} />

        <div className='flex items-center gap-1.5'>
          {/* Mode switcher: Iframe vs Inspector */}
          <PreviewModeSwitcher
            previewView={previewView}
            setPreviewView={setPreviewView}
          />

          {/* Device switcher */}
          {previewView === 'iframe' && (
            <PreviewDeviceSwitcher
              previewDevice={previewDevice}
              setPreviewDevice={setPreviewDevice}
            />
          )}

          <Button
            type='button'
            variant='ghost'
            size='icon'
            className='size-7'
            onClick={() => reloadPreviewFrame(iframeRef, computedPreviewUrl)}
            title='Reload Preview Iframe'
          >
            <RefreshCw className='size-3.5' />
          </Button>

          <Button
            type='button'
            variant='ghost'
            size='icon'
            className='size-7'
            onClick={onClosePreview}
            title='Close Preview'
          >
            <EyeOff className='size-3.5' />
          </Button>
        </div>
      </div>

      {/* Target URL bar */}
      <PreviewTargetUrlBar
        onFetchPreviewToken={onFetchPreviewToken}
        previewTargetUrl={previewTargetUrl}
        previewToken={previewToken}
        setPreviewTargetUrl={setPreviewTargetUrl}
      />

      {/* Preview Content */}
      {previewView === 'iframe' ? (
        <PreviewIframePane
          computedPreviewUrl={computedPreviewUrl}
          iframeRef={iframeRef}
          onIframeLoad={onIframeLoad}
          previewDevice={previewDevice}
        />
      ) : (
        <PreviewInspectorPane
          activeLocale={activeLocale}
          collection={collection}
          entryData={entryData}
          slug={slug}
          status={status}
        />
      )}
    </Card>
  )
}
