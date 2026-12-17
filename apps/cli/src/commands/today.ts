import path from 'node:path';
import { Command } from 'commander';
import { buildTodayLink, resolveTodayDateInput, type TodayFocus } from '@lody/shared';
import {
  getAuthContextOrThrow,
  parsePositiveIntOption,
  printJson,
  resolveWorkspaceOrThrow,
  runOneShotCommand,
  withWorkspaceManager,
  type CommonCommandOptions,
} from '@/lib/command-runtime';
import { buildOpenTodayDeepLink } from '@/lib/desktop-deep-link';
import {
  addToTodayPage,
  collectTodayExportPages,
  editTodayNode,
  listTodayPages,
  moveTodayNodes,
  readTodayPage,
  removeTodayNodes,
  resolveTodayTargetRef,
  searchTodayPages,
  serializeTodayExportPage,
  updateTodayTodos,
  writeTodayExportFile,
  writeTodayExportToDirectory,
  type TodayOutputNode,
  type TodayServiceContext,
} from '@/lib/today/today-service';
import { openBrowser } from '@/utils/open-browser';

type TodayCommonOptions = Pick<CommonCommandOptions, 'workspace' | 'json' | 'debug'> & {
  member?: string;
  tz?: string;
  offline?: boolean;
};

function addTodayCommonOptions(
  cmd: Command,
  options: {
    memberDesc?: string;
    offlineDesc?: string;
    jsonDesc?: string;
  } = {}
): Command {
  return cmd
    .option('-w, --workspace <selector>', 'Target workspace id, slug, or name')
    .option(
      '--member <userId>',
      options.memberDesc ?? 'Target member user ID (defaults to current login)'
    )
    .option('--tz <iana>', 'IANA time zone for relative dates')
    .option('--offline', options.offlineDesc ?? 'Read local cache without syncing first')
    .option('--json', options.jsonDesc ?? 'Print JSON output')
    .option('--debug', 'Enable debug output');
}

async function readStdinUtf8(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks)
    .toString('utf8')
    .replace(/\r?\n$/, '');
}

async function resolveTextArg(textArg: string | undefined): Promise<string> {
  if (textArg === '-' || (textArg === undefined && !process.stdin.isTTY)) {
    return await readStdinUtf8();
  }
  if (textArg === undefined) {
    throw new Error('Missing text argument. Pass text directly or pipe via stdin (`-`).');
  }
  return textArg;
}

function renderHumanNodeLine(node: TodayOutputNode): string {
  const indent = '  '.repeat(node.depth);
  const checkbox = node.todo === 'done' ? '[x] ' : node.todo === 'open' ? '[ ] ' : '';
  const body = node.text.replace(/\n/g, `\n${indent}  `);
  const suffix =
    node.descendantCount > 0 && node.childCount > 0
      ? `  (${node.childCount} children, ${node.descendantCount} total)`
      : '';
  return `${indent}[${node.id}] - ${checkbox}${body}${suffix}`;
}

async function runWithTodayContext<T>(
  commandName: string,
  options: TodayCommonOptions,
  fn: (ctx: TodayServiceContext) => Promise<T>
): Promise<T> {
  const auth = getAuthContextOrThrow(commandName);
  const workspace = await resolveWorkspaceOrThrow(auth, options.workspace, {
    offline: options.offline,
  });
  return await withWorkspaceManager(
    auth,
    workspace,
    commandName,
    async (manager) =>
      fn({
        manager,
        workspace,
        requesterUserId: auth.userId,
        offline: options.offline,
        origin: 'cli:today',
      }),
    { offline: options.offline }
  );
}

const todayListCommand = addTodayCommonOptions(
  new Command('list')
    .description('List registered Today pages')
    .option('--all-members', 'Include all workspace members')
    .option('--last <duration>', 'Relative date window, e.g. 7d, 30d, 2w')
    .option('--from <date>', 'Start date (YYYY-MM-DD, today, yesterday)')
    .option('--to <date>', 'End date (YYYY-MM-DD, today, yesterday)')
    .option('--non-empty', 'Load each page and omit cleared pages')
).action(
  async (
    options: TodayCommonOptions & {
      allMembers?: boolean;
      last?: string;
      from?: string;
      to?: string;
      nonEmpty?: boolean;
    }
  ) => {
    await runOneShotCommand('today-list', options, async () => {
      const result = await runWithTodayContext('today-list', options, (ctx) =>
        listTodayPages(ctx, {
          member: options.member,
          allMembers: options.allMembers,
          last: options.last,
          from: options.from,
          to: options.to,
          timeZone: options.tz,
          nonEmpty: options.nonEmpty,
        })
      );
      if (options.json) {
        printJson({ ok: true, timeZone: result.timeZone, entries: result.entries });
        return;
      }
      if (result.entries.length === 0) {
        console.log('No Today pages found.');
        return;
      }
      for (const entry of result.entries) {
        console.log(`${entry.date}  ${entry.userId}  ${entry.link}`);
      }
    });
  }
);

const todaySearchCommand = addTodayCommonOptions(
  new Command('search')
    .description('Search Today notes by optional query and/or todo status')
    .argument('[query]', 'Optional case-insensitive substring query')
    .option('--all-members', 'Search across all workspace members')
    .option('--date <date>', 'Restrict search to one calendar date')
    .option('--last <duration>', 'Relative date window (default: 30d when no range given)')
    .option('--from <date>', 'Start date (YYYY-MM-DD, today, yesterday)')
    .option('--to <date>', 'End date (YYYY-MM-DD, today, yesterday)')
    .option('--todo <state>', 'Filter by todo status: open or done')
    .option('--limit <count>', 'Maximum matching nodes to return', (v) =>
      parsePositiveIntOption(v, '--limit')
    )
).action(
  async (
    query: string | undefined,
    options: TodayCommonOptions & {
      allMembers?: boolean;
      date?: string;
      last?: string;
      from?: string;
      to?: string;
      todo?: string;
      limit?: number;
    }
  ) => {
    await runOneShotCommand('today-search', options, async () => {
      const todoFilter = options.todo?.trim().toLowerCase();
      if (todoFilter && todoFilter !== 'open' && todoFilter !== 'done') {
        throw new Error(`Invalid --todo filter "${options.todo}". Use "open" or "done".`);
      }
      const result = await runWithTodayContext('today-search', options, (ctx) =>
        searchTodayPages(ctx, {
          query,
          todo: todoFilter as 'open' | 'done' | undefined,
          date: options.date,
          last: options.last,
          from: options.from,
          to: options.to,
          member: options.member,
          allMembers: options.allMembers,
          limit: options.limit,
          timeZone: options.tz,
        })
      );
      if (options.json) {
        printJson({ ok: true, timeZone: result.timeZone, hits: result.hits });
        return;
      }
      if (result.hits.length === 0) {
        console.log('No matching nodes found.');
        return;
      }
      for (const hit of result.hits) {
        const checkbox = hit.todo === 'done' ? '[x] ' : hit.todo === 'open' ? '[ ] ' : '';
        const pathPrefix =
          hit.ancestors.length > 0
            ? `${hit.ancestors.map((a) => a.text.split('\n')[0]).join(' › ')} › `
            : '';
        console.log(`${hit.date}  ${checkbox}${pathPrefix}${hit.text.split('\n')[0]}`);
        console.log(`  ${hit.link}`);
      }
    });
  }
);

const todayExportCommand = addTodayCommonOptions(
  new Command('export')
    .description('Export Today notes as Markdown or JSON (full tree including folded subtrees)')
    .argument('[date]', 'Single date (YYYY-MM-DD, today, yesterday, tomorrow)')
    .option('--all-members', 'Export all workspace members')
    .option('--last <duration>', 'Relative date window, e.g. 7d, 30d')
    .option('--from <date>', 'Start date')
    .option('--to <date>', 'End date')
    .option('--format <format>', 'Output format: md or json', 'md')
    .option('-o, --output <path>', 'Write exported pages into a directory (or single file)'),
  { jsonDesc: 'Shortcut for --format json' }
).action(
  async (
    dateArg: string | undefined,
    options: TodayCommonOptions & {
      allMembers?: boolean;
      last?: string;
      from?: string;
      to?: string;
      format?: string;
      output?: string;
    }
  ) => {
    await runOneShotCommand('today-export', options, async () => {
      const format = options.json ? 'json' : (options.format?.trim().toLowerCase() ?? 'md');
      if (format !== 'md' && format !== 'json') {
        throw new Error(`Invalid --format "${options.format}". Use "md" or "json".`);
      }

      const { pages, timeZone, workspace } = await runWithTodayContext(
        'today-export',
        options,
        async (ctx) => {
          const collected = await collectTodayExportPages(ctx, {
            date: dateArg,
            last: options.last,
            from: options.from,
            to: options.to,
            member: options.member,
            allMembers: options.allMembers,
            timeZone: options.tz,
          });
          return { ...collected, workspace: ctx.workspace };
        }
      );

      const isEncrypted = workspace.contentMode === 'e2ee';
      if (options.output) {
        const resolvedOut = path.resolve(options.output);
        if (isEncrypted) {
          console.error(
            `Warning: Exporting plaintext notes from encrypted workspace "${workspace.name}" to ${resolvedOut} (mode 0600).`
          );
        }
        if (pages.length === 1 && (resolvedOut.endsWith('.md') || resolvedOut.endsWith('.json'))) {
          await writeTodayExportFile({
            filePath: resolvedOut,
            content: serializeTodayExportPage(pages[0]!, format),
            encrypted: isEncrypted,
          });
          console.error(`Exported 1 page to ${resolvedOut}`);
          return;
        }
        const written = await writeTodayExportToDirectory({
          pages,
          workspaceId: workspace.id,
          outputDir: resolvedOut,
          format,
          encrypted: isEncrypted,
        });
        console.error(`Exported ${written.pageCount} Today page(s) to ${resolvedOut}`);
        return;
      }

      if (format === 'json') {
        printJson({ ok: true, workspaceId: workspace.id, timeZone, pages });
        return;
      }
      if (pages.length === 0) return;
      process.stdout.write(pages.map((page) => page.markdown).join('\n'));
    });
  }
);

const todayOpenCommand = addTodayCommonOptions(
  new Command('open')
    .description('Open Today in the Lody desktop app (or print the deep link)')
    .argument('[date]', 'Date (YYYY-MM-DD, today, yesterday, tomorrow)')
    .option('--node <ref>', 'Focus on one node (TreeID or full lody://today/... link)')
    .option('--print', 'Print the canonical lody://today/... link without launching the app'),
  { offlineDesc: 'Resolve workspace from local cache' }
).action(
  async (
    dateArg: string | undefined,
    options: TodayCommonOptions & { node?: string; print?: boolean }
  ) => {
    await runOneShotCommand('today-open', options, async () => {
      const auth = getAuthContextOrThrow('today-open');
      const workspace = await resolveWorkspaceOrThrow(auth, options.workspace, {
        offline: options.offline,
      });
      const { date: defaultDate, timeZone } = resolveTodayDateInput(dateArg, {
        timeZone: options.tz,
      });
      let userId = options.member?.trim() || auth.userId;
      let date = defaultDate;
      let focus: TodayFocus | undefined;

      if (options.node) {
        const resolved = resolveTodayTargetRef(options.node, {
          workspaceId: workspace.id,
          userId,
          date,
        });
        userId = resolved.userId;
        date = resolved.date;
        focus = resolved.nodeId;
      }

      const canonicalLink = buildTodayLink(workspace.id, userId, date, focus);
      const launchLink = buildOpenTodayDeepLink({
        workspaceId: workspace.id,
        userId,
        date,
        focus,
      });

      if (!options.print) {
        openBrowser(launchLink);
      }
      if (options.json) {
        printJson({
          ok: true,
          workspaceId: workspace.id,
          userId,
          date,
          timeZone,
          ...(focus ? { focus } : {}),
          link: canonicalLink,
          launched: !options.print,
        });
        return;
      }
      console.log(canonicalLink);
    });
  }
);

const todayAddCommand = addTodayCommonOptions(
  new Command('add')
    .description(
      'Add one node (default, preserving newlines) or an indented Markdown outline (--outline)'
    )
    .argument('[text]', 'Node text, or - to read from stdin')
    .option('--date <date>', 'Target date (default: today)')
    .option('--under <ref>', 'Parent node reference (TreeID or lody://today/... link)')
    .option('--top', 'Insert as first sibling')
    .option('--before <ref>', 'Insert immediately before anchor node')
    .option('--after <ref>', 'Insert immediately after anchor node')
    .option('--todo', 'Mark created root node(s) as open to-do')
    .option('--outline', 'Parse indented Markdown bullets into a subtree'),
  { offlineDesc: 'Write to local cache without syncing remotely' }
).action(
  async (
    textArg: string | undefined,
    options: TodayCommonOptions & {
      date?: string;
      under?: string;
      top?: boolean;
      before?: string;
      after?: string;
      todo?: boolean;
      outline?: boolean;
    }
  ) => {
    await runOneShotCommand('today-add', options, async () => {
      const text = await resolveTextArg(textArg);
      const result = await runWithTodayContext('today-add', options, (ctx) =>
        addToTodayPage(ctx, {
          text,
          date: options.date,
          member: options.member,
          under: options.under,
          top: options.top,
          before: options.before,
          after: options.after,
          todo: options.todo,
          outline: options.outline,
          timeZone: options.tz,
        })
      );
      if (options.json) {
        printJson({ ok: true, ...result });
        return;
      }
      for (const link of result.createdLinks) {
        console.log(link);
      }
      if (result.sync === 'pending') {
        console.error('Saved locally; remote sync pending.');
      }
    });
  }
);

const todayEditCommand = addTodayCommonOptions(
  new Command('edit')
    .description(
      'Replace one existing node text (preserves newlines, children, todo, and protects mentions)'
    )
    .argument('<ref>', 'Target node reference (TreeID or lody://today/... link)')
    .argument('[text]', 'Replacement text, or - to read from stdin')
    .option('--date <date>', 'Page date when <ref> is a bare TreeID')
    .option('--expect-text <text>', 'Fail if current node text differs from expected text')
    .option('--allow-drop-mentions', 'Allow removing existing mentions from the node'),
  {
    memberDesc: 'Page member when <ref> is a bare TreeID',
    offlineDesc: 'Write to local cache without syncing remotely',
  }
).action(
  async (
    ref: string,
    textArg: string | undefined,
    options: TodayCommonOptions & {
      date?: string;
      expectText?: string;
      allowDropMentions?: boolean;
    }
  ) => {
    await runOneShotCommand('today-edit', options, async () => {
      const text = await resolveTextArg(textArg);
      const result = await runWithTodayContext('today-edit', options, (ctx) =>
        editTodayNode(ctx, {
          ref,
          text,
          date: options.date,
          member: options.member,
          expectText: options.expectText,
          allowDropMentions: options.allowDropMentions,
          timeZone: options.tz,
        })
      );
      if (options.json) {
        printJson({ ok: true, ...result });
        return;
      }
      console.log(result.node.link);
      if (result.sync === 'pending') {
        console.error('Saved locally; remote sync pending.');
      }
    });
  }
);

const todayTodoCommand = addTodayCommonOptions(
  new Command('todo')
    .description('Toggle or set to-do state (open | done | clear) for one or more nodes')
    .argument('<refs...>', 'One or more node references (TreeID or lody://today/... link)')
    .option('--date <date>', 'Page date when refs are bare TreeIDs')
    .option('--done', 'Mark nodes as done')
    .option('--open', 'Mark nodes as open to-do')
    .option('--clear', 'Remove to-do checkbox from nodes'),
  {
    memberDesc: 'Page member when refs are bare TreeIDs',
    offlineDesc: 'Write to local cache without syncing remotely',
  }
).action(
  async (
    refs: string[],
    options: TodayCommonOptions & {
      date?: string;
      done?: boolean;
      open?: boolean;
      clear?: boolean;
    }
  ) => {
    await runOneShotCommand('today-todo', options, async () => {
      const chosen = [options.done, options.open, options.clear].filter(Boolean).length;
      if (chosen > 1) {
        throw new Error('Pass at most one of --done, --open, or --clear.');
      }
      const mode = options.done
        ? 'done'
        : options.open
          ? 'open'
          : options.clear
            ? 'clear'
            : 'toggle';
      const result = await runWithTodayContext('today-todo', options, (ctx) =>
        updateTodayTodos(ctx, {
          refs,
          mode,
          date: options.date,
          member: options.member,
          timeZone: options.tz,
        })
      );
      if (options.json) {
        printJson({ ok: true, ...result });
        return;
      }
      for (const node of result.updated) {
        console.log(`${node.todo ?? 'plain'}  ${node.link}`);
      }
    });
  }
);

const todayMoveCommand = addTodayCommonOptions(
  new Command('move')
    .description('Move one or more nodes within the same Today page (preserves TreeIDs)')
    .argument('<refs...>', 'One or more node references on the same page')
    .option('--date <date>', 'Page date when refs are bare TreeIDs')
    .option('--under <ref|root>', 'Target parent node reference or "root"')
    .option('--before <ref>', 'Place before sibling node')
    .option('--after <ref>', 'Place after sibling node'),
  {
    memberDesc: 'Page member when refs are bare TreeIDs',
    offlineDesc: 'Write to local cache without syncing remotely',
  }
).action(
  async (
    refs: string[],
    options: TodayCommonOptions & {
      date?: string;
      under?: string;
      before?: string;
      after?: string;
    }
  ) => {
    await runOneShotCommand('today-move', options, async () => {
      const result = await runWithTodayContext('today-move', options, (ctx) =>
        moveTodayNodes(ctx, {
          refs,
          under: options.under,
          before: options.before,
          after: options.after,
          date: options.date,
          member: options.member,
          timeZone: options.tz,
        })
      );
      if (options.json) {
        printJson({ ok: true, ...result });
        return;
      }
      for (const link of result.movedLinks) {
        console.log(link);
      }
    });
  }
);

const todayRmCommand = addTodayCommonOptions(
  new Command('rm')
    .description('Delete one or more nodes (requires -r for non-empty subtrees)')
    .argument('<refs...>', 'One or more node references')
    .option('--date <date>', 'Page date when refs are bare TreeIDs')
    .option('-r, --recursive', 'Allow deleting nodes that have children'),
  {
    memberDesc: 'Page member when refs are bare TreeIDs',
    offlineDesc: 'Write to local cache without syncing remotely',
  }
).action(
  async (refs: string[], options: TodayCommonOptions & { date?: string; recursive?: boolean }) => {
    await runOneShotCommand('today-rm', options, async () => {
      const result = await runWithTodayContext('today-rm', options, (ctx) =>
        removeTodayNodes(ctx, {
          refs,
          recursive: options.recursive,
          date: options.date,
          member: options.member,
          timeZone: options.tz,
        })
      );
      if (options.json) {
        printJson({ ok: true, ...result });
        return;
      }
      console.log(`Removed ${result.removedLinks.length} node(s).`);
    });
  }
);

export const todayCommand = addTodayCommonOptions(
  new Command('today')
    .description('Read, search, export, and edit Today outline notes')
    .enablePositionalOptions()
    .addCommand(todayListCommand)
    .addCommand(todaySearchCommand)
    .addCommand(todayExportCommand)
    .addCommand(todayOpenCommand)
    .addCommand(todayAddCommand)
    .addCommand(todayEditCommand)
    .addCommand(todayTodoCommand)
    .addCommand(todayMoveCommand)
    .addCommand(todayRmCommand)
    .argument('[date]', 'Date to read (default: today)')
    .option('--under <ref>', 'Focus on one node subtree (TreeID or lody://today/... link)')
    .option('--depth <count>', 'Maximum outline depth to print (default: 3)', (v) =>
      parsePositiveIntOption(v, '--depth')
    )
    .option('--limit <count>', 'Maximum nodes to print (default: 200)', (v) =>
      parsePositiveIntOption(v, '--limit')
    )
    .option('--all', 'Print all nodes without depth or node limit')
).action(
  async (
    dateArg: string | undefined,
    options: TodayCommonOptions & {
      under?: string;
      depth?: number;
      limit?: number;
      all?: boolean;
    }
  ) => {
    await runOneShotCommand('today', options, async () => {
      const result = await runWithTodayContext('today', options, (ctx) =>
        readTodayPage(ctx, {
          date: dateArg,
          member: options.member,
          under: options.under,
          depth: options.depth,
          limit: options.limit,
          all: options.all,
          timeZone: options.tz,
        })
      );
      if (options.json) {
        printJson({ ok: true, ...result });
        return;
      }
      if (!result.exists || result.nodes.length === 0) {
        console.log(`No notes for ${result.date} (${result.timeZone}).`);
        return;
      }
      console.log(`# ${result.date} (${result.userId}, ${result.timeZone})`);
      for (const node of result.nodes) {
        console.log(renderHumanNodeLine(node));
      }
      if (result.truncated) {
        console.error(
          `Showing ${result.returnedNodes} of ${result.totalNodes} nodes. Pass --all or --under <ref> to drill down.`
        );
      }
    });
  }
);
