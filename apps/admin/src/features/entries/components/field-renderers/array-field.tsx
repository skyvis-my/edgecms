import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import {
  type ArrayItemSubfield,
  arrayValueAsText,
  buildArrayItemDefault,
  parseArrayValue,
} from '@edgecms/schemas/editor'
import type { FieldTypeProps } from './types'

type ArrayFieldProps = FieldTypeProps & {
  itemSubfields: ArrayItemSubfield[]
}

function updateItem(
  currentValue: unknown,
  index: number,
  key: string,
  next: unknown,
  onChange: (value: unknown) => void,
) {
  const current = Array.isArray(currentValue)
    ? [...currentValue]
    : []
  const previous = current[index]
  const nextObject =
    previous &&
    typeof previous === 'object' &&
    !Array.isArray(previous)
      ? { ...(previous as Record<string, unknown>), [key]: next }
      : { [key]: next }
  current[index] = nextObject
  onChange(current)
}

function ArrayObjectField({
  fieldId,
  name,
  currentValue,
  onChange,
  disabled,
  itemSubfields,
}: ArrayFieldProps) {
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
              <p className='text-sm font-medium'>
                Item {itemIndex + 1}
              </p>
              <Button
                type='button'
                variant='ghost'
                size='sm'
                className='text-red-600 hover:text-red-600 hover:bg-red-50'
                onClick={() => {
                  const next = [...items]
                  next.splice(itemIndex, 1)
                  onChange(next)
                }}
                disabled={disabled}
              >
                Remove
              </Button>
            </div>

            <div className='grid grid-cols-1 md:grid-cols-2 gap-3'>
              {itemSubfields.map((itemField) => (
                <ArrayObjectSubfield
                  key={`${name}-${itemIndex}-${itemField.name}`}
                  fieldId={fieldId}
                  itemIndex={itemIndex}
                  itemField={itemField}
                  objectValue={objectValue}
                  currentValue={currentValue}
                  onChange={onChange}
                  disabled={disabled}
                />
              ))}
            </div>
          </div>
        )
      })}

      <Button
        type='button'
        variant='outline'
        onClick={() =>
          onChange([
            ...(Array.isArray(currentValue) ? currentValue : []),
            buildArrayItemDefault(itemSubfields),
          ])
        }
        disabled={disabled}
      >
        Add Item
      </Button>
    </div>
  )
}

function numberAsInputValue(raw: unknown) {
  return typeof raw === 'number' ? String(raw) : ''
}

function dateAsInputValue(raw: unknown) {
  // PE-273: invalid stored dates render empty instead of throwing.
  if (typeof raw !== 'string') return ''
  const parsed = new Date(raw)
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString().slice(0, 16) : ''
}

function jsonAsInputValue(raw: unknown) {
  if (raw === null || raw === undefined) return ''
  return typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2)
}

function textAsInputValue(raw: unknown) {
  return typeof raw === 'string' ? raw : ''
}

function inputTextAsNumber(text: string) {
  return text ? Number(text) : null
}

function inputTextAsDate(text: string) {
  return text ? new Date(text).toISOString() : null
}

type SubfieldControlProps = {
  subfieldId: string
  rawValue: unknown
  disabled?: boolean
  onCommit: (next: unknown) => void
}

function BooleanSubfieldControl({
  rawValue,
  disabled,
  onCommit,
}: Omit<SubfieldControlProps, 'subfieldId'>) {
  return (
    <Switch
      checked={Boolean(rawValue)}
      onCheckedChange={onCommit}
      disabled={disabled}
    />
  )
}

function NumberSubfieldControl({
  subfieldId,
  rawValue,
  disabled,
  onCommit,
}: SubfieldControlProps) {
  return (
    <Input
      id={subfieldId}
      type='number'
      value={numberAsInputValue(rawValue)}
      onChange={(event) =>
        onCommit(inputTextAsNumber(event.target.value))
      }
      disabled={disabled}
    />
  )
}

function DateSubfieldControl({
  subfieldId,
  rawValue,
  disabled,
  onCommit,
}: SubfieldControlProps) {
  return (
    <Input
      id={subfieldId}
      type='datetime-local'
      value={dateAsInputValue(rawValue)}
      onChange={(event) => onCommit(inputTextAsDate(event.target.value))}
      disabled={disabled}
    />
  )
}

function JsonSubfieldControl({
  subfieldId,
  rawValue,
  disabled,
  onCommit,
}: SubfieldControlProps) {
  return (
    <Textarea
      id={subfieldId}
      value={jsonAsInputValue(rawValue)}
      onChange={(event) => onCommit(event.target.value)}
      rows={4}
      disabled={disabled}
    />
  )
}

function TextSubfieldControl({
  subfieldId,
  rawValue,
  disabled,
  onCommit,
}: SubfieldControlProps) {
  return (
    <Input
      id={subfieldId}
      value={textAsInputValue(rawValue)}
      onChange={(event) => onCommit(event.target.value)}
      disabled={disabled}
    />
  )
}

function SubfieldControl({
  type,
  ...controlProps
}: SubfieldControlProps & { type: ArrayItemSubfield['type'] }) {
  if (type === 'boolean') return <BooleanSubfieldControl {...controlProps} />
  if (type === 'number') return <NumberSubfieldControl {...controlProps} />
  if (type === 'date') return <DateSubfieldControl {...controlProps} />
  if (type === 'json') return <JsonSubfieldControl {...controlProps} />
  return <TextSubfieldControl {...controlProps} />
}

function SubfieldLabel({
  subfieldId,
  name,
  required,
}: {
  subfieldId: string
  name: string
  required?: boolean
}) {
  return (
    <Label
      className='text-xs'
      htmlFor={subfieldId}
    >
      {name}
      {required ? (
        <>
          <span
            className='ml-1 text-red-500'
            aria-hidden='true'
          >
            *
          </span>
          <span className='sr-only'>required</span>
        </>
      ) : null}
    </Label>
  )
}

function ArrayObjectSubfield({
  fieldId,
  itemIndex,
  itemField,
  objectValue,
  currentValue,
  onChange,
  disabled,
}: {
  fieldId: string
  itemIndex: number
  itemField: ArrayItemSubfield
  objectValue: Record<string, unknown>
  currentValue: unknown
  onChange: (value: unknown) => void
  disabled?: boolean
}) {
  const subfieldId = `${fieldId}-${itemIndex}-${itemField.name}`

  return (
    <div className='space-y-1'>
      <SubfieldLabel
        subfieldId={subfieldId}
        name={itemField.name}
        required={itemField.required}
      />
      <SubfieldControl
        type={itemField.type}
        subfieldId={subfieldId}
        rawValue={objectValue[itemField.name]}
        disabled={disabled}
        onCommit={(next) =>
          updateItem(
            currentValue,
            itemIndex,
            itemField.name,
            next,
            onChange,
          )
        }
      />
    </div>
  )
}

function SimpleArrayField({
  fieldId,
  name,
  currentValue,
  onChange,
  error,
  errorId,
  disabled,
}: FieldTypeProps) {
  return (
    <Textarea
      id={fieldId}
      value={arrayValueAsText(currentValue)}
      onChange={(event) =>
        onChange(parseArrayValue(event.target.value, 'text'))
      }
      placeholder={`Enter one ${name} value per line`}
      rows={6}
      disabled={disabled}
      aria-invalid={!!error}
      aria-describedby={error ? errorId : undefined}
    />
  )
}

export function ArrayField(props: ArrayFieldProps) {
  if (props.itemSubfields.length > 0) {
    return <ArrayObjectField {...props} />
  }
  return <SimpleArrayField {...props} />
}
