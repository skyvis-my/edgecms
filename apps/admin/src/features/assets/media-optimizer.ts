import type { UploadAssetInput } from './api'
import { buildAssetFilename } from './media-utils'

const VARIANTS = [
  { variant: 'small', width: 480 },
  { variant: 'medium', width: 1024 },
  { variant: 'large', width: 2048 },
] as const

async function readImage(file: File): Promise<HTMLImageElement> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'))
    reader.onload = () => resolve(String(reader.result))
    reader.readAsDataURL(file)
  })

  return await new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image()
    image.onerror = () => reject(new Error(`Invalid image: ${file.name}`))
    image.onload = () => resolve(image)
    image.src = dataUrl
  })
}

function canvasToWebpBase64(canvas: HTMLCanvasElement, quality: number): string {
  const dataUrl = canvas.toDataURL('image/webp', quality)
  return dataUrl.split(',')[1] ?? ''
}

function resizeToCanvas(
  image: HTMLImageElement,
  targetWidth: number,
  maxDimension: number
): { canvas: HTMLCanvasElement; width: number; height: number } {
  const ratio = image.width / image.height
  const boundedWidth = Math.min(targetWidth, maxDimension, image.width)
  const width = Math.max(1, Math.round(boundedWidth))
  const height = Math.max(1, Math.round(width / ratio))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw new Error('Canvas 2D context unavailable')
  }
  ctx.drawImage(image, 0, 0, width, height)
  return { canvas, width, height }
}

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

export async function optimizeImageForUpload(args: {
  file: File
  folderPath: string
  quality: number
  maxDimension: number
}): Promise<UploadAssetInput> {
  const { file, folderPath, quality, maxDimension } = args
  const image = await readImage(file)
  const filename = buildAssetFilename(folderPath, file.name)
  const originalBase64 = await fileToBase64(file)

  const variants = VARIANTS.map((variantDef) => {
    const { canvas, width, height } = resizeToCanvas(image, variantDef.width, maxDimension)
    return {
      variant: variantDef.variant,
      format: 'webp',
      width,
      height,
      contentBase64: canvasToWebpBase64(canvas, quality),
    }
  })

  return {
    filename,
    mimeType: file.type || 'application/octet-stream',
    contentBase64: originalBase64,
    variants,
  }
}
