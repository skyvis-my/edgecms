import { memo, useCallback } from 'react'
import { InlineAiAssist } from '@/features/ai/components/inline-ai-assist'
import { Badge } from '@/components/ui/badge'
import { Label } from '@/components/ui/label'
import type { FieldDefinition } from '@/features/collections/api/collections-api'
import {
  getLocaleValue,
  type ArrayItemSubfield,
} from '@edgecms/schemas/editor'
import { FIELD_RENDERERS } from './field-renderers'

type FieldRendererProps = {
  field: FieldDefinition
  value: unknown
  onChange: (value: unknown) => void
  error?: string
  disabled?: boolean
  entryId?: string
  collectionId?: string
  collectionSlug?: string
  variant?: 'title' | 'body'
  activeLocale?: string
}

function FieldRendererImpl({
  field,
  value,
  onChange,
  error,
  disabled,
  entryId,
  collectionId,
  collectionSlug,
  variant,
  activeLocale,
}: FieldRendererProps) {
  const { type, name, required, localizable } = field
  const fieldId = `entry-field-${name}`
  const errorId = `${fieldId}-error`

  const currentValue = getLocaleValue(
    value,
    !!localizable,
    activeLocale,
  )

  const handleLocaleChange = useCallback(
    (newValue: unknown) => {
      if (!localizable || !activeLocale) {
        onChange(newValue)
        return
      }
      const currentLocaleMap =
        (value as Record<string, unknown>) || {}
      onChange({ ...currentLocaleMap, [activeLocale]: newValue })
    },
    [localizable, activeLocale, onChange, value],
  )

  const itemSubfields =
    (field.options?.itemFields as ArrayItemSubfield[] | undefined) ??
    []

  const componentOption = typeof field.options?.component === 'string' ? field.options.component : undefined
  const Renderer =
    (componentOption ? FIELD_RENDERERS[componentOption] : undefined) ??
    FIELD_RENDERERS[type] ??
    FIELD_RENDERERS.default

  return (
    <div data-field-variant={variant} className='group/ai space-y-2 data-[field-variant]:space-y-0'>
      <Label htmlFor={fieldId} className='flex items-center gap-2'>
        <span className={variant === 'title' || (variant === 'body' && /^body$/i.test(name)) ? 'sr-only' : undefined}>
          {name}
          {required && (
            <>
              <span
                className='ml-1 text-red-500'
                aria-hidden='true'
              >
                *
              </span>
              <span className='sr-only'>required</span>
            </>
          )}
        </span>
        {localizable && activeLocale && (
          <Badge
            variant='outline'
            className='text-[10px] px-1.5 py-0'
          >
            {activeLocale.toUpperCase()}
          </Badge>
        )}
      </Label>
      <Renderer
        fieldId={fieldId}
        variant={variant}
        name={name}
        currentValue={currentValue}
        onChange={handleLocaleChange}
        error={error}
        errorId={errorId}
        disabled={disabled}
        field={field}
        entryId={entryId}
        collectionId={collectionId}
        itemSubfields={itemSubfields}
      />
      {!disabled && collectionSlug && type === 'text' && Renderer === FIELD_RENDERERS.text &&
        (currentValue == null || typeof currentValue === 'string') && (
          <div className='pointer-events-none opacity-0 transition-opacity group-hover/ai:pointer-events-auto group-focus-within/ai:pointer-events-auto has-[[aria-expanded=true]]:pointer-events-auto motion-reduce:transition-none group-focus-within/ai:opacity-100 group-hover/ai:opacity-100 has-[[aria-expanded=true]]:opacity-100'>
            <InlineAiAssist
              key={JSON.stringify([collectionId, entryId, name, activeLocale])}
              fieldName={name}
              fieldType={type}
              currentValue={currentValue ?? ''}
              collectionSlug={collectionSlug}
              entryId={entryId}
              onAcceptSuggestion={handleLocaleChange}
            />
          </div>
        )}
      {error && (
        <p
          id={errorId}
          className='text-sm text-red-600'
          role='alert'
          aria-live='polite'
        >
          {error}
        </p>
      )}
    </div>
  )
}

/**
 * Memoized: props are per-field primitives/stable references (field def from
 * the collection memo, controller value/onChange, error string), so a parent
 * re-render that did not touch this field skips it entirely (W4-05R parity).
 */
export const FieldRenderer = memo(FieldRendererImpl)
