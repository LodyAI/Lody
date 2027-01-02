import { base64ToBytes } from '@lody/shared/local-loro-data-plane'
import type {
  CanonicalAttachCapabilities,
  CanonicalWasmClientLike,
  CanonicalWasmModuleLike,
  CanonicalWasmTransportLike
} from './app-server-canonical-client'

type RawWasmModule = typeof import('./generated/lody-next-wasm/lody_next_wasm.js')

const JS_KEY = './generated/lody-next-wasm/lody_next_wasm.js'
const WASM_KEY = './generated/lody-next-wasm/lody_next_wasm_bg.wasm'

export interface CanonicalWasmLoadOptions {
  readonly required?: boolean
}

export interface CanonicalWasmLoaderDeps {
  readonly loadJs?: (() => Promise<RawWasmModule>) | undefined
  readonly loadWasm?: (() => Promise<{ default: string }>) | undefined
  readonly decodeBytes?: (dataUrl: string) => Uint8Array
  readonly fetchBytes?: (url: string) => Promise<Uint8Array>
}

function getDefaultWasmLoaders(): CanonicalWasmLoaderDeps {
  let wasmJsModules: Record<string, () => Promise<RawWasmModule>>
  let wasmBinaryUrls: Record<string, () => Promise<{ default: string }>>
  try {
    wasmJsModules = import.meta.glob<RawWasmModule>('./generated/lody-next-wasm/lody_next_wasm.js')
    wasmBinaryUrls = import.meta.glob<{ default: string }>(
      './generated/lody-next-wasm/lody_next_wasm_bg.wasm',
      { query: '?url' }
    )
  } catch {
    return {}
  }
  return {
    loadJs: wasmJsModules[JS_KEY],
    loadWasm: wasmBinaryUrls[WASM_KEY]
  }
}

function decodeDataUrlBytes(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(',')
  if (comma < 0 || !dataUrl.slice(0, comma).includes(';base64')) {
    throw new Error('canonical_wasm_invalid_data_url')
  }
  return base64ToBytes(dataUrl.slice(comma + 1))
}

async function fetchWasmAssetBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`canonical_wasm_fetch_failed:${response.status}`)
  }
  return new Uint8Array(await response.arrayBuffer())
}

const SUPPORTED_WASM_FETCH_URL_PATTERN = /^(?:file:|https?:|blob:|lody-resource:|\/|\.\.?\/)/iu

async function resolveWasmAssetBytes(
  assetUrl: string,
  decodeBytes: (dataUrl: string) => Uint8Array,
  fetchBytes: (url: string) => Promise<Uint8Array>
): Promise<Uint8Array> {
  const trimmed = typeof assetUrl === 'string' ? assetUrl.trim() : ''
  if (!trimmed) {
    throw new Error('canonical_wasm_invalid_url')
  }
  if (trimmed.startsWith('data:')) {
    return decodeBytes(trimmed)
  }
  if (!SUPPORTED_WASM_FETCH_URL_PATTERN.test(trimmed)) {
    throw new Error('canonical_wasm_invalid_url')
  }
  return fetchBytes(trimmed)
}

function wrapClient(raw: InstanceType<RawWasmModule['NextClient']>): CanonicalWasmClientLike {
  return {
    watch: (json) => raw.watch(json),
    read: (json) => raw.read(json),
    read_range: (json) => raw.read_range(json),
    submit: (json) => raw.submit(json),
    lookup: (json) => raw.lookup(json),
    stop: (json) => raw.stop(json),
    watch_close: (watchId) => raw.watch_close(watchId),
    call_cancel: (id) => raw.call_cancel(id),
    finish: (id, json) => raw.finish(id, json),
    receive: (json) => raw.receive(json),
    receive_range: (json) => raw.receive_range(json),
    receive_refresh: (_id, json) => {
      const outcome = raw.receive_refresh(json)
      return outcome === 'null' ? JSON.stringify({ kind: 'unchanged' }) : outcome
    },
    notice: (json) => raw.notice(json),
    close: (watchId) => raw.close(watchId),
    fail: (id) => raw.fail(id),
    disconnect: () => {
      raw.disconnect(JSON.stringify({ kind: 'remoteOrUnverified' }))
    },
    check_retention: (retentionMs) => {
      raw.check_retention(BigInt(Math.max(0, Math.trunc(retentionMs))))
    },
    free: () => raw.free()
  }
}

function wrapTransport(
  raw: InstanceType<RawWasmModule['NextTransport']>
): CanonicalWasmTransportLike {
  return {
    state: () => raw.state(),
    set_network_hint: (online) => {
      raw.set_network_hint(online ? 'online' : 'offline')
    },
    watch: (listener) => {
      const handle = raw.watch(listener)
      return () => {
        try {
          handle.close()
        } finally {
          handle.free()
        }
      }
    },
    reconnect: () => raw.reconnect(),
    connected: (generation) => raw.connected(generation),
    disconnect: (generation, reason) => raw.disconnect(generation, reason),
    is_current: (generation) => raw.is_current(generation),
    free: () => raw.free()
  }
}

/**
 * Creates a lazily initialized loader for the generated `lody-next-wasm` bundle.
 * Missing bundles resolve to `null` by default and reject with
 * `canonical_wasm_bundle_missing` when `options.required` is `true`.
 * Neither missing-bundle outcomes nor initialization failures are cached.
 */
export function createCanonicalWasmLoader(
  deps: CanonicalWasmLoaderDeps | (() => CanonicalWasmLoaderDeps)
): (options?: CanonicalWasmLoadOptions) => Promise<CanonicalWasmModuleLike | null> {
  let cachedPromise: Promise<CanonicalWasmModuleLike> | null = null

  return (options?: CanonicalWasmLoadOptions): Promise<CanonicalWasmModuleLike | null> => {
    if (cachedPromise) return cachedPromise
    const resolved = typeof deps === 'function' ? deps() : deps
    const { loadJs, loadWasm } = resolved
    if (!loadJs || !loadWasm) {
      if (options?.required) {
        return Promise.reject(new Error('canonical_wasm_bundle_missing'))
      }
      return Promise.resolve(null)
    }
    const decodeBytes = resolved.decodeBytes ?? decodeDataUrlBytes
    const fetchBytes = resolved.fetchBytes ?? fetchWasmAssetBytes
    cachedPromise = (async () => {
      const [mod, wasmAsset] = await Promise.all([loadJs(), loadWasm()])
      const bytes = await resolveWasmAssetBytes(wasmAsset.default, decodeBytes, fetchBytes)
      await mod.default({ module_or_path: bytes })
      const adapted: CanonicalWasmModuleLike = {
        createClient(scopeId: number, capabilities: CanonicalAttachCapabilities) {
          return wrapClient(
            new mod.NextClient(
              scopeId,
              capabilities.inputSubmit,
              capabilities.inputReceipt,
              capabilities.turnStop
            )
          )
        },
        createTransport() {
          return wrapTransport(new mod.NextTransport())
        }
      }
      return adapted
    })().catch((error: unknown) => {
      cachedPromise = null
      throw error
    })
    return cachedPromise
  }
}

const defaultCanonicalWasmLoader = createCanonicalWasmLoader(getDefaultWasmLoaders)

/**
 * Lazily loads and initializes the optional generated `lody-next-wasm` bundle
 * once per renderer window. Returns `null` when the Wasm bundle was not built,
 * or rejects with `canonical_wasm_bundle_missing` when `options.required` is `true`.
 */
export function loadCanonicalWasmModule(
  options?: CanonicalWasmLoadOptions
): Promise<CanonicalWasmModuleLike | null> {
  return defaultCanonicalWasmLoader(options)
}
