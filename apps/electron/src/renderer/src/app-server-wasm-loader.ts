import { base64ToBytes } from '@lody/shared/local-loro-data-plane'
import type {
  CanonicalAttachCapabilities,
  CanonicalWasmClientLike,
  CanonicalWasmModuleLike,
  CanonicalWasmTransportLike
} from './app-server-canonical-client'

type RawWasmModule = typeof import('./generated/lody-next-wasm/lody_next_wasm.js')

const wasmJsModules = import.meta.glob<RawWasmModule>(
  './generated/lody-next-wasm/lody_next_wasm.js'
)
const wasmBinaryUrls = import.meta.glob<{ default: string }>(
  './generated/lody-next-wasm/lody_next_wasm_bg.wasm',
  { query: '?url&inline' }
)

const JS_KEY = './generated/lody-next-wasm/lody_next_wasm.js'
const WASM_KEY = './generated/lody-next-wasm/lody_next_wasm_bg.wasm'

function decodeDataUrlBytes(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(',')
  if (comma < 0 || !dataUrl.slice(0, comma).includes(';base64')) {
    throw new Error('canonical_wasm_invalid_data_url')
  }
  return base64ToBytes(dataUrl.slice(comma + 1))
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

let cachedPromise: Promise<CanonicalWasmModuleLike | null> | null = null

/**
 * Lazily loads and initializes the optional generated `lody-next-wasm` bundle
 * once per renderer window. Returns `null` when the Wasm bundle was not built.
 */
export function loadCanonicalWasmModule(): Promise<CanonicalWasmModuleLike | null> {
  if (cachedPromise) return cachedPromise
  const loadJs = wasmJsModules[JS_KEY]
  const loadWasm = wasmBinaryUrls[WASM_KEY]
  if (!loadJs || !loadWasm) {
    cachedPromise = Promise.resolve(null)
    return cachedPromise
  }
  cachedPromise = (async () => {
    const [mod, wasmAsset] = await Promise.all([loadJs(), loadWasm()])
    const bytes = decodeDataUrlBytes(wasmAsset.default)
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
