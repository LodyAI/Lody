import { Argument, Command, Option } from 'commander';
import { addDiscoveryOptions, runDiscoveryList, type DiscoveryCommandOptions } from './discovery';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { readFile } from 'node:fs/promises';
import { Effect } from 'effect';
import { getCliPlatformKind } from '@/lib/cli-platform';
import { makeLocalWorkspaceCatalog } from '@/lib/local-workspace-catalog';
import { getAuthContextOrThrow, printJson, runOneShotCommand } from '@/lib/command-runtime';
import inquirer from 'inquirer';
import chalk from 'chalk';
import {
  LOCAL_PROJECT_NAME_MAX_LENGTH,
  normalizeLocalProjectName,
  resolveWorktreeSetupShellForPlatform,
  WorktreeScriptPhaseSchema,
  type WorktreeScriptPhase,
  type WorktreeSetupShell,
  type LocalProjectControlRequest,
  type LocalProjectControlResponse,
  type LocalProjectId,
  type MachineId,
  type WorkspaceId,
} from '@lody/shared';
import { AuthClient } from '@/lib/auth';
import {
  extractWorkspaceCandidates,
  printWorkspaceCandidates,
  promptWorkspaceSelection,
  sendLocalProjectControl,
} from '@/lib/local-project-control-client';
import {
  resolveRustLocalControlTarget,
  shouldRouteLocalWorkspaceToRustIpc,
} from '@/lib/rust-local-session-ipc';
import { renderTerminalTable } from '@/lib/terminal-table';
import { getLogger, rootLogger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';

type CommonOptions = {
  json?: boolean;
  debug?: boolean;
};

type AddProjectOptions = CommonOptions & {
  name?: string;
  workspace?: string;
  allWorkspaces?: boolean;
};

type RenameProjectOptions = CommonOptions & {
  workspace?: string;
  allWorkspaces?: boolean;
};

type ListProjectOptions = CommonOptions &
  DiscoveryCommandOptions & {
    workspace?: string;
    machine?: string;
  };

type SelectableProject = {
  workspaceId: WorkspaceId;
  workspaceName: string;
  localProjectId: LocalProjectId;
  name: string;
  rootPath: string;
};

export function shouldUseRemoteProjectCatalog(options: {
  workspace?: string;
  machine?: string;
}): boolean {
  return Boolean(options.workspace?.trim() || options.machine?.trim());
}

function setDebugIfEnabled(options: CommonOptions): void {
  if (options.debug) {
    rootLogger.setDebug(true);
  }
}

async function resolveProjectMachineIdOrExit(workspace?: string): Promise<MachineId> {
  const rustTarget = await resolveRustLocalControlTarget(workspace);
  if (rustTarget?.machineId) {
    return rustTarget.machineId as MachineId;
  }
  return resolveMachineIdOrExit();
}

function resolveMachineIdOrExit(): MachineId {
  const logger = getLogger('project');
  const authClient = new AuthClient(logger);
  const authInfo = authClient.getAuthInfo();
  if (!authInfo) {
    logger.error('Not logged in. Run `lody login` first.');
    process.exit(1);
  }
  return authInfo.machine.machineId as MachineId;
}

function printProjectControlError(
  action: string,
  response: Extract<LocalProjectControlResponse, { ok: false }>
): void {
  const logger = getLogger('project');
  logger.error(`Failed to ${action}: ${response.message}`);

  if (response.error === 'workspace_required') {
    const candidates = extractWorkspaceCandidates(response);
    if (candidates && candidates.length > 0) {
      printWorkspaceCandidates(candidates, 'project');
    }
  }
}

function buildAddProjectRequest(
  machineId: MachineId,
  rootPath: string,
  options: { workspace?: string; allWorkspaces?: boolean; name?: string }
): LocalProjectControlRequest {
  return {
    type: 'local-project/add',
    machineId,
    rootPath,
    ...(options.name ? { name: options.name } : {}),
    ...(options.workspace ? { workspace: options.workspace } : {}),
    ...(options.allWorkspaces ? { allWorkspaces: true } : {}),
  };
}

function parseProjectNameOrExit(raw: string): string {
  const name = normalizeLocalProjectName(raw);
  if (name && name.length <= LOCAL_PROJECT_NAME_MAX_LENGTH) return name;
  getLogger('project').error(
    name
      ? `Project name must be at most ${LOCAL_PROJECT_NAME_MAX_LENGTH} characters`
      : 'Project name cannot be empty'
  );
  process.exit(1);
}

function collectSelectableProjects(
  response: Extract<LocalProjectControlResponse, { ok: true; type: 'local-project/list' }>
): SelectableProject[] {
  for (const workspace of response.result.workspaces) {
    workspace.projects.sort((a, b) => {
      const nameCompare = a.name.localeCompare(b.name);
      if (nameCompare !== 0) {
        return nameCompare;
      }
      return a.rootPath.localeCompare(b.rootPath);
    });
  }

  const projects: SelectableProject[] = response.result.workspaces.flatMap((workspace) =>
    workspace.projects.map((project) => ({
      workspaceId: workspace.workspaceId,
      workspaceName: workspace.workspaceName,
      localProjectId: project.localProjectId,
      name: project.name,
      rootPath: project.rootPath,
    }))
  );

  projects.sort((a, b) => {
    const workspaceCompare = a.workspaceName.localeCompare(b.workspaceName);
    if (workspaceCompare !== 0) {
      return workspaceCompare;
    }
    const nameCompare = a.name.localeCompare(b.name);
    if (nameCompare !== 0) {
      return nameCompare;
    }
    return a.rootPath.localeCompare(b.rootPath);
  });

  return projects;
}

async function promptDeleteProjectsSelection(
  projects: SelectableProject[]
): Promise<SelectableProject[] | null> {
  const logger = getLogger('project');
  const choices = projects.map((project) => {
    return {
      name: `${project.workspaceName} · ${project.name} ${chalk.gray(`(${project.rootPath})`)}`,
      value: project,
    };
  });

  try {
    const answer = await inquirer.prompt([
      {
        type: 'checkbox' as const,
        name: 'selection',
        message: 'Select local projects to delete:',
        choices,
        pageSize: Math.min(choices.length + 2, 12),
        validate: (value: unknown) => {
          if (!Array.isArray(value) || value.length === 0) {
            return 'Select at least one project.';
          }
          return true;
        },
      },
    ]);

    const rawSelection = (answer as { selection?: unknown }).selection;
    if (!Array.isArray(rawSelection)) {
      return null;
    }
    return rawSelection.filter(
      (item): item is SelectableProject =>
        !!item &&
        typeof item === 'object' &&
        typeof (item as SelectableProject).workspaceId === 'string' &&
        typeof (item as SelectableProject).workspaceName === 'string' &&
        typeof (item as SelectableProject).localProjectId === 'string' &&
        typeof (item as SelectableProject).name === 'string' &&
        typeof (item as SelectableProject).rootPath === 'string'
    );
  } catch (error) {
    logger.error(`Project selection aborted: ${formatErrorMessage(error)}`);
    return null;
  }
}

const projectAddCommand = new Command('add')
  .description('Add a local project directory')
  .argument('[path]', 'Local project directory path', '.')
  .option('--name <name>', 'Display name; defaults to the folder name')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--all-workspaces', 'Apply to all active workspaces')
  .option('--json', 'Output machine-readable JSON')
  .option('-d, --debug', 'enable debug output')
  .action(async (projectPath: string, options: AddProjectOptions) => {
    setDebugIfEnabled(options);

    if (options.workspace && options.allWorkspaces) {
      const logger = getLogger('project');
      logger.error('Cannot use --workspace together with --all-workspaces');
      process.exit(1);
    }

    const name = options.name === undefined ? undefined : parseProjectNameOrExit(options.name);
    const machineId = await resolveProjectMachineIdOrExit(options.workspace);
    const rootPath = path.resolve(projectPath ?? '.');

    let response = await sendLocalProjectControl(
      buildAddProjectRequest(machineId, rootPath, {
        workspace: options.workspace,
        allWorkspaces: options.allWorkspaces,
        name,
      })
    );

    const canPromptForWorkspace =
      !options.json &&
      !options.workspace &&
      !options.allWorkspaces &&
      !!process.stdin.isTTY &&
      !!process.stdout.isTTY;

    if (!response.ok && response.error === 'workspace_required' && canPromptForWorkspace) {
      const candidates = extractWorkspaceCandidates(response);
      if (candidates && candidates.length > 0) {
        const selectedWorkspace = await promptWorkspaceSelection(candidates, 'project');
        if (!selectedWorkspace) {
          process.exit(1);
        }
        response = await sendLocalProjectControl(
          buildAddProjectRequest(machineId, rootPath, { workspace: selectedWorkspace, name })
        );
      }
    }

    if (options.json) {
      process.stdout.write(`${JSON.stringify(response, null, 2)}\n`);
      if (!response.ok) {
        process.exit(1);
      }
      return;
    }

    const logger = getLogger('project');
    if (!response.ok) {
      printProjectControlError('add project', response);
      process.exit(1);
    }
    if (response.type !== 'local-project/add') {
      logger.error(`Unexpected response type: ${response.type}`);
      process.exit(1);
    }

    logger.success(`✅ Added local project: ${response.result.name}`);
  });

const projectDeleteCommand = new Command('delete')
  .description('Delete local projects')
  .option('--json', 'Output machine-readable JSON')
  .option('-d, --debug', 'enable debug output')
  .action(async (options: CommonOptions) => {
    setDebugIfEnabled(options);

    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      const logger = getLogger('project');
      logger.error('Interactive terminal required for project delete.');
      process.exit(1);
    }

    const machineId = resolveMachineIdOrExit();
    const listResponse = await sendLocalProjectControl({
      type: 'local-project/list',
      machineId,
    });

    if (!listResponse.ok) {
      if (options.json) {
        process.stdout.write(`${JSON.stringify(listResponse, null, 2)}\n`);
      } else {
        printProjectControlError('list projects', listResponse);
      }
      process.exit(1);
    }
    if (listResponse.type !== 'local-project/list') {
      const logger = getLogger('project');
      logger.error(`Unexpected response type: ${listResponse.type}`);
      process.exit(1);
    }

    const selectableProjects = collectSelectableProjects(listResponse);
    if (selectableProjects.length === 0) {
      const logger = getLogger('project');
      logger.info('No local projects found.');
      return;
    }

    const selectedProjects = await promptDeleteProjectsSelection(selectableProjects);
    if (!selectedProjects) {
      process.exit(1);
    }

    const deleteResults: Array<LocalProjectControlResponse> = [];
    for (const selectedProject of selectedProjects) {
      const deleteResponse = await sendLocalProjectControl({
        type: 'local-project/delete',
        machineId,
        workspaceId: selectedProject.workspaceId,
        localProjectId: selectedProject.localProjectId,
      });
      deleteResults.push(deleteResponse);
    }

    const successResults = deleteResults.filter(
      (
        response
      ): response is Extract<
        LocalProjectControlResponse,
        { ok: true; type: 'local-project/delete' }
      > => response.ok && response.type === 'local-project/delete'
    );
    const failedResults = deleteResults.filter(
      (response): response is Extract<LocalProjectControlResponse, { ok: false }> => !response.ok
    );

    if (options.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            ok: failedResults.length === 0,
            deleted: successResults.map((result) => ({
              workspaceIds: result.result.workspaceIds,
              name: result.result.name,
              rootPath: result.result.rootPath,
            })),
            failed: failedResults.map((result) => ({
              type: result.type,
              error: result.error,
              message: result.message,
            })),
          },
          null,
          2
        )}\n`
      );
      if (failedResults.length > 0) {
        process.exit(1);
      }
      return;
    }

    const logger = getLogger('project');
    if (successResults.length > 0) {
      logger.success(
        `✅ Deleted ${successResults.length} local project${successResults.length > 1 ? 's' : ''}.`
      );
    }

    if (failedResults.length > 0) {
      for (const result of failedResults) {
        printProjectControlError('delete project', result);
      }
      process.exit(1);
    }
  });

async function listLocalProjects(workspace?: string) {
  const rustTarget = await resolveRustLocalControlTarget(workspace);
  let machineId = rustTarget?.machineId as MachineId | undefined;
  if (!machineId) {
    if (getCliPlatformKind() === 'local') {
      const catalog = await Effect.runPromise(makeLocalWorkspaceCatalog().read());
      machineId = catalog.machine?.machineId as MachineId | undefined;
    } else {
      machineId = getAuthContextOrThrow('project').machineId;
    }
  }
  if (!machineId) throw new Error('No local machine found. Start the Lody daemon first.');
  const response = await sendLocalProjectControl({
    type: 'local-project/list',
    machineId,
    // The TypeScript daemon's strict list schema accepts only type and machineId.
    ...(rustTarget && workspace ? { workspace } : {}),
  });
  if (workspace !== undefined && response.ok && response.type === 'local-project/list') {
    const workspaces = response.result.workspaces.filter((item) => item.workspaceId === workspace);
    return { machineId, response: { ...response, result: { workspaces } } };
  }
  return { machineId, response };
}

const projectListCommand = addDiscoveryOptions(new Command('list'))
  .description('List local projects')
  .option('--workspace <selector>', 'Remote workspace id, slug, or name')
  .option('--machine <selector>', 'Remote machine id or name')
  .option('--kind <kind>', 'Workspace catalog: local or github')
  .option('--catalog', 'List the current workspace project catalog across machines')
  .option('--json', 'Output machine-readable JSON')
  .option('-d, --debug', 'enable debug output')
  .action(async (options: ListProjectOptions & { catalog?: boolean }) => {
    const isLocalWorkspace = shouldRouteLocalWorkspaceToRustIpc(options.workspace);
    if (
      options.catalog ||
      options.kind ||
      options.query ||
      options.limit ||
      options.cursor ||
      options.allPages ||
      (!isLocalWorkspace && shouldUseRemoteProjectCatalog(options))
    ) {
      await runDiscoveryList('project', options);
      return;
    }
    await runOneShotCommand(
      'project',
      options,
      async () => {
        const { response } = await listLocalProjects(options.workspace);
        renderProjectListResponse(response, options);
      },
      { localOnly: true }
    );
  });

function renderProjectListResponse(
  response: LocalProjectControlResponse,
  options: CommonOptions
): void {
  if (options.json) {
    process.stdout.write(`${JSON.stringify(response, null, 2)}\n`);
    if (!response.ok) {
      process.exit(1);
    }
    return;
  }

  const logger = getLogger('project');
  if (!response.ok) {
    printProjectControlError('list projects', response);
    process.exit(1);
  }
  if (response.type !== 'local-project/list') {
    logger.error(`Unexpected response type: ${response.type}`);
    process.exit(1);
  }

  const rows = response.result.workspaces
    .flatMap((workspace) =>
      workspace.projects.map((project) => [workspace.workspaceName, project.name, project.rootPath])
    )
    .sort((left, right) => {
      const workspaceCompare = String(left[0]).localeCompare(String(right[0]));
      if (workspaceCompare !== 0) {
        return workspaceCompare;
      }
      const projectCompare = String(left[1]).localeCompare(String(right[1]));
      if (projectCompare !== 0) {
        return projectCompare;
      }
      return String(left[2]).localeCompare(String(right[2]));
    });

  if (rows.length === 0) {
    logger.info('No local projects found.');
    return;
  }

  console.log(
    renderTerminalTable([{ header: 'Workspace' }, { header: 'Project' }, { header: 'Path' }], rows)
  );
}

type WorktreeOptions = CommonOptions & {
  file?: string;
  workspace?: string;
  shell: WorktreeSetupShell;
};

async function resolveWorktreeProject(selector: string, workspace?: string) {
  const { machineId, response } = await listLocalProjects(workspace);
  if (!response.ok) throw new Error(response.message);
  if (response.type !== 'local-project/list') throw new Error('Unexpected project list response');
  const root = path.resolve(selector);
  const matches = collectSelectableProjects(response).filter(
    (project) => project.localProjectId === selector || project.rootPath === root
  );
  const [project] = matches;
  if (!project || !selector.trim())
    throw new Error('Local project not found. See lody project list --json.');
  if (matches.length > 1)
    throw new Error('Ambiguous local project. Pass --workspace with the workspace ID.');
  return { machineId, workspaceId: project.workspaceId, localProjectId: project.localProjectId };
}

async function readScript(file: string | undefined) {
  if (!file) throw new Error('Pass --file with a path or - for stdin.');
  if (file === '-' && process.stdin.isTTY) throw new Error('Pipe a script to --file -.');
  const bytes = file === '-' ? await buffer(process.stdin) : await readFile(file);
  const script = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (!script.trim()) throw new Error('Empty script. Use clear to remove a script.');
  if (script.includes('\0')) throw new Error('A script cannot contain NUL bytes.');
  return script;
}

type WorktreeAction = 'get' | 'set' | 'clear';

async function runWorktreeCommand(
  action: WorktreeAction,
  selector: string,
  phase: WorktreeScriptPhase,
  options: WorktreeOptions
) {
  const target = await resolveWorktreeProject(selector, options.workspace);
  const input = action === 'set' ? await readScript(options.file) : undefined;
  const type = `local-project/get-worktree-${phase}` as const;
  const response = await sendLocalProjectControl({ ...target, type });
  if (!response.ok) throw new Error(response.message);
  if (response.type !== type) throw new Error('Unexpected worktree script response');

  const { workspaceId, localProjectId } = target;
  const { shell } = options;
  const receipt = { ok: true, workspaceId, localProjectId, phase, shell };
  const current = response.result;
  if (action === 'get') {
    const script = current?.scripts[shell] ?? null;
    if (options.json) printJson({ ...receipt, script, timeoutMs: current?.timeoutMs ?? null });
    else if (script !== null) process.stdout.write(script);
    return;
  }

  // The daemon replaces a whole phase. Keep its timeout and the other shell.
  const scripts = { ...current?.scripts };
  if (input === undefined) delete scripts[shell];
  else scripts[shell] = input;
  if (current?.scripts[shell] !== input) {
    const writeType = `local-project/set-worktree-${phase}` as const;
    const written = await sendLocalProjectControl({
      ...target,
      type: writeType,
      config: { ...current, scripts },
    });
    if (!written.ok) throw new Error(written.message);
    if (written.type !== writeType) throw new Error('Unexpected worktree script response');
  }
  if (options.json) printJson({ ...receipt, action });
  else
    console.log(
      `${action === 'set' ? 'Set' : 'Cleared'} ${phase} (${shell}) for ${localProjectId}.`
    );
}

function worktreeCommand(action: WorktreeAction) {
  const descriptions = {
    get: 'Print the selected script',
    set: 'Set a script from a file or stdin',
    clear: 'Remove the selected script',
  };
  const command = new Command(action)
    .description(descriptions[action])
    .allowExcessArguments(false)
    .argument('<project>', 'Registered local project ID or root path')
    .addArgument(new Argument('<phase>').choices(WorktreeScriptPhaseSchema.options))
    .option('--workspace <id>', 'Restrict the registration lookup to this workspace ID')
    .addOption(
      new Option('--shell <shell>', 'Script to select')
        .choices(['bash', 'powershell'])
        .default(resolveWorktreeSetupShellForPlatform(process.platform))
    )
    .option('--json', 'Print JSON output');
  if (action === 'set')
    command.requiredOption('--file <path|->', 'UTF-8 script file, or - for stdin');
  return command.action((selector: string, phase: WorktreeScriptPhase, options: WorktreeOptions) =>
    runOneShotCommand(
      'project',
      options,
      () => runWorktreeCommand(action, selector, phase, options),
      { localOnly: true }
    )
  );
}

const projectWorktreeCommand = new Command('worktree')
  .description('Manage worktree scripts on this machine')
  .addHelpText(
    'after',
    '\nExample: lody project worktree set ./my-project cleanup --file cleanup.sh'
  )
  .addCommand(worktreeCommand('get'))
  .addCommand(worktreeCommand('set'))
  .addCommand(worktreeCommand('clear'));

/**
 * The registrations a rename selector means: an id, a path, or a display name. The
 * same folder may be registered in several workspaces, each under its own name.
 */
export function selectProjectsToRename(
  projects: readonly SelectableProject[],
  selector: string,
  options: { workspace?: string; allWorkspaces?: boolean; cwd: string }
): { ok: true; projects: SelectableProject[] } | { ok: false; message: string } {
  const workspace = options.workspace?.trim().toLowerCase();
  const scoped = workspace
    ? projects.filter(
        (project) =>
          project.workspaceId.toLowerCase() === workspace ||
          project.workspaceName.toLowerCase() === workspace
      )
    : projects;
  const byId = scoped.filter((project) => project.localProjectId === selector);
  const byName = scoped.filter((project) => project.name === selector);
  const rootPath = path.resolve(options.cwd, selector);
  const byPath = scoped.filter((project) => project.rootPath === rootPath);
  const matches = [byId, byName, byPath].find((candidates) => candidates.length > 0) ?? [];
  if (matches.length === 0) {
    return { ok: false, message: `No local project matches "${selector}".` };
  }
  const describe = matches
    .map((project) => `${project.workspaceName} · ${project.name} (${project.rootPath})`)
    .join(', ');
  if (new Set(matches.map((project) => project.localProjectId)).size > 1) {
    return {
      ok: false,
      message: `"${selector}" matches several projects. Use a path instead: ${describe}`,
    };
  }
  if (matches.length > 1 && !options.allWorkspaces) {
    return {
      ok: false,
      message: `"${selector}" is in several workspaces. Pass --workspace or --all-workspaces: ${describe}`,
    };
  }
  return { ok: true, projects: matches };
}

const projectRenameCommand = new Command('rename')
  .description('Change the display name of a local project')
  .argument('<project>', 'Project id, name, or directory path')
  .argument('<name>', 'New display name; the folder itself is not renamed')
  .option('--workspace <selector>', 'Workspace id or name')
  .option('--all-workspaces', 'Rename it in every active workspace that has it')
  .option('--json', 'Output machine-readable JSON')
  .option('-d, --debug', 'enable debug output')
  .action(async (selector: string, rawName: string, options: RenameProjectOptions) => {
    setDebugIfEnabled(options);
    const logger = getLogger('project');
    if (options.workspace && options.allWorkspaces) {
      logger.error('Cannot use --workspace together with --all-workspaces');
      process.exit(1);
    }
    const name = parseProjectNameOrExit(rawName);
    const machineId = await resolveProjectMachineIdOrExit(options.workspace);
    const listResponse = await sendLocalProjectControl({ type: 'local-project/list', machineId });
    if (!listResponse.ok || listResponse.type !== 'local-project/list') {
      if (options.json) process.stdout.write(`${JSON.stringify(listResponse, null, 2)}\n`);
      else if (!listResponse.ok) printProjectControlError('list projects', listResponse);
      else logger.error(`Unexpected response type: ${listResponse.type}`);
      process.exit(1);
    }
    const selected = selectProjectsToRename(collectSelectableProjects(listResponse), selector, {
      workspace: options.workspace,
      allWorkspaces: options.allWorkspaces,
      cwd: process.cwd(),
    });
    if (!selected.ok) {
      logger.error(selected.message);
      process.exit(1);
    }

    const responses: LocalProjectControlResponse[] = [];
    for (const project of selected.projects) {
      responses.push(
        await sendLocalProjectControl({
          type: 'local-project/rename',
          machineId,
          workspaceId: project.workspaceId,
          localProjectId: project.localProjectId,
          name,
        })
      );
    }
    const failed = responses.filter(
      (response): response is Extract<LocalProjectControlResponse, { ok: false }> => !response.ok
    );
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: failed.length === 0, results: responses }, null, 2)}\n`
      );
    } else {
      for (const response of failed) printProjectControlError('rename project', response);
      if (failed.length === 0) logger.success(`✅ Renamed local project: ${name}`);
    }
    if (failed.length > 0) process.exit(1);
  });

export const projectCommand = new Command('project')
  .description('Manage local projects')
  .addCommand(projectAddCommand)
  .addCommand(projectDeleteCommand)
  .addCommand(projectListCommand)
  .addCommand(projectRenameCommand)
  .addCommand(projectWorktreeCommand);
