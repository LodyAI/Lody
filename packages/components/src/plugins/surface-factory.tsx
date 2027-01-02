import { useContext, useSyncExternalStore } from 'react';
import * as stylex from '@stylexjs/stylex';
import { usePluginNavigation } from './routed-navigation';
import { settingsFields } from './settings-fields';
import { useWorkspaceClientPlugins, WorkspaceClientPluginsContext } from './client-host-provider';
import { pluginUi } from './plugin-ui';
import { clientDiagnostics } from './client-diagnostics';
import { composerContributions } from './composer-contributions';
import { registerComposerTransform } from './composer-before-send';
import { AttachmentAction } from './attachment-action';
import type { ComposerActionProps, LodyClient, WorkspaceRef } from '@lody/plugin-sdk/client';
import { lodyCommands } from '@lody/plugin-sdk';
import { isNativeAppShell } from '../lib/native-platform';
import { SidebarHoverCard } from '../components/session-info-hover-card';
import { NavButton } from '../components/loro-sidebar';
import { useIsMobile, useIsCompactDesktop } from '../hooks/use-mobile';
import { getIpcServices } from '../lib/electron-ipc-client';
import { scopedSlots, PluginRowDecorations } from './shell-surfaces';
import type { SurfaceFactory } from './workspace-plugin-registry';
import { activatePluginTheme } from './appearance';
import { surfaceSourceKey } from './identity';
import {
  createTranscriptSurfaces,
  PluginExecuteContext,
  type HostTranscriptBindings,
} from './transcript-surfaces';
const styles = stylex.create({
  indentedRow: (paddingInlineStart: string) => ({
    boxSizing: 'border-box',
    paddingInlineStart,
  }),
});
const unavailable = (): never => {
  throw Error('Plugin operation unavailable on this host');
};
const noSubscribe = () => () => {};
const zero = () => 0;
export const createProductionSurfaces: SurfaceFactory = (entry, signal, hooks, assets) => {
  const contributions = composerContributions(entry.workspaceId, entry.pluginId, signal);
  const source = surfaceSourceKey(entry);
  const workspace = { workspaceId: entry.workspaceId } as WorkspaceRef;

  const bindings: HostTranscriptBindings = {
    ...hooks,
    ...(hooks.appendToDraft ? { appendToDraft: hooks.appendToDraft } : {}),
    ...(hooks.useExecute ? { useExecute: hooks.useExecute } : {}),
    ...settingsFields(entry, signal, hooks.resolveMachineConfig ?? hooks.resolveMachine),
    SidebarRow: ({ icon, label, trailing, onClick, active, selected }) => (
      <NavButton
        isMobile={useIsMobile()}
        active={Boolean(active ?? selected)}
        onClick={onClick}
        icon={icon}
        label={label}
        action={trailing}
      />
    ),
    SessionRow: ({ session, selected = false, indent, leading, onClick }) => {
      const row = (
        <SidebarHoverCard
          content={
            <PluginRowDecorations
              kind="hover"
              workspace={workspace}
              session={session}
              active={selected}
            />
          }
        >
          <NavButton
            isMobile={useIsMobile()}
            active={selected}
            onClick={onClick}
            icon={leading}
            label={session.title}
            action={
              <PluginRowDecorations
                kind="trailing"
                workspace={workspace}
                session={session}
                active={selected}
              />
            }
          />
        </SidebarHoverCard>
      );
      return indent ? (
        <div {...stylex.props(styles.indentedRow(`${indent * 12}px`))}>{row}</div>
      ) : (
        row
      );
    },
    useUnstableLodySnapshot: hooks.useUnstableLodySnapshot,
    usePluginConfig: (project) => {
      const featureOwner = useWorkspaceClientPlugins();
      const contextOwner = useContext(WorkspaceClientPluginsContext);
      const owner = featureOwner ?? contextOwner;
      useSyncExternalStore(
        owner?.subscribe ?? noSubscribe,
        owner?.snapshot ?? zero,
        owner?.snapshot ?? zero
      );
      const currentEntry = owner?.findInstallation(entry.sourceKey, entry.pluginId) ?? entry;
      if (
        project &&
        (project.workspaceId !== currentEntry.workspaceId ||
          (!currentEntry.readProject && project.machineId !== currentEntry.dev.machineId))
      )
        throw Error('Invalid project configuration target');
      return {
        values: Object.fromEntries(
          Object.entries(currentEntry.dev.manifest.config ?? {})
            .filter(
              ([, f]) =>
                f.type !== 'secret' && f.scope !== 'machine' && (f.scope !== 'project' || !!project)
            )
            .map(([k, f]) => [
              k,
              (f.scope === 'project'
                ? (currentEntry.readProject?.(project!.machineId, project!.projectId) ??
                    currentEntry.projectValues?.[project!.projectId])?.[k]
                : currentEntry.sourceKey === 'workspace'
                  ? currentEntry.clientPreferences?.[k]
                  : (currentEntry.clientPreferences?.[k] ??
                    currentEntry.inspection?.preferences[k])) ??
                ('default' in f ? f.default : undefined),
            ])
        ) as never,
        set: async (k, v) => {
          signal.throwIfAborted();
          const liveEntry = owner?.findInstallation(entry.sourceKey, entry.pluginId) ?? entry;
          const key = String(k);
          const field = Object.hasOwn(liveEntry.dev.manifest.config ?? {}, key)
            ? liveEntry.dev.manifest.config?.[key]
            : undefined;
          if (typeof k !== 'string' || !field) {
            return unavailable();
          }
          const clearing = v === null;
          if (clearing && field.required && !('default' in field && field.default !== undefined)) {
            throw Error(`Required configuration cannot be cleared: ${key}`);
          }
          if (field.scope === 'project') {
            if (!project) throw Error('Project configuration target required');
            if (!liveEntry.configureProject) throw Error('Project configuration unavailable');
            await liveEntry.configureProject(project.machineId, project.projectId, {
              [key]: (clearing ? null : v) as string | number | boolean | null,
            });
            return;
          }
          if (liveEntry.configureClient) {
            if (field.type === 'secret' || field.scope === 'machine') return unavailable();
            await liveEntry.configureClient({
              [key]: (clearing ? null : v) as string | number | boolean | null,
            });
            return;
          }
          if (!liveEntry.control || field.type === 'secret' || field.scope === 'machine')
            return unavailable();
          const nextInspection = await liveEntry.control('configure', {
            [key]: (clearing ? null : v) as string | number | boolean | null,
          });
          owner?.applyMachineInspection(liveEntry.sourceKey, liveEntry.pluginId, nextInspection);
        },
      };
    },
    useHostCapabilities() {
      const mobileLayout = useIsMobile();
      const compactDesktop = useIsCompactDesktop();
      return {
        platform: getIpcServices() ? 'desktop' : isNativeAppShell() ? 'mobile' : 'web',
        formFactor: mobileLayout || compactDesktop ? 'compact' : 'wide',
        containers: {
          sidebarViews: !isNativeAppShell(),
          screens: true,
          sessionPanels: true,
          projectPages: true,
        },
      };
    },
    useLody() {
      const nav = hooks.useNavigation();
      const route = usePluginNavigation();
      const contextExecute = useContext(PluginExecuteContext);
      const execute: LodyClient['execute'] =
        contextExecute ?? (() => Promise.reject(Error('Plugin operation unavailable on this host')));
      return {
        settings: {
          open(target) {
            signal.throwIfAborted();
            const [plugin, page] = target?.includes(':')
              ? target.split(':')
              : [entry.pluginId, target];
            if (!plugin || (target && !page)) throw Error('Invalid settings target');
            nav.openSettings(plugin, page);
          },
        },
        ui: pluginUi(entry.dev.manifest.title, signal),
        storage: hooks.storage,
        read: hooks.read,
        execute,
        assets,
        unstable: hooks.unstable,
        sessions: {
          open: nav.openSession,
          create: (target, r) => execute(target, lodyCommands.sessionCreate, r),
          send: (session, input) => execute(session, lodyCommands.sessionSend, input),
          respondInteraction: (session, input) =>
            execute(session, lodyCommands.sessionRespondInteraction, input),
          requestStop: (session) => execute(session, lodyCommands.sessionStop),
          requestArchive: (session) => execute(session, lodyCommands.sessionArchive),
        },
        drafts: { open: nav.openDraft, append: nav.appendDraft },
        panels: {
          openSession: (session, id, params) => {
            signal.throwIfAborted();
            if (session.workspaceId !== entry.workspaceId) unavailable();
            if (entry.sourceKey !== 'workspace') hooks.resolveMachine(session.machineId);
            route(entry.pluginId, id, 'panel', params, session);
          },
        },
        screens: {
          setParams(next, options) {
            signal.throwIfAborted();
            route.setParams(entry.pluginId, next, options?.replace);
          },
          open: (w, id, params) => {
            signal.throwIfAborted();
            if (w.workspaceId !== entry.workspaceId) unavailable();
            route(entry.pluginId, id, 'screen', params);
          },
        },
        pages: {
          openProject: (project, id, params) => {
            signal.throwIfAborted();
            if (project.workspaceId !== entry.workspaceId) unavailable();
            if (entry.sourceKey !== 'workspace') hooks.resolveMachine(project.machineId);
            route(entry.pluginId, id, 'project', params, project);
          },
        },
        themes: {
          activate: (id) => {
            signal.throwIfAborted();
            activatePluginTheme(entry, id);
          },
        },
      };
    },
  };
  const add = scopedSlots(
    entry.workspaceId,
    source,
    bindings,
    signal,
    entry.sourceKey === 'workspace' ? undefined : entry.dev.machineId,
    (stack) => clientDiagnostics.report(entry, 'surface_render_crashed', stack),
    entry.pluginId,
    entry.dev.manifest.version
  );
  const transcript = createTranscriptSurfaces(entry, signal, bindings);
  return {
    mutate: hooks.mutate,
    ...transcript,
    messages: {
      ...transcript.messages,
      actions: { add: (s) => add('messageAction', s.id, s.Component) },
    },
    statusBar: {
      items: {
        add: (s) =>
          isNativeAppShell()
            ? clientDiagnostics.report(
                entry,
                'capability_unavailable_on_platform',
                'statusBar.items:' + s.id
              )
            : add('statusItem', s.id, s.Component),
      },
    },
    sidebar: {
      headerItems: { add: (s) => add('header', s.id, s.Component) },
      footerItems: { add: (s) => add('footer', s.id, s.Component) },
      views: {
        add: (s) =>
          isNativeAppShell()
            ? clientDiagnostics.report(
                entry,
                'capability_unavailable_on_platform',
                `sidebar.views:${s.id}`
              )
            : add('view', s.id, s.Component, s.title),
      },
      sessionRow: {
        decorate: (s) => {
          if (s.trailing) add('trailing', s.id, s.trailing);
          if (s.hoverCard) add('hover', s.id, s.hoverCard);
        },
      },
    },
    files: {
      registerEditor({ extensions, Component, icon }) {
        const iconUrl = icon ? assets.url(icon) : undefined;
        for (const extension of extensions) {
          add('fileEditor', extension.toLowerCase(), Component, undefined, undefined, iconUrl);
        }
      },
    },
    screens: {
      add: (s) =>
        add(
          'screen',
          s.id,
          s.Component,
          s.title,
          s.nav === 'sidebar' ? (s.order ?? 0) : undefined,
          typeof s.icon === 'string' ? assets.url(s.icon) : undefined,
          {
            inSidebar: s.nav === 'sidebar',
            IconComponent: typeof s.icon !== 'string' ? s.icon : undefined,
            TrailingComponent: s.trailing,
          }
        ),
    },
    project: { pages: { add: (s) => add('project', s.id, s.Component, s.title) } },
    session: {
      headerActions: { add: (s) => add('sessionHeader', s.id, s.Component) },
      panels: { add: (s) => add('panel', s.id, s.Component, s.title) },
    },
    settings: {
      pages: {
        add: (s) => {
          if (s.binding === 'project') add('projectSettings', s.id, s.Component, s.title);
          else if (s.binding === 'workspace') add('workspaceSettings', s.id, s.Component, s.title);
          else if (s.binding === 'machine') add('settings', s.id, s.Component, s.title);
          else throw Error('Unknown plugin settings binding');
        },
      },
    },
    commands: contributions.commands,
    composer: {
      slashCommands: contributions.slashCommands,
      beforeSend: (handler, options) =>
        registerComposerTransform(entry.workspaceId, signal, handler, {
          pluginId: entry.pluginId,
          priority: options?.priority,
        }),
      inlineAttachments: contributions.inlineAttachments,
      actions: { add: (s) => add('action', s.id, s.Component, s.title) },
      attachments: {
        add: (source, options) =>
          add('attachment', source.id, (props: ComposerActionProps) => (
            <AttachmentAction
              {...props}
              signal={signal}
              source={source}
              port={hooks.port}
              renderItem={options?.renderItem}
            />
          )),
      },
    },
  };
};
