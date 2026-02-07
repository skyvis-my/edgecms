import { useMemo } from 'react'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useAssets } from './api'

type AssetPickerProps = {
  value?: { assetId: string; variant?: string } | null
  onChange: (value: { assetId: string; variant?: string }) => void
  disabled?: boolean
}

export function AssetPicker({ value, onChange, disabled }: AssetPickerProps) {
  const assetsQuery = useAssets()

  const selectedAsset = useMemo(
    () => assetsQuery.data?.find((asset) => asset.id === value?.assetId),
    [assetsQuery.data, value?.assetId]
  )

  return (
    <div className='space-y-2' data-testid='asset-picker'>
      <Select
        value={value?.assetId ?? ''}
        onValueChange={(assetId) => onChange({ assetId, variant: value?.variant })}
        disabled={disabled}
      >
        <SelectTrigger>
          <SelectValue placeholder='Select an asset' />
        </SelectTrigger>
        <SelectContent>
          {(assetsQuery.data ?? []).map((asset) => (
            <SelectItem key={asset.id} value={asset.id}>
              {asset.filename}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {selectedAsset && selectedAsset.variants.length > 0 && (
        <Select
          value={value?.variant ?? ''}
          onValueChange={(variant) => onChange({ assetId: selectedAsset.id, variant })}
          disabled={disabled}
        >
          <SelectTrigger>
            <SelectValue placeholder='Select variant' />
          </SelectTrigger>
          <SelectContent>
            {selectedAsset.variants.map((variant) => (
              <SelectItem key={variant.id} value={variant.variant}>
                {variant.variant}.{variant.format}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}

      {selectedAsset && (
        <Button
          type='button'
          variant='outline'
          size='sm'
          onClick={() => onChange({ assetId: selectedAsset.id, variant: value?.variant })}
          disabled={disabled}
        >
          Use selected asset
        </Button>
      )}
    </div>
  )
}
