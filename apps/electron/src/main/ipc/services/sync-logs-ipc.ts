import { BrowserWindow, dialog } from 'electron'
import { join } from 'node:path'
import { getIpcContext, IpcMethod } from 'electron-ipc-decorator'
import { translateAppText } from '../../app-language'
import { z } from 'zod'
import { getLodyDataDir } from '@lody/shared/node/installation-profile'
import { mainPlatformKind } from '../../platform'
import { ProductWindowIpcService } from '../product-window-ipc-service'
import {
  createSyncLogsExporter,
  SYNC_LOG_DATE_PATTERN,
  SYNC_LOGS_DIR_NAME,
  type SyncLogsExporter
} from '../../services/sync-logs-export'

const ExportSyncLogInputSchema = z
  .object({
    date: z.string().regex(SYNC_LOG_DATE_PATTERN)
  })
  .strict()

function forRequestingWindow<O, R>(
  show: ((window: BrowserWindow, options: O) => Promise<R>) & ((options: O) => Promise<R>),
  options: O
): Promise<R> {
  const owner = BrowserWindow.fromWebContents(getIpcContext().event.sender)
  return owner && !owner.isDestroyed() ? show(owner, options) : show(options)
}

function defaultSyncLogsExporter(): SyncLogsExporter {
  return createSyncLogsExporter({
    syncLogsDir: join(getLodyDataDir(mainPlatformKind), SYNC_LOGS_DIR_NAME),
    chooseSavePath: async ({ defaultFileName, compressed }) => {
      const result = await forRequestingWindow(dialog.showSaveDialog, {
        defaultPath: defaultFileName,
        filters: compressed
          ? [
              {
                name: translateAppText('desktop.fileFilter.syncLogCompressed'),
                extensions: ['zst', 'jsonl.zst']
              }
            ]
          : [{ name: translateAppText('desktop.fileFilter.syncLog'), extensions: ['jsonl'] }]
      })
      return result.canceled || !result.filePath ? null : result.filePath
    }
  })
}

/**
 * Read-only local sync causal log (`.jsonl` / `.jsonl.zst`) listing and
 * system save-dialog export for `<data_dir>/sync-logs/`.
 */
export class SyncLogsIpc extends ProductWindowIpcService {
  static override readonly groupName = 'syncLogs'

  @IpcMethod()
  async listRecent() {
    return {
      logs: await defaultSyncLogsExporter().listRecent()
    }
  }

  @IpcMethod()
  async exportLog(input: unknown) {
    const { date } = ExportSyncLogInputSchema.parse(input)
    return await defaultSyncLogsExporter().exportLog(date)
  }
}
