import { encode } from 'blurhash'

export function encodeBlurhash(rgba: Uint8ClampedArray, width: number, height: number): string {
  return encode(rgba, width, height, 4, 3)
}
