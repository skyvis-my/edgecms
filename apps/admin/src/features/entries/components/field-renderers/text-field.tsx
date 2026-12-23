import * as React from 'react'
import { Suspense } from 'react'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Skeleton } from '@/components/ui/skeleton'
import type { JSONContent } from './rich-text-editor'
import type { FieldTypeProps } from './types'

const RichTextEditor = React.lazy(() => import('./rich-text-editor'))

const borderlessControl =
  'border-0 bg-transparent shadow-none focus-visible:border-0 focus-visible:ring-0 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring/50 dark:bg-transparent'

export function TextField({
  fieldId,
  name,
  currentValue,
  onChange,
  error,
  errorId,
  disabled,
  field,
  variant,
}: FieldTypeProps) {
  const textComponent = field.options?.component as string | undefined

  const placeholder = variant === 'title' && /^title$/i.test(name)
    ? 'Title'
    : variant === 'body' && /^body$/i.test(name) ? 'Start writing…' : 'Enter ' + name

  if (textComponent === 'textarea' || variant === 'title') {
    return (
      <Textarea
        id={fieldId}
        value={(currentValue as string) || ''}
        onChange={(e) => onChange(textComponent === 'textarea'
          ? e.target.value : e.target.value.replace(/[\r\n]+/g, ' '))}
        onKeyDown={(event) => {
          if (textComponent !== 'textarea' && event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault()
            const body = event.currentTarget.form?.querySelector<HTMLElement>(
              '[data-field-variant="body"] :is(textarea, input, [contenteditable="true"]):not(:disabled)'
            )
            body?.focus()
          }
        }}
        placeholder={placeholder}
        rows={variant === 'title' ? 1 : 4}
        disabled={disabled}
        aria-invalid={!!error}
        aria-describedby={error ? errorId : undefined}
        className={
          variant === 'title'
            ? `${borderlessControl} min-h-0 resize-none px-0 py-1 text-3xl font-semibold leading-tight tracking-tight md:text-4xl`
            : variant === 'body'
              ? `${borderlessControl} resize-none px-0 text-lg leading-7 md:text-lg`
              : undefined
        }
      />
    )
  }

  return (
    <Input
      id={fieldId}
      value={(currentValue as string) || ''}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      disabled={disabled}
      aria-invalid={!!error}
      aria-describedby={error ? errorId : undefined}
      className={
        variant === 'body'
          ? `${borderlessControl} resize-none px-0 text-lg leading-7 md:text-lg`
          : undefined
      }
    />
  )
}

export function RichTextField({
  fieldId,
  name,
  currentValue,
  onChange,
  error,
  errorId,
  disabled,
  variant,
}: FieldTypeProps) {
  const isJsonObject = typeof currentValue === 'object' && currentValue !== null
  return (
    <Suspense
      fallback={
        <div className="space-y-2">
          <Skeleton className="h-9 w-full rounded-md border" />
          <Skeleton className="h-32 w-full rounded-md border" />
        </div>
      }
    >
      <RichTextEditor
        id={fieldId}
        value={(currentValue as string | JSONContent) ?? ''}
        outputFormat={isJsonObject ? 'json' : undefined}
        onChange={(val, json) => {
          if (isJsonObject) {
            onChange(json ?? val)
          } else {
            onChange(val)
          }
        }}
        placeholder={`Enter ${name}`}
        disabled={disabled}
        borderless={variant === 'body'}
        aria-invalid={!!error}
        aria-describedby={error ? errorId : undefined}
      />
    </Suspense>
  )
}
