// Only the opt-in Desktop build generates the bridge and Wasm binary.
declare module '*/generated/lody_next_wasm.js' {
  export default function init(input: { module_or_path: Uint8Array }): Promise<unknown>
  export class NextClient {
    constructor(scope: number)
    watch(input: string): string
    read(input: string): string
    submit(input: string): string
    receive(reply: string): string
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
