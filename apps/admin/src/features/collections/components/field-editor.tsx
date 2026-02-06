import { ArrowDown, ArrowUp, Plus, Trash } from 'lucide-react'
import { type Control, Controller, useFieldArray } from 'react-hook-form'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import type { CollectionFormValues } from './collection-form'

type FieldEditorProps = {
  control: Control<CollectionFormValues>
}

const FIELD_TYPES = [
  { value: 'text', label: 'Text' },
  { value: 'richtext', label: 'Rich Text' },
  { value: 'number', label: 'Number' },
  { value: 'boolean', label: 'Boolean' },
  { value: 'date', label: 'Date' },
  { value: 'media', label: 'Media' },
  { value: 'relation', label: 'Relation' },
  { value: 'json', label: 'JSON' },
]

export function FieldEditor({ control }: FieldEditorProps) {
  const { fields, append, remove, move } = useFieldArray({
    control,
    name: 'fields',
  })

  const handleAddField = () => {
    append({
      name: '',
      type: 'text',
      required: false,
      localizable: false,
    })
  }

  const handleMoveUp = (index: number) => {
    if (index > 0) {
      move(index, index - 1)
    }
  }

  const handleMoveDown = (index: number) => {
    if (index < fields.length - 1) {
      move(index, index + 1)
    }
  }

  return (
    <div className='space-y-4'>
      <div className='flex items-center justify-between'>
        <Label className='text-base font-semibold'>Fields</Label>
        <Button type='button' onClick={handleAddField} size='sm' variant='outline'>
          <Plus className='mr-2 size-4' />
          Add Field
        </Button>
      </div>

      {fields.length === 0 && (
        <div className='rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground'>
          No fields yet. Click "Add Field" to create your first field.
        </div>
      )}

      <div className='space-y-3'>
        {fields.map((field, index) => (
          <div key={field.id} className='rounded-md border p-4 space-y-3'>
            <div className='flex items-start gap-3'>
              <div className='flex-1 grid grid-cols-1 md:grid-cols-2 gap-3'>
                <div className='space-y-2'>
                  <Label htmlFor={`fields.${index}.name`}>Field Name</Label>
                  <Controller
                    control={control}
                    name={`fields.${index}.name`}
                    render={({ field, fieldState }) => (
                      <div>
                        <Input
                          {...field}
                          id={`fields.${index}.name`}
                          placeholder='e.g., title, description'
                        />
                        {fieldState.error && (
                          <p className='mt-1 text-xs text-red-600'>{fieldState.error.message}</p>
                        )}
                      </div>
                    )}
                  />
                </div>

                <div className='space-y-2'>
                  <Label htmlFor={`fields.${index}.type`}>Field Type</Label>
                  <Controller
                    control={control}
                    name={`fields.${index}.type`}
                    render={({ field }) => (
                      <Select value={field.value} onValueChange={field.onChange}>
                        <SelectTrigger id={`fields.${index}.type`}>
                          <SelectValue placeholder='Select type' />
                        </SelectTrigger>
                        <SelectContent>
                          {FIELD_TYPES.map((type) => (
                            <SelectItem key={type.value} value={type.value}>
                              {type.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  />
                </div>
              </div>

              <div className='flex gap-1 pt-8'>
                <Button
                  type='button'
                  variant='ghost'
                  size='icon'
                  onClick={() => handleMoveUp(index)}
                  disabled={index === 0}
                  className='size-8'
                >
                  <ArrowUp className='size-4' />
                  <span className='sr-only'>Move up</span>
                </Button>
                <Button
                  type='button'
                  variant='ghost'
                  size='icon'
                  onClick={() => handleMoveDown(index)}
                  disabled={index === fields.length - 1}
                  className='size-8'
                >
                  <ArrowDown className='size-4' />
                  <span className='sr-only'>Move down</span>
                </Button>
                <Button
                  type='button'
                  variant='ghost'
                  size='icon'
                  onClick={() => remove(index)}
                  className='size-8 text-red-600 hover:text-red-600 hover:bg-red-50'
                >
                  <Trash className='size-4' />
                  <span className='sr-only'>Remove field</span>
                </Button>
              </div>
            </div>

            <div className='flex gap-6'>
              <div className='flex items-center space-x-2'>
                <Controller
                  control={control}
                  name={`fields.${index}.required`}
                  render={({ field }) => (
                    <Checkbox
                      id={`fields.${index}.required`}
                      checked={field.value}
                      onCheckedChange={field.onChange}
                    />
                  )}
                />
                <Label
                  htmlFor={`fields.${index}.required`}
                  className='text-sm font-normal cursor-pointer'
                >
                  Required
                </Label>
              </div>

              <div className='flex items-center space-x-2'>
                <Controller
                  control={control}
                  name={`fields.${index}.localizable`}
                  render={({ field }) => (
                    <Checkbox
                      id={`fields.${index}.localizable`}
                      checked={field.value}
                      onCheckedChange={field.onChange}
                    />
                  )}
                />
                <Label
                  htmlFor={`fields.${index}.localizable`}
                  className='text-sm font-normal cursor-pointer'
                >
                  Localizable
                </Label>
              </div>
            </div>
          </div>
        ))}
      </div>

      {fields.length > 0 && (
        <Button type='button' onClick={handleAddField} variant='outline' className='w-full'>
          <Plus className='mr-2 size-4' />
          Add Another Field
        </Button>
      )}
    </div>
  )
}
