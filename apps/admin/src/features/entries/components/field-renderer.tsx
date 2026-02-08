import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { AssetPicker } from '@/features/assets/asset-picker'
import type { FieldDefinition } from '@/features/collections/api/collections-api'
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

type ArrayItemSubfield = {
  name: string
  type: FieldDefinition['type']
  required?: boolean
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
  const fieldId = `entry-field-${name}`
  const errorId = `${fieldId}-error`
  const isArrayField = type === 'array'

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
  const textComponent = field.options?.component as string | undefined
  const itemSubfields = (field.options?.itemFields as ArrayItemSubfield[] | undefined) ?? []
  const hasArrayObjectSchema = isArrayField && itemSubfields.length > 0

  const parseArrayValue = (raw: string): unknown[] => {
    const lines = raw
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)

    if (type === 'number') {
      return lines.map((line) => Number(line)).filter((value) => Number.isFinite(value))
    }

    if (type === 'boolean') {
      return lines
        .map((line) => line.toLowerCase())
        .filter((line) => line === 'true' || line === 'false')
        .map((line) => line === 'true')
    }

    return lines
  }

  const arrayValueAsText = (): string => {
    if (!Array.isArray(currentValue)) return ''
    return currentValue.map((item) => String(item ?? '')).join('\n')
  }

  const buildArrayItemDefault = (): Record<string, unknown> => {
    const initial: Record<string, unknown> = {}
    for (const itemField of itemSubfields) {
      if (itemField.type === 'boolean') {
        initial[itemField.name] = false
        continue
      }
      initial[itemField.name] = null
    }
    return initial
  }

  const updateArrayObjectItem = (index: number, key: string, next: unknown) => {
    const current = Array.isArray(currentValue) ? [...currentValue] : []
    const previous = current[index]
    const nextObject =
      previous && typeof previous === 'object' && !Array.isArray(previous)
        ? { ...(previous as Record<string, unknown>), [key]: next }
        : { [key]: next }
    current[index] = nextObject
    handleLocaleChange(current)
  }

  const renderField = () => {
    if (hasArrayObjectSchema) {
      const items = Array.isArray(currentValue) ? currentValue : []

      return (
        <div className='space-y-3'>
          {items.map((item, itemIndex) => {
            const objectValue =
              item && typeof item === 'object' && !Array.isArray(item)
                ? (item as Record<string, unknown>)
                : {}
            return (
              <div
                key={`${name}-array-object-item-${itemIndex}`}
                className='rounded-md border p-3 space-y-3'
              >
                <div className='flex items-center justify-between'>
                  <p className='text-sm font-medium'>Item {itemIndex + 1}</p>
                  <Button
                    type='button'
                    variant='ghost'
                    size='sm'
                    className='text-red-600 hover:text-red-600 hover:bg-red-50'
                    onClick={() => {
                      const next = [...items]
                      next.splice(itemIndex, 1)
                      handleLocaleChange(next)
                    }}
                    disabled={disabled}
                  >
                    Remove
                  </Button>
                </div>

                <div className='grid grid-cols-1 md:grid-cols-2 gap-3'>
                  {itemSubfields.map((itemField) => (
                    <div key={`${name}-${itemIndex}-${itemField.name}`} className='space-y-1'>
                      <Label className='text-xs' htmlFor={`${fieldId}-${itemIndex}-${itemField.name}`}>
                        {itemField.name}
                        {itemField.required ? (
                          <>
                            <span className='ml-1 text-red-500' aria-hidden='true'>
                              *
                            </span>
                            <span className='sr-only'>required</span>
                          </>
                        ) : null}
                      </Label>
                      {itemField.type === 'boolean' ? (
                        <Switch
                          checked={Boolean(objectValue[itemField.name])}
                          onCheckedChange={(next) =>
                            updateArrayObjectItem(itemIndex, itemField.name, next)
                          }
                          disabled={disabled}
                        />
                      ) : itemField.type === 'number' ? (
                        <Input
                          id={`${fieldId}-${itemIndex}-${itemField.name}`}
                          type='number'
                          value={
                            typeof objectValue[itemField.name] === 'number'
                              ? String(objectValue[itemField.name])
                              : ''
                          }
                          onChange={(event) =>
                            updateArrayObjectItem(
                              itemIndex,
                              itemField.name,
                              event.target.value ? Number(event.target.value) : null
                            )
                          }
                          disabled={disabled}
                        />
                      ) : itemField.type === 'date' ? (
                        <Input
                          id={`${fieldId}-${itemIndex}-${itemField.name}`}
                          type='datetime-local'
                          value={
                            typeof objectValue[itemField.name] === 'string'
                              ? new Date(objectValue[itemField.name] as string)
                                  .toISOString()
                                  .slice(0, 16)
                              : ''
                          }
                          onChange={(event) =>
                            updateArrayObjectItem(
                              itemIndex,
                              itemField.name,
                              event.target.value ? new Date(event.target.value).toISOString() : null
                            )
                          }
                          disabled={disabled}
                        />
                      ) : itemField.type === 'json' ? (
                        <Textarea
                          id={`${fieldId}-${itemIndex}-${itemField.name}`}
                          value={
                            objectValue[itemField.name] === null ||
                            objectValue[itemField.name] === undefined
                              ? ''
                              : typeof objectValue[itemField.name] === 'string'
                                ? (objectValue[itemField.name] as string)
                                : JSON.stringify(objectValue[itemField.name], null, 2)
                          }
                          onChange={(event) =>
                            updateArrayObjectItem(itemIndex, itemField.name, event.target.value)
                          }
                          rows={4}
                          disabled={disabled}
                        />
                      ) : (
                        <Input
                          id={`${fieldId}-${itemIndex}-${itemField.name}`}
                          value={
                            typeof objectValue[itemField.name] === 'string'
                              ? (objectValue[itemField.name] as string)
                              : ''
                          }
                          onChange={(event) =>
                            updateArrayObjectItem(itemIndex, itemField.name, event.target.value)
                          }
                          disabled={disabled}
                        />
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )
          })}

          <Button
            type='button'
            variant='outline'
            onClick={() =>
              handleLocaleChange([
                ...(Array.isArray(currentValue) ? currentValue : []),
                buildArrayItemDefault(),
              ])
            }
            disabled={disabled}
          >
            Add Item
          </Button>
        </div>
      )
    }

    if (isArrayField) {
      return (
        <Textarea
          id={fieldId}
          value={arrayValueAsText()}
          onChange={(event) => handleLocaleChange(parseArrayValue(event.target.value))}
          placeholder={`Enter one ${name} value per line`}
          rows={6}
          disabled={disabled}
          aria-invalid={!!error}
          aria-describedby={error ? errorId : undefined}
        />
      )
    }

    switch (type) {
      case 'text':
        if (textComponent === 'textarea') {
          return (
            <Textarea
              id={fieldId}
              value={(currentValue as string) || ''}
              onChange={(e) => handleLocaleChange(e.target.value)}
              placeholder={`Enter ${name}`}
              rows={4}
              disabled={disabled}
              aria-invalid={!!error}
              aria-describedby={error ? errorId : undefined}
            />
          )
        }

        return (
          <Input
            id={fieldId}
            value={(currentValue as string) || ''}
            onChange={(e) => handleLocaleChange(e.target.value)}
            placeholder={`Enter ${name}`}
            disabled={disabled}
            aria-invalid={!!error}
            aria-describedby={error ? errorId : undefined}
          />
        )

      case 'richtext':
        return (
          <Textarea
            id={fieldId}
            value={(currentValue as string) || ''}
            onChange={(e) => handleLocaleChange(e.target.value)}
            placeholder={`Enter ${name} (rich text editor coming soon)`}
            rows={6}
            disabled={disabled}
            aria-invalid={!!error}
            aria-describedby={error ? errorId : undefined}
          />
        )

      case 'number':
        return (
          <Input
            id={fieldId}
            type='number'
            value={(currentValue as number) || ''}
            onChange={(e) => handleLocaleChange(e.target.value ? Number(e.target.value) : null)}
            placeholder={`Enter ${name}`}
            disabled={disabled}
            aria-invalid={!!error}
            aria-describedby={error ? errorId : undefined}
          />
        )

      case 'boolean':
        return (
          <div className='flex items-center space-x-2'>
            <Switch
              id={fieldId}
              checked={(currentValue as boolean) || false}
              onCheckedChange={handleLocaleChange}
              disabled={disabled}
              aria-invalid={!!error}
              aria-describedby={error ? errorId : undefined}
            />
            <Label htmlFor={fieldId} className='font-normal cursor-pointer'>
              {currentValue ? 'Yes' : 'No'}
            </Label>
          </div>
        )

      case 'date':
        return (
          <Input
            id={fieldId}
            type='datetime-local'
            value={currentValue ? new Date(currentValue as string).toISOString().slice(0, 16) : ''}
            onChange={(e) =>
              handleLocaleChange(e.target.value ? new Date(e.target.value).toISOString() : null)
            }
            disabled={disabled}
            aria-invalid={!!error}
            aria-describedby={error ? errorId : undefined}
          />
        )

      case 'media':
        if (typeof currentValue === 'string') {
          return (
            <Input
              id={fieldId}
              value={currentValue}
              onChange={(e) => handleLocaleChange(e.target.value)}
              placeholder='Legacy media URL'
              disabled={disabled}
              aria-invalid={!!error}
              aria-describedby={error ? errorId : undefined}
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
            smartKeywords={[
              name,
              collectionId ?? '',
              typeof currentValue === 'string' ? currentValue : '',
            ]}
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
            id={fieldId}
            value={
              currentValue === null || currentValue === undefined
                ? ''
                : typeof currentValue === 'string'
                  ? currentValue
                  : JSON.stringify(currentValue, null, 2)
            }
            onChange={(e) => handleLocaleChange(e.target.value)}
            placeholder='Enter valid JSON'
            rows={6}
            disabled={disabled}
            className='font-mono text-sm'
            aria-invalid={!!error}
            aria-describedby={error ? errorId : undefined}
          />
        )

      default:
        return (
          <Input
            id={fieldId}
            value={String(currentValue || '')}
            onChange={(e) => handleLocaleChange(e.target.value)}
            placeholder={`Enter ${name}`}
            disabled={disabled}
            aria-invalid={!!error}
            aria-describedby={error ? errorId : undefined}
          />
        )
    }
  }

  return (
    <div className='space-y-2'>
      <Label htmlFor={fieldId} className='flex items-center gap-2'>
        <span>
          {name}
          {required && (
            <>
              <span className='ml-1 text-red-500' aria-hidden='true'>
                *
              </span>
              <span className='sr-only'>required</span>
            </>
          )}
        </span>
        {localizable && activeLocale && (
          <Badge variant='outline' className='text-[10px] px-1.5 py-0'>
            {activeLocale.toUpperCase()}
          </Badge>
        )}
      </Label>
      {renderField()}
      {error && (
        <p id={errorId} className='text-sm text-red-600' role='alert' aria-live='polite'>
          {error}
        </p>
      )}
    </div>
  )
}
