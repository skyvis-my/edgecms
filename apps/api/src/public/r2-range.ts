// A native R2 range read returns the full object's size and validators.
// If-Range requires the original representation until the validator matches.
export async function readAsset(
  bucket: R2Bucket,
  key: string,
  header?: string | null
): Promise<R2ObjectBody | null> {
  if (!header) return bucket.get(key)
  const match = /^bytes=(\d+)-(\d*)$/.exec(header.trim())
  if (!match) return bucket.get(key)
  const offset = Number(match[1])
  const length = match[2] ? Number(match[2]) - offset + 1 : undefined
  if (!Number.isSafeInteger(offset) ||
    (length !== undefined && (!Number.isSafeInteger(length) || length <= 0))) {
    return bucket.get(key)
  }
  try {
    return await bucket.get(key, { range: length === undefined ? { offset } : { offset, length } })
  } catch (error) {
    // Re-read for the total needed by the HTTP range handler. Miniflare
    // reports out-of-bounds reads as an unspecified error instead of 10039.
    if (!(error instanceof Error) || !/(?:\(10039\)|Unspecified error \(0\))$/.test(error.message)) throw error
    return bucket.get(key)
  }
}

export function hasSlice(object: R2ObjectBody, offset: number, length: number): boolean {
  const range = object.range
  return !!range && 'offset' in range && range.offset === offset && range.length === length
}
