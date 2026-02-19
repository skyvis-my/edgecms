import {
  ensureAvifDecodeWasmReady,
  ensureAvifEncodeWasmReady,
  ensureJpegWasmReady,
  ensurePngWasmReady,
  ensureWebpDecodeWasmReady,
  ensureWebpEncodeWasmReady,
} from './jsquash-wasm'

export type DecodedImage = {
  width: number
  height: number
  rgba: Uint8ClampedArray
}

export type EncodedVariant = {
  bytes: Uint8Array
  width: number
  height: number
}

type ImageDataLike = {
  data: Uint8ClampedArray
  width: number
  height: number
}

type ImageDataConstructor = new (data: Uint8ClampedArray, width: number, height: number) => ImageDataLike

function computeScaledSize(width: number, height: number, maxDimension: number) {
  const longestEdge = Math.max(width, height)
  if (longestEdge <= maxDimension) {
    return { width, height }
  }
  const scale = maxDimension / longestEdge
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

function ensureImageDataConstructor() {
  const globalAny = globalThis as unknown as Record<string, unknown>
  if (typeof globalAny.ImageData !== 'undefined') return

  class ImageDataPolyfill {
    readonly data: Uint8ClampedArray
    readonly width: number
    readonly height: number

    constructor(data: Uint8ClampedArray, width: number, height: number) {
      this.data = data
      this.width = width
      this.height = height
    }
  }

  globalAny.ImageData = ImageDataPolyfill
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

function startsWith(bytes: Uint8Array, magic: number[]): boolean {
  if (bytes.length < magic.length) return false
  for (let i = 0; i < magic.length; i += 1) {
    if (bytes[i] !== magic[i]) return false
  }
  return true
}

function sniffImageKind(bytes: Uint8Array): 'png' | 'jpeg' | 'webp' | 'avif' | 'unknown' {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png'
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'jpeg'

  if (bytes.length >= 12) {
    const riff = String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0, bytes[3] ?? 0)
    const webp = String.fromCharCode(bytes[8] ?? 0, bytes[9] ?? 0, bytes[10] ?? 0, bytes[11] ?? 0)
    if (riff === 'RIFF' && webp === 'WEBP') return 'webp'
  }

  if (bytes.length >= 12) {
    const box = String.fromCharCode(bytes[4] ?? 0, bytes[5] ?? 0, bytes[6] ?? 0, bytes[7] ?? 0)
    if (box === 'ftyp') {
      const brand = String.fromCharCode(
        bytes[8] ?? 0,
        bytes[9] ?? 0,
        bytes[10] ?? 0,
        bytes[11] ?? 0
      )
      if (brand === 'avif' || brand === 'avis') return 'avif'
    }
  }

  return 'unknown'
}

/**
 * Worker-safe image codec shim.
 *
 * This module intentionally keeps a lightweight contract for decode/resize/encode
 * so we can swap in jSquash codecs where available without changing callers.
 */
export const imageCodec = {
  async decode(bytes: Uint8Array): Promise<DecodedImage> {
    const kind = sniffImageKind(bytes)
    const buffer = toArrayBuffer(bytes)

    let imageData: ImageDataLike

    switch (kind) {
      case 'png': {
        await ensurePngWasmReady()
        const decode = (await import('@jsquash/png/decode')).default
        const decoded = await decode(buffer)
        imageData = {
          data:
            decoded.data instanceof Uint8ClampedArray
              ? decoded.data
              : new Uint8ClampedArray(decoded.data.buffer),
          width: decoded.width,
          height: decoded.height,
        }
        break
      }
      case 'jpeg': {
        await ensureJpegWasmReady()
        const decode = (await import('@jsquash/jpeg/decode')).default
        const decoded = await decode(buffer)
        imageData = {
          data:
            decoded.data instanceof Uint8ClampedArray
              ? decoded.data
              : new Uint8ClampedArray(decoded.data.buffer),
          width: decoded.width,
          height: decoded.height,
        }
        break
      }
      case 'webp': {
        await ensureWebpDecodeWasmReady()
        const decode = (await import('@jsquash/webp/decode')).default
        const decoded = await decode(buffer)
        imageData = {
          data:
            decoded.data instanceof Uint8ClampedArray
              ? decoded.data
              : new Uint8ClampedArray(decoded.data.buffer),
          width: decoded.width,
          height: decoded.height,
        }
        break
      }
      case 'avif': {
        await ensureAvifDecodeWasmReady()
        const decode = (await import('@jsquash/avif/decode')).default
        const decoded = await decode(buffer)
        imageData = {
          data:
            decoded.data instanceof Uint8ClampedArray
              ? decoded.data
              : new Uint8ClampedArray(decoded.data.buffer),
          width: decoded.width,
          height: decoded.height,
        }
        break
      }
      default:
        throw new Error('Unsupported image format')
    }

    return { width: imageData.width, height: imageData.height, rgba: imageData.data }
  },

  async encode(
    decoded: DecodedImage,
    maxDimension: number,
    format: 'webp' | 'avif'
  ): Promise<EncodedVariant> {
    ensureImageDataConstructor()

    const target = computeScaledSize(decoded.width, decoded.height, maxDimension)
    const ImageDataCtor = (globalThis as unknown as Record<string, unknown>).ImageData as
      | ImageDataConstructor
      | undefined
    if (!ImageDataCtor) {
      throw new Error('ImageData is not available')
    }
    const source = new ImageDataCtor(decoded.rgba, decoded.width, decoded.height) as unknown as ImageDataLike

    const resized =
      target.width === decoded.width && target.height === decoded.height
        ? source
        : await (await import('@jsquash/resize')).default(source, {
            width: target.width,
            height: target.height,
            method: 'lanczos3',
          })

    if (format === 'webp') {
      await ensureWebpEncodeWasmReady()
    } else {
      await ensureAvifEncodeWasmReady()
    }

    const buffer =
      format === 'webp'
        ? await (await import('@jsquash/webp/encode')).default(resized, { quality: 80 })
        : await (await import('@jsquash/avif/encode')).default(resized, { quality: 50 })

    return {
      bytes: new Uint8Array(buffer),
      width: resized.width,
      height: resized.height,
    }
  },
}
