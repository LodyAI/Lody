import { randomBytes } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

type Selection = {
  readonly ticket: string
  readonly directory: string
  readonly dev: bigint
  readonly ino: bigint
  readonly current: () => boolean
  readonly expiresAt: number
  readonly timer: ReturnType<typeof setTimeout>
}

type NativePick = () => Promise<{ canceled: boolean; filePaths: string[] }>

const ttl = 30_000

/** One pending native dialog and at most one unspent selection per UiClient.
 * The ticket crosses the sandbox. The selected directory only goes to Rust. */
export class NextProjectDialog {
  private readonly pending = new Set<string>()
  private readonly selections = new Map<string, Selection>()
  private readonly now: () => number

  constructor(now: () => number = () => performance.now()) {
    this.now = now
  }

  private discard(connectionId: string) {
    const previous = this.selections.get(connectionId)
    if (previous) clearTimeout(previous.timer)
    this.selections.delete(connectionId)
  }

  async choose(
    connectionId: string,
    current: () => boolean,
    pick: NativePick
  ): Promise<string | null> {
    if (!connectionId || !current() || this.pending.has(connectionId)) {
      throw new Error('project_selection_unavailable')
    }
    this.pending.add(connectionId)
    this.discard(connectionId)
    try {
      const { canceled, filePaths } = await pick()
      if (canceled) return null
      const [path] = filePaths
      if (!current() || filePaths.length !== 1 || !path || !isAbsolute(path)) {
        throw new Error('project_selection_unavailable')
      }
      const directory = await realpath(path)
      const info = await stat(directory, { bigint: true })
      if (!info.isDirectory() || !current()) throw new Error('project_selection_unavailable')
      const ticket = randomBytes(32).toString('hex')
      const timer = setTimeout(() => {
        if (this.selections.get(connectionId)?.ticket === ticket)
          this.selections.delete(connectionId)
      }, ttl)
      timer.unref()
      this.selections.set(connectionId, {
        ticket,
        directory,
        dev: info.dev,
        ino: info.ino,
        current,
        expiresAt: this.now() + ttl,
        timer
      })
      return ticket
    } catch {
      throw new Error('project_selection_unavailable')
    } finally {
      this.pending.delete(connectionId)
    }
  }

  async take(connectionId: string, ticket: string): Promise<string | null> {
    const selected = this.selections.get(connectionId)
    if (!selected || selected.ticket !== ticket) return null
    // Consume before any await so racing redemption and failed I/O cannot replay it.
    this.discard(connectionId)
    if (this.now() >= selected.expiresAt || !selected.current()) return null
    const path = await realpath(selected.directory)
    if (path !== selected.directory) return null
    const info = await stat(path, { bigint: true })
    if (
      !info.isDirectory() ||
      info.dev !== selected.dev ||
      info.ino !== selected.ino ||
      this.now() >= selected.expiresAt ||
      !selected.current()
    )
      return null
    return path
  }
}
