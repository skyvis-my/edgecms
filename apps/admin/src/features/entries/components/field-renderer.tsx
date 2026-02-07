import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import type { FieldDefinition } from '@/features/collections/api/collections-api'
import { AssetPicker } from '@/features/assets/asset-picker'
import { RelationField } from './relation-field'

type FieldRendererProps = {
  field: FieldDefinition
  value: unknown
  onChange: (value: unknown) => void
  error?: string
  disabled?: boolean
  // Additional context for relation fields
  entryId?: string
  collectionId?: string
  // Active locale for localizable fields
  activeLocale?: string
}

/**
 * Field renderer component that maps field types to UI components
 */
export function FieldRenderer({
  field,
  value,
  onChange,
  error,
  disabled,
  entryId,
  collectionId,
  activeLocale,
}: FieldRendererProps) {
  const { type, name, required, localizable } = field

  // For localizable fields, extract the value for the active locale
  const getLocaleValue = (): unknown => {
    if (!localizable || !activeLocale) return value
    if (!value || typeof value !== 'object') return ''
    return (value as Record<string, unknown>)[activeLocale] ?? ''
  }

  // For localizable fields, merge the locale-specific value back
  const handleLocaleChange = (newValue: unknown) => {
    if (!localizable || !activeLocale) {
      onChange(newValue)
      return
    }

    // Merge the new value into the locale map
    const currentLocaleMap = (value as Record<string, unknown>) || {}
    onChange({
      ...currentLocaleMap,
      [activeLocale]: newValue,
    })
  }

  const currentValue = getLocaleValue()

  const renderField = () => {
    switch (type) {
      case 'text':
        return (
          <Input
            id={name}
            value={(currentValue as string) || ''}
            onChange={(e) => handleLocaleChange(e.target.value)}
            placeholder={`Enter ${name}`}
            disabled={disabled}
          />
        )

      case 'richtext':
        return (
          <Textarea
            id={name}
            value={(currentValue as string) || ''}
            onChange={(e) => handleLocaleChange(e.target.value)}
            placeholder={`Enter ${name} (rich text editor coming soon)`}
            rows={6}
            disabled={disabled}
          />
        )

      case 'number':
        return (
          <Input
            id={name}
            type='number'
            value={(currentValue as number) || ''}
            onChange={(e) => handleLocaleChange(e.target.value ? Number(e.target.value) : null)}
            placeholder={`Enter ${name}`}
            disabled={disabled}
          />
        )

      case 'boolean':
        return (
          <div className='flex items-center space-x-2'>
            <Switch
              id={name}
              checked={(currentValue as boolean) || false}
              onCheckedChange={handleLocaleChange}
              disabled={disabled}
            />
            <Label htmlFor={name} className='font-normal cursor-pointer'>
              {currentValue ? 'Yes' : 'No'}
            </Label>
          </div>
        )

      case 'date':
        return (
          <Input
            id={name}
            type='datetime-local'
            value={currentValue ? new Date(currentValue as string).toISOString().slice(0, 16) : ''}
            onChange={(e) =>
              handleLocaleChange(e.target.value ? new Date(e.target.value).toISOString() : null)
            }
            disabled={disabled}
          />
        )

      case 'media':
        if (typeof currentValue === 'string') {
          return (
            <Input
              id={name}
              value={currentValue}
              onChange={(e) => handleLocaleChange(e.target.value)}
              placeholder='Legacy media URL'
              disabled={disabled}
            />
          )
        }

        return (
          <AssetPicker
            value={
              currentValue && typeof currentValue === 'object'
                ? (currentValue as { assetId: string; variant?: string })
                : null
            }
            onChange={(next) => handleLocaleChange(next)}
            disabled={disabled}
          />
        )

      case 'relation':
        if (!collectionId) {
          return (
            <div className='text-sm text-destructive'>
              Relation field requires collectionId context
            </div>
          )
        }
        return (
          <RelationField
            field={field}
            entryId={entryId}
            sourceCollectionId={collectionId}
            value={currentValue as string | string[]}
            onChange={handleLocaleChange}
          />
        )

      case 'json':
        return (
          <Textarea
            id={name}
            value={
              currentValue
                ? typeof currentValue === 'string'
                  ? currentValue
                  : JSON.stringify(currentValue, null, 2)
                : ''
            }
            onChange={(e) => {
              try {
                const parsed = JSON.parse(e.target.value)
                handleLocaleChange(parsed)
              } catch {
                // Keep raw value if invalid JSON
                handleLocaleChange(e.target.value)
              }
            }}
            placeholder='Enter valid JSON'
            rows={6}
            disabled={disabled}
            className='font-mono text-sm'
          />
        )

      default:
        return (
          <Input
            id={name}
            value={String(currentValue || '')}
            onChange={(e) => handleLocaleChange(e.target.value)}
            placeholder={`Enter ${name}`}
            disabled={disabled}
          />
        )
    }
  }

  return (
    <div className='space-y-2'>
      <Label htmlFor={name} className='flex items-center gap-2'>
        <span>
          {name}
          {required && <span className='text-red-500 ml-1'>*</span>}
        </span>
        {localizable && activeLocale && (
          <Badge variant='outline' className='text-[10px] px-1.5 py-0'>
            {activeLocale.toUpperCase()}
          </Badge>
        )}
      </Label>
      {renderField()}
      {error && <p className='text-sm text-red-600'>{error}</p>}
    </div>
  )
}
