import { z } from 'zod';
import { ScheduleRepository } from '@lody/shared/schedule-repository';
import path from 'node:path';
import { workspaceSupports } from '@lody/shared/workspace-streams-content';
import { isLoroRepoDocDeleted, type SessionMeta, type WorkspaceId } from '@lody/shared';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { buildSessionArtifacts, toExportSessionSummary } from './formatters';
import { mapWithConcurrency } from './concurrency';
import { downloadSessionAttachment } from './image-downloader';
import { buildTranscriptMarkdown } from './markdown';
import {
  prepareExportOutputDir,
  writeExportFile,
  type ExportPermissionOptions,
} from './output-dir';
import { encodeExportPathSegment, joinExportPath } from './path-utils';
import { fetchWorkspaceUsageBundle } from './workspace-usage';
import type { ExportManifest, ExportSessionSummary } from './types';
import { formatErrorMessage } from '@/utils/format-error';
import { getScheduleRegistryFlockDocId } from '@lody/shared';
import { listWorkspaceScheduleIds } from '../schedules/schedule-documents';
import { listExternalActiveDocIds } from '../loro/repo-existence';

type WorkspaceDescriptor = {
  id: string;
  slug: string | null;
  name: string;
  contentMode?: string;
};

export type ExportWorkspaceDataOptions = {
  manager: LoroDocumentManager;
  workspace: WorkspaceDescriptor;
  cliToken: string;
  outputDir: string;
  downloadImages?: boolean;
};

type SessionIndexEntry = ExportSessionSummary & {
  relativePath: string;
};

type RepoWithMetaFlock = {
  metaFlock: {
    exportJson(from: undefined, pruneTombstonesBefore: number): unknown;
  };
};

const SESSION_EXPORT_CONCURRENCY = 4;
const ATTACHMENT_EXPORT_CONCURRENCY = 4;

function sortSessionsByCreatedAt(sessions: SessionMeta[]): SessionMeta[] {
  return [...sessions].sort((left, right) => {
    const leftTime = Date.parse(left.createdAt);
    const rightTime = Date.parse(right.createdAt);
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
      return leftTime - rightTime;
    }
    return left.id.localeCompare(right.id);
  });
}

async function writeJson(
  filePath: string,
  value: unknown,
  options?: ExportPermissionOptions
): Promise<void> {
  await writeExportFile(filePath, `${JSON.stringify(value, null, 2)}\n`, options);
}

async function writeText(
  filePath: string,
  value: string,
  options?: ExportPermissionOptions
): Promise<void> {
  await writeExportFile(filePath, value, options);
}

async function writeRepoMetaJson(
  manager: LoroDocumentManager,
  outputDir: string,
  options?: ExportPermissionOptions
): Promise<void> {
  if (manager.repo.metadataMode === 'external') {
    await writeJson(
      path.join(outputDir, 'meta.json'),
      { docs: await manager.repo.listDoc() },
      options
    );
    return;
  }
  const meta = (manager.repo as unknown as RepoWithMetaFlock).metaFlock;
  const exported = await Promise.resolve(meta.exportJson(undefined, Date.now()));
  await writeJson(path.join(outputDir, 'meta.json'), exported, options);
}

async function loadSessionMetas(manager: LoroDocumentManager): Promise<SessionMeta[]> {
  const external = await listExternalActiveDocIds(manager.repo, (id) => id.startsWith('session-'));
  const scanner = external ? undefined : manager.repo.getMeta();
  if (!external && !scanner) {
    return [];
  }

  const roomIds = new Set<string>(external);
  const rows = scanner ? await scanner.scan({ prefix: ['m'] }) : [];
  for (const row of rows) {
    const key = row.key;
    if (!Array.isArray(key) || key.length < 2) {
      continue;
    }
    const roomId = key[1];
    if (typeof roomId === 'string' && roomId.startsWith('session-')) {
      roomIds.add(roomId);
    }
  }

  const metas = await Promise.all(
    [...roomIds].map(async (roomId) => {
      const record = await manager.repo.getDocMeta(roomId);
      if (!record?.meta || isLoroRepoDocDeleted(record)) {
        return null;
      }
      return record.meta as SessionMeta;
    })
  );

  return metas.filter((meta): meta is SessionMeta => meta !== null);
}

async function exportSession(args: {
  manager: LoroDocumentManager;
  workspaceId: WorkspaceId;
  session: SessionMeta;
  cliToken: string;
  outputDir: string;
  downloadImages: boolean;
  contentMode?: 'plaintext' | 'e2ee';
  warnings: string[];
}): Promise<SessionIndexEntry> {
  const sessionDirName = encodeExportPathSegment(args.session.id, 'session');
  const sessionDir = joinExportPath(args.outputDir, 'sessions', sessionDirName);
  const summary = toExportSessionSummary(args.session, args.workspaceId);
  const history = await args.manager.getSessionHistorySnapshot(args.session.id);
  const artifacts = buildSessionArtifacts(history);

  let attachments = artifacts.attachments;
  if (args.downloadImages) {
    attachments = await mapWithConcurrency(
      attachments,
      ATTACHMENT_EXPORT_CONCURRENCY,
      async (attachment) => {
        const downloaded = await downloadSessionAttachment({
          workspaceId: args.workspaceId,
          sessionId: args.session.id,
          authToken: args.cliToken,
          sessionDir,
          attachment,
          source: artifacts.attachmentSources.get(attachment.imageId),
          contentMode: args.contentMode,
          attachmentToken:
            args.contentMode === 'e2ee'
              ? () => args.manager.getEncryptedAttachmentToken()
              : undefined,
        });
        if (downloaded.warning) {
          args.warnings.push(
            `Session ${args.session.id}: failed to download image ${attachment.imageId}: ${downloaded.warning}`
          );
        }
        return downloaded.attachment;
      }
    );
  } else {
    attachments = attachments.map((attachment) => ({
      ...attachment,
      relativePath: null,
    }));
  }

  const permissionOptions: ExportPermissionOptions = {
    encrypted: args.contentMode === 'e2ee',
    rootDir: args.outputDir,
  };

  await writeJson(
    path.join(sessionDir, 'transcript.json'),
    {
      session: summary,
      turns: artifacts.transcript,
    },
    permissionOptions
  );
  await writeText(
    path.join(sessionDir, 'transcript.md'),
    buildTranscriptMarkdown({
      session: summary,
      turns: artifacts.transcript,
      attachments,
    }),
    permissionOptions
  );
  await writeJson(
    path.join(sessionDir, 'artifacts', 'attachments', 'index.json'),
    attachments,
    permissionOptions
  );

  return {
    ...summary,
    relativePath: path.posix.join('sessions', sessionDirName),
  };
}

export async function exportWorkspaceData(
  options: ExportWorkspaceDataOptions
): Promise<{ manifest: ExportManifest; sessionIndex: SessionIndexEntry[]; warnings: string[] }> {
  const contentMode = z.enum(['plaintext', 'e2ee']).optional().parse(options.workspace.contentMode);
  const encrypted = contentMode === 'e2ee';
  const permissionOptions: ExportPermissionOptions = {
    encrypted,
    rootDir: options.outputDir,
  };
  const downloadImages = options.downloadImages !== false;
  const warnings: string[] = [];
  await prepareExportOutputDir(options.outputDir, { encrypted });
  await writeRepoMetaJson(options.manager, options.outputDir, permissionOptions);

  const allSessions = await loadSessionMetas(options.manager);
  const selectedSessions = sortSessionsByCreatedAt(allSessions);
  const sessionIndex = await mapWithConcurrency(
    selectedSessions,
    SESSION_EXPORT_CONCURRENCY,
    async (session) =>
      exportSession({
        manager: options.manager,
        workspaceId: options.workspace.id as WorkspaceId,
        session,
        cliToken: options.cliToken,
        outputDir: options.outputDir,
        downloadImages,
        contentMode,
        warnings,
      })
  );

  await writeJson(
    path.join(options.outputDir, 'sessions', 'index.json'),
    sessionIndex,
    permissionOptions
  );

  const scheduleIndex: { scheduleId: string; title: string }[] = [];
  if (
    workspaceSupports({ mode: contentMode === 'e2ee' ? 'protected' : 'plaintext' }, 'schedules')
  ) {
    const scheduleRepository = new ScheduleRepository(
      options.manager.repo,
      options.workspace.id as WorkspaceId
    );
    const scheduleIds = await listWorkspaceScheduleIds(
      options.manager,
      options.workspace.id as WorkspaceId
    );
    for (const id of scheduleIds) {
      const document = await scheduleRepository.read(id);
      if (!document) {
        warnings.push(`Schedule ${id} is unavailable in the local replica.`);
        continue;
      }
      const directory = path.join(
        options.outputDir,
        'schedules',
        encodeExportPathSegment(id, 'schedule')
      );
      await writeJson(path.join(directory, 'schedule.json'), document, permissionOptions);
      await writeText(
        path.join(directory, 'schedule.md'),
        `# ${document.definition.title}\n\n${document.prompt}\n`,
        permissionOptions
      );
      scheduleIndex.push({ scheduleId: id, title: document.definition.title });
    }
    await writeJson(
      path.join(options.outputDir, 'schedules', 'index.json'),
      scheduleIndex,
      permissionOptions
    );
    const scheduleRegistry = await options.manager.repo.openFlockDoc(
      getScheduleRegistryFlockDocId(options.workspace.id as WorkspaceId)
    );
    await writeJson(
      path.join(options.outputDir, 'schedules', 'registry.json'),
      [...scheduleRegistry.flock.scan()],
      permissionOptions
    );
  } else {
    await writeJson(
      path.join(options.outputDir, 'schedules', 'index.json'),
      scheduleIndex,
      permissionOptions
    );
  }

  let usageExported = false;
  try {
    const usageBundle = await fetchWorkspaceUsageBundle({
      workspaceId: options.workspace.id,
      cliToken: options.cliToken,
    });
    await writeJson(
      path.join(options.outputDir, 'usage', 'workspace-summary.json'),
      usageBundle.summary,
      permissionOptions
    );
    await writeJson(
      path.join(options.outputDir, 'usage', 'workspace-timeline.json'),
      usageBundle.timelines,
      permissionOptions
    );
    usageExported = true;
  } catch (error) {
    warnings.push(`Workspace usage export failed: ${formatErrorMessage(error)}`);
  }

  const manifest: ExportManifest = {
    version: 1,
    exportedAt: new Date().toISOString(),
    workspace: {
      id: options.workspace.id,
      slug: options.workspace.slug,
      name: options.workspace.name,
    },
    outputDir: options.outputDir,
    sessionCount: sessionIndex.length,
    taskCount: 0,
    scheduleCount: scheduleIndex.length,
    usageExported,
  };

  await writeJson(path.join(options.outputDir, 'manifest.json'), manifest, permissionOptions);
  return { manifest, sessionIndex, warnings };
}
