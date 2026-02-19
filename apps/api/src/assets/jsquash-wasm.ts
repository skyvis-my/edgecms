type ImportMetaWithResolve = ImportMeta & {
  resolve?: (specifier: string) => string
}

async function readFileUrl(url: URL): Promise<ArrayBuffer> {
  const globalAny = globalThis as unknown as Record<string, unknown>
  const bun = globalAny.Bun as { file?: (input: string | URL) => { arrayBuffer: () => Promise<ArrayBuffer> } } | undefined
  if (bun?.file) {
    return bun.file(url).arrayBuffer()
  }

  const processLike = globalAny.process as { release?: { name?: string } } | undefined
  if (processLike?.release?.name === 'node') {
    const { readFile } = await import('node:fs/promises')
    const bytes = await readFile(url)
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  }

  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`Failed to fetch wasm module: ${response.status} ${response.statusText}`)
  }
  return await response.arrayBuffer()
}

const wasmModuleCache = new Map<string, Promise<WebAssembly.Module>>()

async function compileWasmModule(specifier: string): Promise<WebAssembly.Module | undefined> {
  const resolver = (import.meta as unknown as ImportMetaWithResolve).resolve
  if (!resolver) return undefined

  const resolved = resolver.call(import.meta as unknown as ImportMetaWithResolve, specifier)
  const url = new URL(resolved)

  let cached = wasmModuleCache.get(url.href)
  if (!cached) {
    cached = (async () => {
      const bytes = await readFileUrl(url)
      return await WebAssembly.compile(bytes)
    })()
    wasmModuleCache.set(url.href, cached)
  }
  return cached
}

let pngInitPromise: Promise<void> | undefined
export async function ensurePngWasmReady(): Promise<void> {
  if (!pngInitPromise) {
    pngInitPromise = (async () => {
      const { init } = await import('@jsquash/png/decode')
      const wasmModule = await compileWasmModule('@jsquash/png/codec/pkg/squoosh_png_bg.wasm')
      if (wasmModule) {
        await init(wasmModule)
      } else {
        await init()
      }
    })()
  }
  await pngInitPromise
}

let jpegInitPromise: Promise<void> | undefined
export async function ensureJpegWasmReady(): Promise<void> {
  if (!jpegInitPromise) {
    jpegInitPromise = (async () => {
      const { init } = await import('@jsquash/jpeg/decode')
      const wasmModule = await compileWasmModule('@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm')
      if (wasmModule) {
        await init(wasmModule)
      } else {
        await init()
      }
    })()
  }
  await jpegInitPromise
}

let webpDecodeInitPromise: Promise<void> | undefined
export async function ensureWebpDecodeWasmReady(): Promise<void> {
  if (!webpDecodeInitPromise) {
    webpDecodeInitPromise = (async () => {
      const { init } = await import('@jsquash/webp/decode')
      const wasmModule = await compileWasmModule('@jsquash/webp/codec/dec/webp_dec.wasm')
      if (wasmModule) {
        await init(wasmModule)
      } else {
        await init()
      }
    })()
  }
  await webpDecodeInitPromise
}

let webpEncodeInitPromise: Promise<void> | undefined
export async function ensureWebpEncodeWasmReady(): Promise<void> {
  if (!webpEncodeInitPromise) {
    webpEncodeInitPromise = (async () => {
      const { simd } = await import('wasm-feature-detect')
      const { init } = await import('@jsquash/webp/encode')
      const specifier = (await simd())
        ? '@jsquash/webp/codec/enc/webp_enc_simd.wasm'
        : '@jsquash/webp/codec/enc/webp_enc.wasm'
      const wasmModule = await compileWasmModule(specifier)
      if (wasmModule) {
        await init(wasmModule)
      } else {
        await init()
      }
    })()
  }
  await webpEncodeInitPromise
}

let avifDecodeInitPromise: Promise<void> | undefined
export async function ensureAvifDecodeWasmReady(): Promise<void> {
  if (!avifDecodeInitPromise) {
    avifDecodeInitPromise = (async () => {
      const { init } = await import('@jsquash/avif/decode')
      const wasmModule = await compileWasmModule('@jsquash/avif/codec/dec/avif_dec.wasm')
      if (wasmModule) {
        await init(wasmModule)
      } else {
        await init()
      }
    })()
  }
  await avifDecodeInitPromise
}

function isRunningInNode(): boolean {
  const globalAny = globalThis as unknown as Record<string, unknown>
  const processLike = globalAny.process as { release?: { name?: string } } | undefined
  return processLike?.release?.name === 'node'
}

function isRunningInCloudflareWorker(): boolean {
  const globalAny = globalThis as unknown as Record<string, unknown>
  const cachesLike = globalAny.caches as { default?: unknown } | undefined
  return cachesLike?.default !== undefined
}

let avifEncodeInitPromise: Promise<void> | undefined
export async function ensureAvifEncodeWasmReady(): Promise<void> {
  if (!avifEncodeInitPromise) {
    avifEncodeInitPromise = (async () => {
      const { threads } = await import('wasm-feature-detect')
      const { init } = await import('@jsquash/avif/encode')
      const useMt = !isRunningInNode() && !isRunningInCloudflareWorker() && (await threads())
      const specifier = useMt ? '@jsquash/avif/codec/enc/avif_enc_mt.wasm' : '@jsquash/avif/codec/enc/avif_enc.wasm'
      const wasmModule = await compileWasmModule(specifier)
      if (wasmModule) {
        await init(wasmModule)
      } else {
        await init()
      }
    })()
  }
  await avifEncodeInitPromise
}
