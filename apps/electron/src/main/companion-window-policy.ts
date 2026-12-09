export type WindowRect = {
  x: number
  y: number
  width: number
  height: number
}

export type DetachedBoundsInput = {
  width: number
  height: number
  minWidth?: number
  minHeight?: number
  screenX?: number
  screenY?: number
}

export type ClampedDetachedBounds = WindowRect & {
  minWidth: number
  minHeight: number
}

export function computeDetachedBounds(
  ownerBounds: WindowRect,
  workArea: WindowRect,
  input: DetachedBoundsInput
): ClampedDetachedBounds {
  const width = Math.max(1, Math.min(input.width, workArea.width))
  const height = Math.max(1, Math.min(input.height, workArea.height))
  const desiredX =
    input.screenX !== undefined
      ? Math.round(input.screenX - width / 2)
      : Math.round(ownerBounds.x + ownerBounds.width - width + 36)
  const desiredY =
    input.screenY !== undefined ? Math.round(input.screenY - 22) : Math.round(ownerBounds.y + 36)
  const maxX = workArea.x + Math.max(0, workArea.width - width)
  const maxY = workArea.y + Math.max(0, workArea.height - height)
  return {
    x: Math.max(workArea.x, Math.min(desiredX, maxX)),
    y: Math.max(workArea.y, Math.min(desiredY, maxY)),
    width,
    height,
    minWidth: Math.min(input.minWidth ?? 320, width),
    minHeight: Math.min(input.minHeight ?? 280, height)
  }
}

export type PreparationEntry<Owner, Payload> = {
  owner: Owner
  name: string
  payload: Payload
  createdAt: number
}

export function createCompanionPreparationStore<Owner, Payload>(config: {
  prefix: string
  ttlMs: number
  maxPerOwner: number
  now: () => number
  isOwnerAlive: (owner: Owner) => boolean
  countActiveForOwner: (owner: Owner) => number
  generateId: () => string
}) {
  const entries = new Map<string, PreparationEntry<Owner, Payload>>()

  const prune = (now = config.now()): void => {
    for (const [name, entry] of entries) {
      if (now - entry.createdAt > config.ttlMs || !config.isOwnerAlive(entry.owner)) {
        entries.delete(name)
      }
    }
  }

  const countPendingForOwner = (owner: Owner): number => {
    let count = 0
    for (const entry of entries.values()) {
      if (entry.owner === owner) count += 1
    }
    return count
  }

  return {
    prepare(owner: Owner, payload: Payload): string | null {
      const now = config.now()
      prune(now)
      if (!config.isOwnerAlive(owner)) return null
      if (config.countActiveForOwner(owner) + countPendingForOwner(owner) >= config.maxPerOwner) {
        return null
      }
      const name = `${config.prefix}${config.generateId()}`
      entries.set(name, { owner, name, payload, createdAt: now })
      return name
    },

    matchesPrefix(frameName: string): boolean {
      return frameName.startsWith(config.prefix)
    },

    consume(owner: Owner, frameName: string): PreparationEntry<Owner, Payload> | null {
      const entry = entries.get(frameName)
      if (!entry || entry.owner !== owner) return null
      entries.delete(frameName)
      if (
        config.now() - entry.createdAt > config.ttlMs ||
        !config.isOwnerAlive(owner) ||
        config.countActiveForOwner(owner) >= config.maxPerOwner
      ) {
        return null
      }
      return entry
    },

    clearOwner(owner: Owner): void {
      for (const [name, entry] of entries) {
        if (entry.owner === owner) entries.delete(name)
      }
    }
  }
}
