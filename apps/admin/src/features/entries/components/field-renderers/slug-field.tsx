import { Input } from '@/components/ui/input'
import { slugify } from '@/lib/slugify'
import type { FieldTypeProps } from './types'

export function SlugField({
  fieldId,
  name,
  currentValue,
  onChange,
  error,
  errorId,
  disabled,
}: FieldTypeProps) {
  return (
    <div className='space-y-2'>
      <Input
        id={fieldId}
        type='text'
        value={(currentValue as string) || ''}
        // R40 PE-38: shared lib slugify (underscores->dashes, edge dashes
        // stripped) so produced values always match the API slug pattern.
        onChange={(e) => onChange(slugify(e.target.value))}
        placeholder={`Enter ${name}`}
        disabled={disabled}
        aria-invalid={!!error}
        aria-describedby={error ? errorId : undefined}
        className='font-mono'
      />
    </div>
  )
}
