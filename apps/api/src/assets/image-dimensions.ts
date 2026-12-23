export function parseImageDimensions(
  bytes: Uint8Array
): { width: number; height: number } | null {
  if (bytes.byteLength < 10) return null

  // R33 P2 (#1) / R34 P2-6: AVIF (ftyp brand avif/avis/mif1/msf1) — walk
  // top-level boxes and descend ONLY meta > iprp > ipco to the ispe box
  // (version/flags(4) + width u32BE + height u32BE). A raw 'ispe' byte scan
  // let crafted free/mdat/XMP content shadow the real dimensions.
  if (
    bytes.byteLength >= 32 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!)
    if (brand === 'avif' || brand === 'avis' || brand === 'mif1' || brand === 'msf1') {
      const readU32 = (off: number) =>
        ((bytes[off]! << 24) | (bytes[off + 1]! << 16) | (bytes[off + 2]! << 8) | bytes[off + 3]!) >>>
        0
      const boxType = (off: number) =>
        String.fromCharCode(bytes[off]!, bytes[off + 1]!, bytes[off + 2]!, bytes[off + 3]!)
      const walkBoxes = (
        start: number,
        end: number,
        visit: (type: string, contentStart: number, contentEnd: number) => boolean
      ): boolean => {
        let off = start
        while (off + 8 <= end && off + 8 <= bytes.byteLength) {
          const size = readU32(off)
          if (size < 8) break
          const boxEnd = Math.min(off + size, end, bytes.byteLength)
          if (visit(boxType(off + 4), off + 8, boxEnd)) return true
          off += size
        }
        return false
      }
      let dims: { width: number; height: number } | null = null
      walkBoxes(0, bytes.byteLength, (type, contentStart, contentEnd) => {
        if (type !== 'meta') return false
        // meta content starts with version/flags (4 bytes).
        return walkBoxes(contentStart + 4, contentEnd, (childType, childStart, childEnd) => {
          if (childType !== 'iprp') return false
          return walkBoxes(childStart, childEnd, (propType, propStart, propEnd) => {
            if (propType !== 'ipco') return false
            return walkBoxes(propStart, propEnd, (innerType, innerStart) => {
              if (innerType !== 'ispe' || innerStart + 12 > bytes.byteLength) return false
              const width = readU32(innerStart + 4)
              const height = readU32(innerStart + 8)
              if (width > 0 && height > 0 && width <= 1000000 && height <= 1000000) {
                dims = { width, height }
                return true
              }
              return false
            })
          })
        })
      })
      return dims
    }
  }

  // Dispatch on the first signature byte so non-matching formats skip the
  // remaining signature compares. Multi-byte values are read with inline
  // shifts instead of a DataView; every read is length-guarded first.
  switch (bytes[0]) {
    case 0x89: {
      // PNG signature
      if (
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47 &&
        bytes[4] === 0x0d &&
        bytes[5] === 0x0a &&
        bytes[6] === 0x1a &&
        bytes[7] === 0x0a &&
        bytes.byteLength >= 24
      ) {
        const width =
          ((bytes[16]! << 24) | (bytes[17]! << 16) | (bytes[18]! << 8) | bytes[19]!) >>> 0
        const height =
          ((bytes[20]! << 24) | (bytes[21]! << 16) | (bytes[22]! << 8) | bytes[23]!) >>> 0
        if (width > 0 && height > 0) return { width, height }
      }
      return null
    }
    case 0x47: {
      // GIF87a / GIF89a signature
      if (
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x38 &&
        (bytes[4] === 0x37 || bytes[4] === 0x39) &&
        bytes[5] === 0x61
      ) {
        const width = bytes[6]! | (bytes[7]! << 8)
        const height = bytes[8]! | (bytes[9]! << 8)
        if (width > 0 && height > 0) return { width, height }
      }
      return null
    }
    case 0xff: {
      // JPEG: FF D8, then scan segments for a Start-Of-Frame marker
      if (bytes[1] !== 0xd8) return null
      let offset = 2
      const len = bytes.byteLength

      while (offset < len - 8) {
        if (bytes[offset] !== 0xff) {
          offset++
          continue
        }
        const marker = bytes[offset + 1]
        if (marker === undefined) break
        if (marker === 0xff || marker === 0x00) {
          offset++
          continue
        }
        if (marker === 0xda || marker === 0xd9) break

        if (offset + 4 > len) break
        const segmentLen = (bytes[offset + 2]! << 8) | bytes[offset + 3]!
        if (segmentLen < 2) break

        if (
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf)
        ) {
          if (offset + 9 > len) break
          const height = (bytes[offset + 5]! << 8) | bytes[offset + 6]!
          const width = (bytes[offset + 7]! << 8) | bytes[offset + 8]!
          if (width > 0 && height > 0) return { width, height }
        }

        offset += 2 + segmentLen
      }
      return null
    }
    case 0x52: {
      // RIFF....WEBP signature
      if (
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x46 &&
        bytes[8] === 0x57 &&
        bytes[9] === 0x45 &&
        bytes[10] === 0x42 &&
        bytes[11] === 0x50 &&
        bytes.byteLength >= 30
      ) {
        const chunk = (bytes[12]! << 24) | (bytes[13]! << 16) | (bytes[14]! << 8) | bytes[15]!
        if (chunk === 0x56503820) {
          // 'VP8 '
          const width = (bytes[26]! | (bytes[27]! << 8)) & 0x3fff
          const height = (bytes[28]! | (bytes[29]! << 8)) & 0x3fff
          if (width > 0 && height > 0) return { width, height }
        } else if (chunk === 0x5650384c) {
          // 'VP8L'
          const width = 1 + (((bytes[22]! & 0x3f) << 8) | bytes[21]!)
          const height = 1 + (((bytes[24]! & 0x0f) << 10) | (bytes[23]! << 2) | ((bytes[22]! & 0xc0) >> 6))
          if (width > 0 && height > 0) return { width, height }
        } else if (chunk === 0x56503858) {
          // 'VP8X'
          const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16))
          const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16))
          if (width > 0 && height > 0) return { width, height }
        }
      }
      return null
    }
  }

  return null
}
