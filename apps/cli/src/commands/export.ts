import path from 'node:path';
import { Command } from 'commander';
import { getSessionRoomId, type WorkspaceId } from '@lody/shared';
import { getScheduleRegistryFlockDocId, getScheduleRoomId } from '@lody/shared';
import { listWorkspaceScheduleIds } from '@/lib/schedules/schedule-documents';
import {
  getAuthContextOrThrow,
  listAliveSessionMetas,
  listWorkspaceCandidates,
  resolveWorkspaceOrThrow,
  runOneShotCommand,
  syncDocForRead,
  syncWorkspaceMetaForRead,
  withWorkspaceManager,
  type CommonCommandOptions,
} from '@/lib/command-runtime';
import { exportWorkspaceData } from '@/lib/session-export';
import { mapWithConcurrency } from '@/lib/session-export/concurrency';
import { ensureExportDir } from '@/lib/session-export/output-dir';
import { collectTodayExportPages, writeTodayExportToDirectory } from '@/lib/today/today-service';
import type { WorkspaceSummary } from '@/lib/workspace';
import { workspaceSupports } from '@lody/shared/workspace-streams-content';

type ExportOptions = Pick<CommonCommandOptions, 'workspace' | 'debug'> & {
  images?: boolean;
  today?: boolean;
  allWorkspace?: boolean;
  offline?: boolean;
};

const EXPORT_SYNC_CONCURRENCY = 4;

function buildDefaultOutputDir(): string {
  const timestamp = new Date().toISOString().replaceAll(':', '-');
  return path.resolve(process.cwd(), `lody-export-${timestamp}`);
}

function toWorkspaceDirName(workspace: WorkspaceSummary): string {
  const candidate = (workspace.slug?.trim() || workspace.id).trim();
  return candidate.replace(/[\\/]/g, '_');
}

async function syncWorkspaceSessionsForExport(
  manager: Parameters<typeof exportWorkspaceData>[0]['manager'],
  workspace: WorkspaceSummary
): Promise<void> {
  await syncWorkspaceMetaForRead(manager, `export:${workspace.id}:meta`);
  const sessions = await listAliveSessionMetas(manager);
  await mapWithConcurrency(sessions, EXPORT_SYNC_CONCURRENCY, async (entry) => {
    await syncDocForRead(
      manager,
      getSessionRoomId(entry.meta.id),
      `export:${workspace.id}:${entry.meta.id}`,
      { retainLoadedDocs: false }
    );
  });

  if (
    !workspaceSupports(
      { mode: workspace.contentMode === 'e2ee' ? 'protected' : 'plaintext' },
      'schedules'
    )
  )
    return;

  // This reconciles visible index rows with repo existence, repairing a missing
  // projection row without reviving an explicit index tombstone.
  const workspaceId = workspace.id as WorkspaceId;
  await manager.syncFlockDocOrThrow(getScheduleRegistryFlockDocId(workspaceId), {
    reason: 'export:schedules:registry',
    retainLoadedDocs: false,
  });
  await mapWithConcurrency(
    await listWorkspaceScheduleIds(manager, workspaceId),
    EXPORT_SYNC_CONCURRENCY,
    async (id) => {
      await syncDocForRead(manager, getScheduleRoomId(id), `export:schedule:${id}`, {
        retainLoadedDocs: false,
      });
    }
  );
}

export const exportCommand = new Command('export')
  .description('Export user-facing workspace session data')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--all-workspace', 'Export all accessible workspaces')
  .option('--no-images', 'Skip downloading image binaries')
  .option('--no-today', 'Skip exporting Today outline notes')
  .option('--offline', 'Read the local cache without syncing first')
  .option('--debug', 'Enable debug output')
  .argument('[outputDir]', 'Output directory for export files')
  .action(async (outputDirArg: string | undefined, options: ExportOptions) => {
    await runOneShotCommand('export', options, async () => {
      const auth = getAuthContextOrThrow('export');
      const outputDir = path.resolve(outputDirArg ?? buildDefaultOutputDir());
      if (options.allWorkspace && options.workspace) {
        throw new Error('Pass either --workspace or --all-workspace, not both.');
      }

      const offline = { offline: options.offline };
      const workspaces = options.allWorkspace
        ? await listWorkspaceCandidates(auth, offline)
        : [await resolveWorkspaceOrThrow(auth, options.workspace, offline)];

      const hasEncryptedWorkspace = workspaces.some(
        (workspace) => workspace.contentMode === 'e2ee'
      );
      if (hasEncryptedWorkspace) {
        await ensureExportDir(outputDir, { encrypted: true });
      }

      let totalSessions = 0;
      const warnings: string[] = [];
      for (const workspace of workspaces) {
        const isEncrypted = workspace.contentMode === 'e2ee';
        const workspaceOutputDir = path.join(outputDir, toWorkspaceDirName(workspace));
        if (isEncrypted) {
          console.error(
            `Warning: Exporting decrypted plaintext data from encrypted workspace "${workspace.name}" to ${workspaceOutputDir} (directories 0700, files 0600). Anyone with access to these files can read them, and later workspace revocation cannot take them back.`
          );
        }
        const result = await withWorkspaceManager(
          auth,
          workspace,
          'export',
          async (manager) => {
            if (options.offline !== true) {
              await syncWorkspaceSessionsForExport(manager, workspace);
            }
            const exported = await exportWorkspaceData({
              manager,
              workspace,
              cliToken: auth.token,
              outputDir: workspaceOutputDir,
              downloadImages: options.images,
            });
            if (options.today !== false) {
              const { pages } = await collectTodayExportPages(
                {
                  manager,
                  workspace,
                  requesterUserId: auth.userId,
                  offline: options.offline,
                },
                { allMembers: true }
              );
              if (pages.length > 0) {
                await writeTodayExportToDirectory({
                  pages,
                  workspaceId: workspace.id,
                  outputDir: path.join(workspaceOutputDir, 'today'),
                  format: 'md',
                  encrypted: workspace.contentMode === 'e2ee',
                });
              }
            }
            return exported;
          },
          { offline: options.offline }
        );
        totalSessions += result.manifest.sessionCount;
        warnings.push(
          ...result.warnings.map((warning) => `[${toWorkspaceDirName(workspace)}] ${warning}`)
        );
        console.log(
          `Exported ${result.manifest.sessionCount} session(s) from ${workspace.name} to ${workspaceOutputDir}`
        );
      }

      console.log(
        `Finished exporting ${totalSessions} session(s) across ${workspaces.length} workspace(s) to ${outputDir}`
      );
      if (warnings.length > 0) {
        console.warn(`Warnings: ${warnings.length}`);
        for (const warning of warnings) {
          console.warn(`- ${warning}`);
        }
      }
    });
  });
