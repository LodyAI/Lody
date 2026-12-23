import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

// Kept free of preview dependencies: the HTML preview module loads during startup.

/** Disk identity, not daemon liveness. Never expose the other credential fields. */
export async function readFileMachineId(credentialsPath: string): Promise<string | null> {
  try {
    const raw: unknown = JSON.parse(await readFile(credentialsPath, 'utf8'))
    const parsed = z
      .object({ machine: z.object({ machineId: z.string().trim().min(1) }) })
      .safeParse(raw)
    return parsed.success ? parsed.data.machine.machineId : null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/**
 * This desktop's machine id from disk, in the CLI's read-only precedence
 * (`readExistingMachineId`): signed-in credentials, then the `machine-id` file that
 * local-only profiles rely on. Both preview gates use it.
 */
export async function readLocalMachineId(dataDir: string): Promise<string | null> {
  const signedIn = await readFileMachineId(join(dataDir, 'credentials.json'))
  if (signedIn) return signedIn
  try {
    return (await readFile(join(dataDir, 'machine-id'), 'utf8')).trim() || null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/**
 * Logs why a preview was refused before the caller falls back; ids are not secrets.
 * A mismatch is routine (renderers ask this desktop first for every machine), an
 * unknown local identity is not.
 */
export function refusesPreviewMachine(
  scope: 'file-preview' | 'html-preview',
  requested: string,
  local: string | null
): boolean {
  if (local && requested === local) return false
  ;(local ? console.debug : console.warn)(
    `[${scope}]`,
    JSON.stringify({
      stage: 'machine-gate',
      status: 'refused',
      reason: local ? 'machine_mismatch' : 'local_machine_unknown',
      requestedMachineId: requested,
      localMachineId: local
    })
  )
  return true
}
