import { assistantSource, activityEdits } from '../lib/assistant-item-index';
import { displayRevision, type MessageContent } from '@lody/shared';
import type { SessionRef, ObservedToolCall } from '@lody/plugin-sdk';
import { PlatformContext } from '@lody/platform/react';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { useOptionalAuthenticatedConvex } from '../hooks/use-authenticated-convex';
import { clientDiagnostics } from './client-diagnostics';
import {
  transcriptBlockSurfaceKey,
  transcriptToolCallKey,
  transcriptToolSurfaceKey,
} from './identity';
import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { space } from '@lody/ui/tokens/scales.stylex';
import {
  ClientHostProvider,
  type ClientHostBindings,
  type ClientPluginRegistry,
  type DraftItem,
  type LodyClient,
  type MessageBlockRenderProps,
  type MatchedToolRenderProps,
} from '@lody/plugin-sdk/client';
import type { SurfaceFactory } from './workspace-plugin-registry';
import { SurfaceErrorBoundary } from './surface-error-boundary';

export type HostTranscriptBindings = ClientHostBindings & {
  readonly appendToDraft?: (session: SessionRef, item: DraftItem) => void;
  readonly useExecute?: () => LodyClient['execute'];
};

export const PluginExecuteContext = createContext<LodyClient['execute'] | null>(null);

function PluginExecuteBridge({
  useExecute,
  children,
}: {
  useExecute: () => LodyClient['execute'];
  children: ReactNode;
}) {
  const execute = useExecute();
  return <PluginExecuteContext.Provider value={execute}>{children}</PluginExecuteContext.Provider>;
}

export function MountedPluginHostProvider({
  bindings,
  children,
}: {
  bindings: HostTranscriptBindings;
  children: ReactNode;
}) {
  const hasPlatform = useContext(PlatformContext) !== null;
  const hasAuthConvex = useOptionalAuthenticatedConvex() !== null;
  const content =
    hasPlatform && hasAuthConvex && bindings.useExecute ? (
      <PluginExecuteBridge useExecute={bindings.useExecute}>{children}</PluginExecuteBridge>
    ) : (
      <PluginExecuteContext.Provider value={null}>{children}</PluginExecuteContext.Provider>
    );
  return <ClientHostProvider value={bindings}>{content}</ClientHostProvider>;
}

type Scope = Parameters<SurfaceFactory>[0];
type BlockSlot = {
  entry: Scope;
  id: string;
  priority: number;
  bindings: HostTranscriptBindings;
  kind: 'block';
  spec: Parameters<ClientPluginRegistry['messages']['renderBlock']>[0];
};
type ToolSlot = {
  entry: Scope;
  id: string;
  priority: number;
  bindings: HostTranscriptBindings;
} & (
  | { kind: 'match'; spec: Parameters<ClientPluginRegistry['tools']['matchRender']>[0] }
  | { kind: 'own'; render: (props: MatchedToolRenderProps) => ReactNode }
);
type Slot = BlockSlot | ToolSlot;

const EMPTY_BLOCKS: readonly BlockSlot[] = Object.freeze([]);
const EMPTY_TOOLS: readonly ToolSlot[] = Object.freeze([]);
const noUnsubscribe = () => {};

function compareSlots(a: { priority: number; entry: Scope; id: string }, b: typeof a): number {
  return (
    b.priority - a.priority ||
    (a.entry.pluginId < b.entry.pluginId
      ? -1
      : a.entry.pluginId > b.entry.pluginId
        ? 1
        : a.id < b.id
          ? -1
          : a.id > b.id
            ? 1
            : 0)
  );
}

export class TranscriptSurfaceRegistry {
  private blockSlots: readonly BlockSlot[] = EMPTY_BLOCKS;
  private toolSlots: readonly ToolSlot[] = EMPTY_TOOLS;
  private readonly blockListeners = new Set<() => void>();
  private readonly toolListeners = new Set<() => void>();
  private owner: object | null = null;

  bindOwner(owner: object): void {
    this.owner = owner;
  }

  hasOwner(): boolean {
    return this.owner !== null;
  }

  isEmpty(): boolean {
    return (
      this.blockSlots.length === 0 &&
      this.toolSlots.length === 0 &&
      this.blockListeners.size === 0 &&
      this.toolListeners.size === 0
    );
  }

  getBlocks(): readonly BlockSlot[] {
    return this.blockSlots;
  }

  getTools(): readonly ToolSlot[] {
    return this.toolSlots;
  }

  subscribeBlocks(listener: () => void, onEmpty?: () => void): () => void {
    this.blockListeners.add(listener);
    return () => {
      this.blockListeners.delete(listener);
      if (this.isEmpty()) onEmpty?.();
    };
  }

  subscribeTools(listener: () => void, onEmpty?: () => void): () => void {
    this.toolListeners.add(listener);
    return () => {
      this.toolListeners.delete(listener);
      if (this.isEmpty()) onEmpty?.();
    };
  }

  createSurfaces(
    entry: Scope,
    signal: AbortSignal,
    bindings: HostTranscriptBindings,
    onEmpty?: () => void
  ): {
    tools: ClientPluginRegistry['tools'];
    messages: Pick<ClientPluginRegistry['messages'], 'renderBlock'>;
  } {
    const ownedBlocks = new Set<BlockSlot>();
    const ownedTools = new Set<ToolSlot>();

    const addBlock = (slot: BlockSlot) => {
      signal.throwIfAborted();
      ownedBlocks.add(slot);
      this.blockSlots = Object.freeze([...this.blockSlots, slot].sort(compareSlots));
      this.blockListeners.forEach((fn) => fn());
    };

    const addTool = (slot: ToolSlot) => {
      signal.throwIfAborted();
      ownedTools.add(slot);
      this.toolSlots = Object.freeze([...this.toolSlots, slot].sort(compareSlots));
      this.toolListeners.forEach((fn) => fn());
    };

    signal.addEventListener(
      'abort',
      () => {
        const hadBlocks = ownedBlocks.size > 0;
        const hadTools = ownedTools.size > 0;
        if (hadBlocks) {
          const next = this.blockSlots.filter((s) => !ownedBlocks.has(s));
          this.blockSlots = next.length === 0 ? EMPTY_BLOCKS : Object.freeze(next);
          ownedBlocks.clear();
          this.blockListeners.forEach((fn) => fn());
        }
        if (hadTools) {
          const next = this.toolSlots.filter((s) => !ownedTools.has(s));
          this.toolSlots = next.length === 0 ? EMPTY_TOOLS : Object.freeze(next);
          ownedTools.clear();
          this.toolListeners.forEach((fn) => fn());
        }
        if ((hadBlocks || hadTools) && this.isEmpty()) onEmpty?.();
      },
      { once: true }
    );

    return {
      tools: {
        render(tool, C) {
          addTool({
            entry,
            bindings,
            id: tool.id,
            priority: Infinity,
            kind: 'own',
            render(p) {
              const input = tool.input.safeParse(p.call.rawInput);
              if (!input.success) {
                clientDiagnostics.report(entry, 'invalid_tool_input', tool.id);
                return null;
              }
              const props = { ...p, input: input.data, toolCallId: p.call.toolCallId };
              if (p.call.status === 'running') return <C {...props} status="running" />;
              if (p.call.status !== 'completed') return null;
              const output = tool.output.safeParse(p.call.rawOutput);
              if (!output.success) clientDiagnostics.report(entry, 'invalid_tool_output', tool.id);
              return p.call.status === 'completed' && output.success ? (
                <C {...props} status="completed" output={output.data} />
              ) : null;
            },
          });
        },
        matchRender(spec) {
          addTool({
            entry,
            bindings,
            kind: 'match',
            id: spec.id,
            priority: spec.priority ?? 0,
            spec,
          });
        },
      },
      messages: {
        renderBlock(spec) {
          addBlock({
            entry,
            bindings,
            kind: 'block',
            id: spec.id,
            priority: spec.priority ?? 0,
            spec,
          });
        },
      },
    };
  }

  dispose(): void {
    const hadBlocks = this.blockSlots.length > 0;
    const hadTools = this.toolSlots.length > 0;
    this.blockSlots = EMPTY_BLOCKS;
    this.toolSlots = EMPTY_TOOLS;
    this.owner = null;
    if (hadBlocks) this.blockListeners.forEach((fn) => fn());
    if (hadTools) this.toolListeners.forEach((fn) => fn());
    this.blockListeners.clear();
    this.toolListeners.clear();
  }
}

const registries = new Map<string, TranscriptSurfaceRegistry>();
const epochListeners = new Map<string, Set<() => void>>();

function notifyEpoch(workspaceId: string): void {
  epochListeners.get(workspaceId)?.forEach((fn) => fn());
}

function evictTranscriptIfIdle(workspaceId: string, registry: TranscriptSurfaceRegistry): void {
  if (!registry.hasOwner() && registry.isEmpty() && registries.get(workspaceId) === registry) {
    registries.delete(workspaceId);
  }
}

export function acquireWorkspaceTranscriptRegistry(
  workspaceId: string,
  owner: object
): TranscriptSurfaceRegistry {
  const existing = registries.get(workspaceId);
  if (existing && !existing.hasOwner()) {
    existing.bindOwner(owner);
    return existing;
  }
  const registry = new TranscriptSurfaceRegistry();
  registry.bindOwner(owner);
  registries.set(workspaceId, registry);
  notifyEpoch(workspaceId);
  return registry;
}

export function releaseWorkspaceTranscriptRegistry(
  workspaceId: string,
  registry: TranscriptSurfaceRegistry
): void {
  const wasCurrent = registries.get(workspaceId) === registry;
  if (wasCurrent) {
    registries.delete(workspaceId);
  }
  registry.dispose();
  if (wasCurrent) {
    notifyEpoch(workspaceId);
  }
}

export function getWorkspaceTranscriptRegistry(workspaceId: string): TranscriptSurfaceRegistry {
  let registry = registries.get(workspaceId);
  if (!registry) {
    registry = new TranscriptSurfaceRegistry();
    registries.set(workspaceId, registry);
  }
  return registry;
}

export function peekWorkspaceTranscriptRegistry(
  workspaceId: string
): TranscriptSurfaceRegistry | undefined {
  return registries.get(workspaceId);
}

function useTranscriptBlockSlots(workspaceId: string | undefined): readonly BlockSlot[] {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!workspaceId) return noUnsubscribe;
      const bind = (registry: TranscriptSurfaceRegistry) =>
        registry.subscribeBlocks(listener, () => evictTranscriptIfIdle(workspaceId, registry));
      let detach = bind(getWorkspaceTranscriptRegistry(workspaceId));
      const onEpoch = () => {
        detach();
        const current = registries.get(workspaceId);
        detach = current ? bind(current) : noUnsubscribe;
        listener();
      };
      let set = epochListeners.get(workspaceId);
      if (!set) {
        set = new Set();
        epochListeners.set(workspaceId, set);
      }
      set.add(onEpoch);
      return () => {
        detach();
        const currentSet = epochListeners.get(workspaceId);
        if (currentSet) {
          currentSet.delete(onEpoch);
          if (currentSet.size === 0) epochListeners.delete(workspaceId);
        }
      };
    },
    [workspaceId]
  );
  const read = useCallback(
    () => (workspaceId ? (registries.get(workspaceId)?.getBlocks() ?? EMPTY_BLOCKS) : EMPTY_BLOCKS),
    [workspaceId]
  );
  return useSyncExternalStore(subscribe, read, read);
}

function useTranscriptToolSlots(workspaceId: string | undefined): readonly ToolSlot[] {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!workspaceId) return noUnsubscribe;
      const bind = (registry: TranscriptSurfaceRegistry) =>
        registry.subscribeTools(listener, () => evictTranscriptIfIdle(workspaceId, registry));
      let detach = bind(getWorkspaceTranscriptRegistry(workspaceId));
      const onEpoch = () => {
        detach();
        const current = registries.get(workspaceId);
        detach = current ? bind(current) : noUnsubscribe;
        listener();
      };
      let set = epochListeners.get(workspaceId);
      if (!set) {
        set = new Set();
        epochListeners.set(workspaceId, set);
      }
      set.add(onEpoch);
      return () => {
        detach();
        const currentSet = epochListeners.get(workspaceId);
        if (currentSet) {
          currentSet.delete(onEpoch);
          if (currentSet.size === 0) epochListeners.delete(workspaceId);
        }
      };
    },
    [workspaceId]
  );
  const read = useCallback(
    () => (workspaceId ? (registries.get(workspaceId)?.getTools() ?? EMPTY_TOOLS) : EMPTY_TOOLS),
    [workspaceId]
  );
  return useSyncExternalStore(subscribe, read, read);
}

export function useTranscriptSlots(workspaceId?: string): readonly Slot[] {
  const blocks = useTranscriptBlockSlots(workspaceId);
  const tools = useTranscriptToolSlots(workspaceId);
  return useMemo(() => [...blocks, ...tools].sort(compareSlots), [blocks, tools]);
}

export function createTranscriptSurfaces(
  entry: Scope,
  signal: AbortSignal,
  bindings: HostTranscriptBindings
): {
  tools: ClientPluginRegistry['tools'];
  messages: Pick<ClientPluginRegistry['messages'], 'renderBlock'>;
} {
  const registry = getWorkspaceTranscriptRegistry(entry.workspaceId);
  return registry.createSurfaces(entry, signal, bindings, () =>
    evictTranscriptIfIdle(entry.workspaceId, registry)
  );
}

const transcriptStyles = stylex.create({
  toolbarRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[1],
    marginBottom: space[1],
  },
});

export function TranscriptSurface({
  slot,
  raw,
  label,
  children,
}: {
  slot: Slot;
  raw: ReactNode;
  label: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const [show, set] = useState(false);
  return (
    <>
      <div {...stylex.props(transcriptStyles.toolbarRow)}>
        <Button type="button" size="mini" variant="ghost" onClick={() => set(!show)}>
          {show ? t('plugins.transcript.viewRendered', 'View rendered') : label}
        </Button>
      </div>
      {show ? (
        raw
      ) : (
        <SurfaceErrorBoundary
          fallback={raw}
          onCrash={(stack) => clientDiagnostics.report(slot.entry, 'surface_render_crashed', stack)}
        >
          <MountedPluginHostProvider bindings={slot.bindings}>{children}</MountedPluginHostProvider>
        </SurfaceErrorBoundary>
      )}
    </>
  );
}

const markdownProcessor = unified().use(remarkParse);

export function fences(text: string) {
  if (!text.includes('```') && !text.includes('~~~')) return [];
  const parts: {
    start: number;
    end: number;
    code: string;
    language: string;
    meta?: string;
    open: boolean;
  }[] = [];
  const tree = markdownProcessor.parse(text);
  for (const node of tree.children) {
    if (node.type !== 'code') continue;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    const rawSlice = text.slice(start, end);
    const openerMatch = /^ {0,3}(`{3,}|~{3,})/.exec(rawSlice);
    if (!openerMatch) continue;
    const openerRun = openerMatch[1]!;
    const fenceChar = openerRun[0]!;
    const firstNewline = rawSlice.indexOf('\n');
    let closed = false;
    if (firstNewline !== -1) {
      const afterOpeningLine = rawSlice.slice(firstNewline + 1);
      const closePattern = new RegExp(
        `(?:^|\\n) {0,3}${fenceChar}{${openerRun.length},}[ \\t]*\\r?\\n?$`
      );
      closed = closePattern.test(afterOpeningLine);
    }
    parts.push({
      start,
      end,
      language: (node.lang ?? '').trim(),
      meta: node.meta?.trim() || undefined,
      code: node.value,
      open: !closed,
    });
  }
  return parts;
}

// Reuse only counts proven unchanged by the exact predecessor,
// and only scan as far as a block renderer actually needs.
const fencePrefixes = new WeakMap<readonly unknown[], number[]>();
export function fenceOrdinal(items: readonly MessageContent[], index: number): number {
  const source = assistantSource(items);
  let prefix = fencePrefixes.get(source);
  if (!prefix) {
    const revision = displayRevision(source);
    const previous = revision?.previous?.deref();
    const prior = previous && fencePrefixes.get(previous);
    const unchanged = activityEdits(source) ? source.length : (revision?.unchanged ?? 0);
    prefix = prior ? prior.slice(0, unchanged + 1) : [0];
    fencePrefixes.set(source, prefix);
  }
  for (let i = prefix.length - 1; i < index; i++) {
    const item = items[i];
    prefix.push(prefix[i]! + (item?.type === 'text' ? fences(item.text).length : 0));
  }
  return prefix[index]!;
}

type Target = { session: SessionRef; project?: MessageBlockRenderProps['project'] };
function LegacyBlockContent({
  slot,
  props,
}: {
  slot: BlockSlot;
  props: Omit<MessageBlockRenderProps, 'appendToDraft'>;
}) {
  const nav = slot.bindings.useLody().drafts;
  const C = slot.spec.Component;
  return <C {...props} appendToDraft={(item) => nav.append(props.session, item)} />;
}

function BlockContent({
  slot,
  props,
}: {
  slot: BlockSlot;
  props: Omit<MessageBlockRenderProps, 'appendToDraft'>;
}) {
  const append = slot.bindings.appendToDraft;
  if (!append) {
    return <LegacyBlockContent slot={slot} props={props} />;
  }
  const C = slot.spec.Component;
  return <C {...props} appendToDraft={(item) => append(props.session, item)} />;
}

export function TranscriptMarkdown({
  target,
  text,
  turnId,
  ordinal,
  streaming,
  render,
}: {
  target?: Target;
  text: string;
  turnId: string;
  ordinal: number | (() => number);
  streaming: boolean;
  render: (text: string, prose: boolean) => ReactNode;
}) {
  const { t } = useTranslation();
  const available = useTranscriptBlockSlots(target?.session.workspaceId);
  if (!target || !available.length) return render(text, true);
  let last = 0;
  const nodes: ReactNode[] = [];
  for (const [offset, f] of fences(text).entries()) {
    const slot = available.find((s) => s.spec.languages.includes(f.language));
    if (!slot) continue;
    const blockId = `${turnId}:block:${(typeof ordinal === 'function' ? ordinal() : ordinal) + offset}`;
    if (f.start > last)
      nodes.push(
        <Fragment key={'before:' + blockId}>{render(text.slice(last, f.start), true)}</Fragment>
      );
    last = f.end;
    nodes.push(
      <TranscriptSurface
        key={transcriptBlockSurfaceKey(
          target.session.sessionId,
          blockId,
          slot.entry.pluginId,
          slot.id,
          slot.entry.digest
        )}
        slot={slot}
        raw={<pre>{text.slice(f.start, f.end)}</pre>}
        label={t('plugins.transcript.viewRawMarkdown', 'View Raw Markdown')}
      >
        <BlockContent
          slot={slot}
          props={{
            ...target,
            turnId,
            blockId,
            code: f.code,
            language: f.language,
            meta: f.meta,
            streaming: streaming && f.open,
          }}
        />
      </TranscriptSurface>
    );
  }
  if (!nodes.length) return render(text, true);
  if (last < text.length)
    nodes.push(<Fragment key="tail">{render(text.slice(last), true)}</Fragment>);
  return nodes;
}

function LegacyToolContent({
  slot,
  target,
  call,
  showRaw,
  raw,
}: {
  slot: ToolSlot;
  target: Target;
  call: ObservedToolCall;
  showRaw: () => void;
  raw: ReactNode;
}) {
  const nav = slot.bindings.useLody().drafts;
  const props: MatchedToolRenderProps = {
    ...target,
    call,
    appendToDraft: (item) => nav.append(target.session, item),
    showRawOutput: showRaw,
  };
  if (slot.kind === 'own') return slot.render(props) ?? raw;
  if (slot.kind === 'match') {
    const C = slot.spec.Component;
    return <C {...props} />;
  }
  return raw;
}

function ToolContent({
  slot,
  target,
  call,
  showRaw,
  raw,
}: {
  slot: ToolSlot;
  target: Target;
  call: ObservedToolCall;
  showRaw: () => void;
  raw: ReactNode;
}) {
  const append = slot.bindings.appendToDraft;
  if (!append) {
    return (
      <LegacyToolContent slot={slot} target={target} call={call} showRaw={showRaw} raw={raw} />
    );
  }
  const props: MatchedToolRenderProps = {
    ...target,
    call,
    appendToDraft: (item) => append(target.session, item),
    showRawOutput: showRaw,
  };
  if (slot.kind === 'own') return slot.render(props) ?? raw;
  if (slot.kind === 'match') {
    const C = slot.spec.Component;
    return <C {...props} />;
  }
  return raw;
}

export function TranscriptTool({
  target,
  call,
  raw,
}: {
  target?: Target;
  call: ObservedToolCall;
  raw: ReactNode;
}) {
  const { t } = useTranslation();
  const slots = useTranscriptToolSlots(target?.session.workspaceId);
  const [rawKey, setRaw] = useState('');
  const matches = slots.filter((s) => {
    if (!target) return false;
    if (
      s.kind === 'own' &&
      s.entry.sourceKey !== 'workspace' &&
      s.entry.dev.machineId !== target.session.machineId
    )
      return false;
    if (s.kind === 'own') return call.toolName === `plugin__${s.entry.pluginId}__${s.id}`;
    if (s.kind !== 'match') return false;
    const m = s.spec.match;
    try {
      return (
        (!m.toolNames || m.toolNames.includes(call.toolName)) &&
        (!m.mcpServer || m.mcpServer === call.mcpServer) &&
        (!m.acpKinds || m.acpKinds.includes(call.acpKind)) &&
        (!m.commandPattern ||
          (m.commandPattern.length <= 256 &&
            /^\(?[\w ^$.|/-]+\)?$/.test(m.commandPattern) &&
            new RegExp(m.commandPattern).test(call.command?.slice(0, 8192) ?? ''))) &&
        (!m.when || m.when(call))
      );
    } catch {
      return false;
    }
  });
  const replacements = matches.filter((s) => s.kind !== 'match' || s.spec.mode !== 'enhance');
  const enhancements = matches.filter((s) => s.kind === 'match' && s.spec.mode === 'enhance');
  const slot = replacements[0];
  useEffect(() => {
    if (!slot) return;
    for (const loser of replacements.slice(1)) {
      clientDiagnostics.report(
        loser.entry,
        'matcher_shadowed',
        `${loser.id}: ${slot.entry.pluginId}:${slot.id} priority ${slot.priority}`
      );
    }
  }, [replacements, slot]);
  if (!target || !matches.length) return raw;
  const key = transcriptToolCallKey(
    target.session.workspaceId,
    target.session.sessionId,
    call.toolCallId
  );
  if (rawKey === key)
    return (
      <>
        <div {...stylex.props(transcriptStyles.toolbarRow)}>
          <Button type="button" size="mini" variant="ghost" onClick={() => setRaw('')}>
            {t('plugins.transcript.viewRendered', 'View rendered')}
          </Button>
        </div>
        {raw}
      </>
    );
  const content = (item: ToolSlot, fallback: ReactNode) => (
    <SurfaceErrorBoundary
      key={transcriptToolSurfaceKey(
        key,
        item.entry.sourceKey,
        item.entry.pluginId,
        item.id,
        item.entry.digest
      )}
      fallback={fallback}
      onCrash={(stack) => clientDiagnostics.report(item.entry, 'surface_render_crashed', stack)}
    >
      <MountedPluginHostProvider bindings={item.bindings}>
        <ToolContent
          slot={item}
          target={target}
          call={call}
          raw={fallback}
          showRaw={() => setRaw(key)}
        />
      </MountedPluginHostProvider>
    </SurfaceErrorBoundary>
  );
  return (
    <>
      <div {...stylex.props(transcriptStyles.toolbarRow)}>
        <Button type="button" size="mini" variant="ghost" onClick={() => setRaw(key)}>
          {t('plugins.transcript.viewRawOutput', 'View Raw Output')}
        </Button>
      </div>
      {slot ? content(slot, raw) : raw}
      {enhancements.map((item) => content(item, null))}
    </>
  );
}
