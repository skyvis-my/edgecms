import { Input } from '@/components/ui/input'
import type { FieldTypeProps } from './types'

export function DateField({
  fieldId,
  currentValue,
  onChange,
  error,
  errorId,
  disabled,
}: FieldTypeProps) {
  return (
    <Input
      id={fieldId}
      type='datetime-local'
      value={(() => {
        // PE-273: stored invalid dates must not throw RangeError to the
        // root boundary — render empty so the user can repair the value.
        if (!currentValue) return ''
        const parsed = new Date(currentValue as string)
        return Number.isFinite(parsed.getTime()) ? parsed.toISOString().slice(0, 16) : ''
      })()}
      onChange={(e) =>
        onChange(
          e.target.value
            ? new Date(e.target.value).toISOString()
            : null,
        )
      }
      disabled={disabled}
      aria-invalid={!!error}
      aria-describedby={error ? errorId : undefined}
    />
  )
}
