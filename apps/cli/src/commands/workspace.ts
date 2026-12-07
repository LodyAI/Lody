import { randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import { parseTodayDocId } from '@lody/shared';
import { makeLocalControlClientAuto } from '@lody/shared/node/local-ipc';
import { Command } from 'commander';
import {
  getAuthContextOrThrow,
  listAliveRoomIds,
  listAliveSessionMetas,
  listWorkspaceCandidates,
  printJson,
  resolveWorkspaceOrThrow,
  runOneShotCommand,
  syncWorkspaceMetaForRead,
  withWorkspaceManager,
  type CommonCommandOptions,
} from '@/lib/command-runtime';
import { readDefaultWorkspaceId, writeDefaultWorkspaceId } from '@/lib/default-workspace-config';
import { findWorkspacesBySelector, formatWorkspaceCandidate } from '@/lib/workspace-selector';
import { renderTerminalTable } from '@/lib/terminal-table';
import { listWorkspacesForToken, type WorkspaceSummary } from '@/lib/workspace';
import { workspaceExportCommand, workspaceImportCommand } from './workspace-bundle';

type WorkspaceListOptions = Pick<CommonCommandOptions, 'json' | 'debug'>;
type WorkspaceUseOptions = Pick<CommonCommandOptions, 'json' | 'debug'> & {
  clear?: boolean;
  offline?: boolean;
};
type WorkspaceMembersOptions = Pick<CommonCommandOptions, 'workspace' | 'json' | 'debug'> & {
  offline?: boolean;
};

export type WorkspaceMemberRecord = {
  userId: string;
  name?: string;
  email?: string;
  isCurrentUser: boolean;
  todayPageCount: number;
  latestTodayDate?: string;
};

export async function collectWorkspaceMembersFromManager(args: {
  manager: Parameters<typeof listAliveSessionMetas>[0];
  currentUserId: string;
  currentUserName?: string;
  currentUserEmail?: string;
}): Promise<WorkspaceMemberRecord[]> {
  const byUser = new Map<string, WorkspaceMemberRecord>();
  const ensure = (userId: string): WorkspaceMemberRecord => {
    let existing = byUser.get(userId);
    if (!existing) {
      const isCurrentUser = userId === args.currentUserId;
      existing = {
        userId,
        ...(isCurrentUser && args.currentUserName ? { name: args.currentUserName } : {}),
        ...(isCurrentUser && args.currentUserEmail ? { email: args.currentUserEmail } : {}),
        isCurrentUser,
        todayPageCount: 0,
      };
      byUser.set(userId, existing);
    }
    return existing;
  };

  ensure(args.currentUserId);

  const roomIds = await listAliveRoomIds(args.manager, (roomId) => roomId.startsWith('today-'));
  for (const roomId of roomIds) {
    const parsed = parseTodayDocId(roomId);
    if (!parsed) continue;
    const entry = ensure(parsed.userId);
    entry.todayPageCount += 1;
    if (!entry.latestTodayDate || parsed.date > entry.latestTodayDate) {
      entry.latestTodayDate = parsed.date;
    }
  }

  const sessions = await listAliveSessionMetas(args.manager);
  for (const entry of sessions) {
    const userId = entry.meta.userId?.trim();
    if (userId) ensure(userId);
  }

  return [...byUser.values()].sort((left, right) => {
    if (left.isCurrentUser !== right.isCurrentUser) return left.isCurrentUser ? -1 : 1;
    return left.userId.localeCompare(right.userId);
  });
}

export function sortWorkspaceSummaries(workspaces: WorkspaceSummary[]): WorkspaceSummary[] {
  return [...workspaces].sort((left, right) => {
    const nameCompare = left.name.localeCompare(right.name);
    if (nameCompare !== 0) {
      return nameCompare;
    }

    const leftSlug = left.slug?.trim() ?? '';
    const rightSlug = right.slug?.trim() ?? '';
    const slugCompare = leftSlug.localeCompare(rightSlug);
    if (slugCompare !== 0) {
      return slugCompare;
    }

    return left.id.localeCompare(right.id);
  });
}

export const workspaceCommand = new Command('workspace')
  .description('Manage workspaces')
  .addCommand(
    new Command('list')
      .description('List accessible workspaces')
      .option('--json', 'Print JSON output')
      .option('--debug', 'Enable debug output')
      .action(async (options: WorkspaceListOptions) => {
        await runOneShotCommand('workspace', options, async () => {
          const auth = getAuthContextOrThrow('workspace');
          const workspaces = sortWorkspaceSummaries(await listWorkspacesForToken(auth.token));
          const defaultWorkspaceId = readDefaultWorkspaceId(auth.userId);
          if (options.json) {
            printJson({
              ok: true,
              defaultWorkspaceId: defaultWorkspaceId ?? null,
              workspaces: workspaces.map((workspace) => ({
                id: workspace.id,
                name: workspace.name,
                slug: workspace.slug,
                isDefault: workspace.id === defaultWorkspaceId,
              })),
            });
            return;
          }

          if (workspaces.length === 0) {
            console.log('No workspaces found.');
            return;
          }

          console.log(
            renderTerminalTable(
              [{ header: '' }, { header: 'ID' }, { header: 'Name' }, { header: 'Slug' }],
              workspaces.map((workspace) => [
                workspace.id === defaultWorkspaceId ? '*' : '',
                workspace.id,
                workspace.name,
                workspace.slug,
              ])
            )
          );
        });
      })
  );

workspaceCommand.addCommand(
  new Command('use')
    .description('Show or set the default workspace for this CLI login')
    .argument('[selector]', 'Workspace id, slug, or name')
    .option('--clear', 'Clear the saved default workspace')
    .option('--offline', 'Resolve against the local workspace cache without syncing first')
    .option('--json', 'Print JSON output')
    .option('--debug', 'Enable debug output')
    .action(async (selector: string | undefined, options: WorkspaceUseOptions) => {
      await runOneShotCommand('workspace-use', options, async () => {
        const auth = getAuthContextOrThrow('workspace-use');
        if (options.clear && selector) {
          throw new Error('Pass either a workspace selector or --clear, not both.');
        }
        if (options.clear) {
          await writeDefaultWorkspaceId(auth.userId, null);
          if (options.json) {
            printJson({ ok: true, defaultWorkspaceId: null });
          } else {
            console.log('Cleared default workspace.');
          }
          return;
        }
        if (!selector) {
          const currentId = readDefaultWorkspaceId(auth.userId) ?? null;
          if (options.json) {
            printJson({ ok: true, defaultWorkspaceId: currentId });
          } else {
            console.log(currentId ?? '(none)');
          }
          return;
        }
        const candidates = await listWorkspaceCandidates(auth, {
          offline: options.offline,
          selector,
        });
        const matches = findWorkspacesBySelector(candidates, selector);
        if (matches.length === 0) {
          throw new Error(
            `Workspace not found: ${selector}. Candidates: ${candidates.map(formatWorkspaceCandidate).join(', ')}`
          );
        }
        if (matches.length > 1) {
          throw new Error(
            `Workspace selector is ambiguous: ${selector}. Matches: ${matches.map(formatWorkspaceCandidate).join(', ')}. Use a workspace id or slug instead.`
          );
        }
        const target = matches[0]!;
        await writeDefaultWorkspaceId(auth.userId, target.id);
        if (options.json) {
          printJson({
            ok: true,
            defaultWorkspaceId: target.id,
            workspace: { id: target.id, name: target.name, slug: target.slug },
          });
        } else {
          console.log(`Default workspace set to ${formatWorkspaceCandidate(target)}`);
        }
      });
    })
);

workspaceCommand.addCommand(
  new Command('members')
    .description('List known workspace members (derived from workspace metadata and current login)')
    .option('-w, --workspace <selector>', 'Target workspace id, slug, or name')
    .option('--offline', 'Read the local cache without syncing first')
    .option('--json', 'Print JSON output')
    .option('--debug', 'Enable debug output')
    .action(async (options: WorkspaceMembersOptions) => {
      await runOneShotCommand('workspace-members', options, async () => {
        const auth = getAuthContextOrThrow('workspace-members');
        const workspace = await resolveWorkspaceOrThrow(auth, options.workspace, {
          offline: options.offline,
        });
        const members = await withWorkspaceManager(
          auth,
          workspace,
          'workspace-members',
          async (manager) => {
            if (options.offline !== true) {
              await syncWorkspaceMetaForRead(manager, `workspace.members:${workspace.id}`);
            }
            return await collectWorkspaceMembersFromManager({
              manager,
              currentUserId: auth.userId,
              currentUserName: auth.userName,
              currentUserEmail: auth.userEmail,
            });
          }
        );

        if (options.json) {
          printJson({ ok: true, workspaceId: workspace.id, members });
          return;
        }
        console.log(
          renderTerminalTable(
            [
              { header: '' },
              { header: 'User ID' },
              { header: 'Name' },
              { header: 'Today Pages' },
              { header: 'Latest Date' },
            ],
            members.map((member) => [
              member.isCurrentUser ? '*' : '',
              member.userId,
              member.name ?? '',
              String(member.todayPageCount),
              member.latestTodayDate ?? '',
            ])
          )
        );
      });
    })
);

workspaceCommand.addCommand(workspaceExportCommand);
workspaceCommand.addCommand(workspaceImportCommand);

workspaceCommand.addCommand(
  new Command('reset-identity')
    .description(
      'Archive this machine identity and require fresh approved pairing for one encrypted workspace'
    )
    .argument('<workspace-id>')
    .requiredOption(
      '--confirm',
      'Confirm archival; another authorized device must approve the new identity'
    )
    .option('--reset-id <uuid>', 'Reuse this ID when retrying an uncertain reset result')
    .option('--json', 'Print JSON output')
    .action(
      async (
        workspaceId: string,
        options: { confirm: boolean; json?: boolean; resetId?: string }
      ) => {
        await runOneShotCommand('workspace-reset-identity', options, async () => {
          if (options.confirm !== true) throw new Error('Explicit --confirm is required');
          const auth = getAuthContextOrThrow('workspace-reset-identity');
          const resetId = options.resetId ?? randomUUID();
          console.error(`Reset ID: ${resetId}. Reuse --reset-id if the reply is lost.`);
          const result = await Effect.runPromise(
            makeLocalControlClientAuto().e2eeReset({
              machineId: auth.machineId,
              accountId: auth.userId,
              workspaceId,
              resetId,
            })
          );
          if (options.json) printJson(result);
          else
            console.log(
              `Old identity archived at ${result.archive ?? '(already empty)'}. Open this workspace in Lody and pair again; another authorized device must approve.`
            );
        });
      }
    )
);
