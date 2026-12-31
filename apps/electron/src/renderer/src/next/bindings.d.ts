// Only the opt-in Desktop build generates the bridge and Wasm binary.
declare module '*/generated/lody_next_wasm.js' {
  export default function init(input: { module_or_path: Uint8Array }): Promise<unknown>
  export class NextTransport {
    constructor()
    state(): string
    reconnect(): number | undefined
    connected(generation: number): boolean
    disconnect(generation: number, reason: string): boolean
    is_current(generation: number): boolean
    free(): void
  }
  export class NextClient {
    constructor(scope: number, inputSubmit: boolean, inputReceipt: boolean, turnStop: boolean)
    watch(input: string): string
    read(input: string): string
    submit(input: string): string
    lookup(input: string): string
    stop(input: string): string
    finish(id: number, reply: string): string
    receive(reply: string): string
    receive_refresh(reply: string): string
    notice(event: string): string
    close(id: number): void
    fail(id: number): void
    free(): void
  }
}
declare module '*lody_next_wasm_bg.wasm?url&inline' {
  const url: string
  export default url
}
