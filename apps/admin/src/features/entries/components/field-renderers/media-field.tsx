import { Input } from '@/components/ui/input'
import { AssetPicker, formatMediaConstraintsHint } from '@/features/assets/asset-picker'
import type { FieldTypeProps } from './types'

export function MediaField({
  fieldId,
  name,
  currentValue,
  onChange,
  error,
  errorId,
  disabled,
  field,
  collectionId,
}: FieldTypeProps) {
  // R42 PE-184: surface the field's accept/maxSizeBytes constraints in
  // the picker (and a hint line) instead of failing only at save time.
  // R43 PE-232: editor writes accept as string[] — normalize to the
  // picker's comma-string form.
  const acceptOption = field.options?.accept
  const accept =
    typeof acceptOption === 'string'
      ? acceptOption
      : Array.isArray(acceptOption)
        ? acceptOption.filter((t): t is string => typeof t === 'string').join(', ') || undefined
        : undefined
  const maxSizeBytes =
    typeof field.options?.maxSizeBytes === 'number' && field.options.maxSizeBytes > 0
      ? field.options.maxSizeBytes
      : undefined
  const constraintsHint = formatMediaConstraintsHint(accept, maxSizeBytes)

  if (typeof currentValue === 'string') {
    return (
      <div>
        <Input
          id={fieldId}
          value={currentValue}
          onChange={(e) => onChange(e.target.value)}
          placeholder='Legacy media URL'
          disabled={disabled}
          aria-invalid={!!error}
          aria-describedby={error ? errorId : undefined}
        />
        {constraintsHint && (
          <p className='mt-1 text-xs text-muted-foreground'>{constraintsHint}</p>
        )}
      </div>
    )
  }

  return (
    <div>
      <AssetPicker
        value={
          currentValue && typeof currentValue === 'object'
            ? (currentValue as { assetId: string; variant?: string })
            : null
        }
        smartKeywords={[
          name,
          collectionId ?? '',
          typeof currentValue === 'string' ? currentValue : '',
        ]}
        onChange={(next) => onChange(next)}
        disabled={disabled}
        accept={accept}
        maxSizeBytes={maxSizeBytes}
      />
      {constraintsHint && (
        <p className='mt-1 text-xs text-muted-foreground'>{constraintsHint}</p>
      )}
    </div>
  )
}
