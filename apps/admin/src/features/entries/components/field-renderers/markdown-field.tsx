import { Textarea } from '@/components/ui/textarea'
import type { FieldTypeProps } from './types'

export function MarkdownField({
  fieldId,
  name,
  currentValue,
  onChange,
  error,
  errorId,
  disabled,
  variant,
}: FieldTypeProps) {
  return (
    <Textarea
      id={fieldId}
      value={(currentValue as string) || ''}
      onChange={(e) => onChange(e.target.value)}
      placeholder={`Enter ${name}`}
      rows={8}
      disabled={disabled}
      aria-invalid={!!error}
      aria-describedby={error ? errorId : undefined}
      className={
        variant === 'body'
          ? 'border-0 bg-transparent px-0 text-base leading-7 shadow-none focus-visible:border-0 focus-visible:ring-0 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring/50 dark:bg-transparent md:text-base'
          : 'font-mono text-sm'
      }
    />
  )
}
