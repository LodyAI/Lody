/**
 * Renders a committed ```genui fence as a live surface. The surface's state
 * survives remounts under `surfaceId` (or the fence's code): virtualized rows
 * that scroll away and back keep the user's in-progress input, matching the
 * host-owned state the runtime promises.
 *
 * Evaluation is per-render over a versioned state store: every committed
 * write bumps the version, `useSyncExternalStore` re-renders, and every
 * expression re-evaluates against the latest scope — no dependency tracking.
 */
import * as stylex from '@stylexjs/stylex';
import {
  callValue,
  compileSurface,
  compileSurfacePartial,
  createSurface,
  evaluate,
  GenuiError,
  isEvaluatedElement,
  isInterpretedFunction,
  SurfaceState,
  surfaceScope,
  type GenuiDiagnostic,
  type Surface,
  type UiNode,
  type UiValue,
} from '@lody/genui';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { CircleAlert } from 'lucide-react';
import {
  Fragment,
  isValidElement,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { connectorCardCopy } from './connector-card-copy';
import { GenuiCapabilitiesContext } from './genui-capabilities-context';
import { GENUI_CATALOG } from './genui-catalog.js';
import { GenuiDiagnosticsContext } from './genui-diagnostics-context';
import { GenuiStateContext } from './genui-state-context';

export const DEFAULT_MAX_GENUI_SURFACE_STATES = 256;

export interface GenuiSurfaceStateStore {
  /** Return (or create) the SurfaceState for `key` and refresh its LRU recency. */
  get(key: string): SurfaceState;
  /** Pin `key` while mounted; returns an idempotent release callback for unmount. */
  retain(key: string): () => void;
  has(key: string): boolean;
  readonly size: number;
  clear(): void;
}

/**
 * Bounded LRU store for host-owned `SurfaceState` instances.
 *
 * Mounted surfaces are ref-counted and never evicted while active; once
 * unmounted (e.g. a virtualized row scrolling out or a session closing), their
 * state remains cached up to `maxEntries` so scrolling back preserves user
 * input without growing memory unboundedly across the app's lifetime.
 */
export function createGenuiSurfaceStateStore(
  options: { maxEntries?: number } = {}
): GenuiSurfaceStateStore {
  const maxEntries = Math.max(
    0,
    Math.floor(options.maxEntries ?? DEFAULT_MAX_GENUI_SURFACE_STATES)
  );
  const entries = new Map<string, SurfaceState>();
  const mountedCounts = new Map<string, number>();

  const touch = (key: string, state: SurfaceState) => {
    entries.delete(key);
    entries.set(key, state);
  };

  const evict = (protectedKey?: string) => {
    if (entries.size <= maxEntries) return;
    for (const candidate of entries.keys()) {
      if (entries.size <= maxEntries) break;
      if (candidate === protectedKey) continue;
      if ((mountedCounts.get(candidate) ?? 0) > 0) continue;
      entries.delete(candidate);
    }
  };

  return {
    get(key) {
      const existing = entries.get(key);
      if (existing) {
        touch(key, existing);
        return existing;
      }
      const state = new SurfaceState(key);
      entries.set(key, state);
      evict(key);
      return state;
    },
    retain(key) {
      mountedCounts.set(key, (mountedCounts.get(key) ?? 0) + 1);
      const existing = entries.get(key);
      if (existing) touch(key, existing);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const next = (mountedCounts.get(key) ?? 1) - 1;
        if (next <= 0) {
          mountedCounts.delete(key);
          evict();
        } else {
          mountedCounts.set(key, next);
        }
      };
    },
    has(key) {
      return entries.has(key);
    },
    get size() {
      return entries.size;
    },
    clear() {
      entries.clear();
      mountedCounts.clear();
    },
  };
}

export const defaultGenuiSurfaceStateStore = createGenuiSurfaceStateStore();

const styles = stylex.create({
  surface: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    marginBlock: space[2],
    minWidth: 0,
    maxWidth: '100%',
  },
  error: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    minWidth: 0,
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 6%, ${colors.wellBackground})`,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    padding: space[3],
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
  },
  errorHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    color: colors.destructive,
    fontWeight: 500,
    minWidth: 0,
  },
  errorIcon: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
  },
  errorLines: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    minWidth: 0,
  },
  errorLine: {
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  unknownTag: {
    color: colors.tertiaryLabel,
    fontStyle: 'italic',
  },
});

function GenuiErrorView({ diagnostics }: { diagnostics: GenuiDiagnostic[] }) {
  const { t } = useTranslation();
  return (
    <div {...stylex.props(styles.error)} role="alert" data-genui-error="">
      <div {...stylex.props(styles.errorHeader)}>
        <CircleAlert {...stylex.props(styles.errorIcon)} aria-hidden="true" />
        <span>{t('sessions.genui.error', 'This block could not be rendered.')}</span>
      </div>
      {diagnostics.length > 0 ? (
        <div {...stylex.props(styles.errorLines)}>
          {diagnostics.map((diagnostic, index) => (
            <div key={index} {...stylex.props(styles.errorLine)}>
              {diagnostic.phase}: {diagnostic.message}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

interface RenderContext {
  scope: Record<string, unknown>;
  diagnostics: GenuiDiagnostic[];
  /** Event-time failures: the render that produced this callback has settled. */
  report: (diagnostic: GenuiDiagnostic) => void;
  /** Runs a surface event callback with host-capability invocation unlocked. */
  runEvent: <T>(fn: () => T) => T;
  /** Depth counter guarding recursive local function components. */
  componentDepth: number;
}

function evalUiValue(value: UiValue, ctx: RenderContext): unknown {
  if (value.kind === 'literal') return value.value;
  try {
    return evaluate(value.node, ctx.scope);
  } catch (error) {
    ctx.diagnostics.push({
      phase: 'eval',
      message: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

function wrapPropValue(value: unknown, ctx: RenderContext): unknown {
  if (isEvaluatedElement(value)) return renderDynamicValue(value, ctx, 'prop');
  if (Array.isArray(value) && value.some(containsEvaluatedElement)) {
    return renderDynamicValue(value, ctx, 'prop');
  }
  if (!isInterpretedFunction(value)) return value;
  return (...args: unknown[]) => {
    try {
      return ctx.runEvent(() => callValue(value, undefined, args));
    } catch (error) {
      ctx.report({
        phase: 'eval',
        message: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  };
}

/**
 * Guard every `lody.*` function so host side effects (dispatch, clipboard,
 * navigation, download, toast) can only execute inside a user-triggered event
 * callback — never passively while rendering JSX or initializing state.
 */
function guardCapabilitiesForEvents(
  raw: Record<string, unknown>,
  isInEvent: () => boolean
): Record<string, unknown> {
  const guarded: Record<string, unknown> = {};
  for (const [name, member] of Object.entries(raw)) {
    if (typeof member === 'function') {
      guarded[name] = (...args: unknown[]) => {
        if (!isInEvent()) {
          throw new GenuiError('eval', `lody.${name} can only be called from an event handler`);
        }
        return (member as (...a: unknown[]) => unknown)(...args);
      };
    } else {
      guarded[name] = member;
    }
  }
  return guarded;
}

function containsEvaluatedElement(value: unknown): boolean {
  if (isEvaluatedElement(value)) return true;
  if (Array.isArray(value)) return value.some(containsEvaluatedElement);
  return false;
}

function stringifyTextPart(value: unknown): string {
  if (value === undefined || value === null || typeof value === 'boolean') return '';
  if (Array.isArray(value)) return value.map(stringifyTextPart).join('');
  return String(value);
}

function dynamicChildKey(value: unknown, fallback: number): string | number {
  if (isEvaluatedElement(value)) {
    const k = value.props.key;
    if (typeof k === 'string' || typeof k === 'number') return k;
  }
  return fallback;
}

const MAX_LOCAL_COMPONENT_DEPTH = 16;

function renderCatalogTag(
  tag: string,
  rawProps: Record<string, unknown>,
  children: ReactNode[],
  ctx: RenderContext,
  key: number | string
): ReactNode {
  if (tag === '#fragment') return children;
  const renderer = GENUI_CATALOG[tag];
  if (!renderer) {
    const localComponent = ctx.scope[tag];
    if (isInterpretedFunction(localComponent)) {
      if (ctx.componentDepth >= MAX_LOCAL_COMPONENT_DEPTH) {
        ctx.diagnostics.push({
          phase: 'eval',
          message: `component recursion depth exceeded for '${tag}'`,
        });
        return null;
      }
      const componentProps: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawProps)) {
        if (k === 'key') continue;
        componentProps[k] = v;
      }
      if (children.length === 1) componentProps.children = children[0];
      else if (children.length > 1) componentProps.children = children;
      try {
        const rendered = callValue(localComponent, undefined, [componentProps]);
        return renderDynamicValue(
          rendered,
          { ...ctx, componentDepth: ctx.componentDepth + 1 },
          key
        );
      } catch (error) {
        ctx.diagnostics.push({
          phase: 'eval',
          message: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    }
    ctx.diagnostics.push({ phase: 'catalog', message: `unknown component '${tag}'` });
    return (
      <span key={key} {...stylex.props(styles.unknownTag)}>
        {`<${tag}>`}
        {children}
      </span>
    );
  }
  const props: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawProps)) {
    if (k === 'key') continue;
    props[k] = wrapPropValue(v, ctx);
  }
  return renderer({ ...props, children });
}

function renderDynamicValue(value: unknown, ctx: RenderContext, key: number | string): ReactNode {
  if (value === undefined || value === null || typeof value === 'boolean') return null;
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (isValidElement(value)) return value;
  if (Array.isArray(value)) {
    return value.map((item, index) => {
      const itemKey = dynamicChildKey(item, index);
      return <Fragment key={itemKey}>{renderDynamicValue(item, ctx, itemKey)}</Fragment>;
    });
  }
  if (isEvaluatedElement(value)) {
    const children = value.children.map((child, index) => {
      const childKey = dynamicChildKey(child, index);
      return <Fragment key={childKey}>{renderDynamicValue(child, ctx, childKey)}</Fragment>;
    });
    return renderCatalogTag(value.tag, value.props, children, ctx, key);
  }
  return String(value);
}

function renderUiNode(node: UiNode, ctx: RenderContext, key: number | string): ReactNode {
  if (node.kind === 'text') {
    const evaluated = node.parts.map((part) =>
      typeof part === 'string' ? part : evalUiValue(part, ctx)
    );
    if (!evaluated.some(containsEvaluatedElement)) {
      return evaluated.map(stringifyTextPart).join('');
    }
    return evaluated.map((part, index) => {
      const partKey = dynamicChildKey(part, index);
      return <Fragment key={partKey}>{renderDynamicValue(part, ctx, partKey)}</Fragment>;
    });
  }
  const props: Record<string, unknown> = {};
  for (const prop of node.props) {
    const value = evalUiValue(prop.value, ctx);
    if (prop.spread) {
      if (typeof value === 'object' && value !== null) Object.assign(props, value);
      continue;
    }
    props[prop.name] = value;
  }
  const children = node.children.map((child, index) => (
    <Fragment key={index}>{renderUiNode(child, ctx, index)}</Fragment>
  ));
  return renderCatalogTag(node.tag, props, children, ctx, key);
}

export interface GenuiSurfaceProps {
  /** The fence body. */
  code: string;
  /** Stable identity for host-owned state, e.g. `${messageId}:${index}`. */
  surfaceId?: string;
  /** Host capabilities exposed under the `lody` namespace. */
  capabilities?: Record<string, unknown>;
  /**
   * The fence is still being written: tolerate a truncated tail and mount
   * elements as their open tags commit instead of waiting for the fence.
   */
  streaming?: boolean;
  /**
   * Rendered instead of the diagnostics panel when the surface cannot mount,
   * e.g. the fenced code block it came from. When set, diagnostics never
   * reach the reader: they describe the author's mistake, not content.
   */
  fallback?: ReactNode;
  /** Optional state store override (defaults to the bounded module-level store). */
  stateStore?: GenuiSurfaceStateStore;
}

export function GenuiSurface({
  code,
  surfaceId,
  capabilities,
  streaming,
  fallback,
  stateStore,
}: GenuiSurfaceProps) {
  const key = surfaceId ?? `code:${code}`;
  const store = stateStore ?? defaultGenuiSurfaceStateStore;
  const program = useMemo(
    () => (streaming ? compileSurfacePartial(code) : compileSurface(code)),
    [code, streaming]
  );
  const surface: Surface = useMemo(
    () => createSurface(key, program, { state: store.get(key) }),
    [key, program, store]
  );
  useEffect(() => store.retain(key), [key, store]);
  useSyncExternalStore(
    surface.state.subscribe.bind(surface.state),
    () => surface.state.version,
    () => surface.state.version
  );
  const eventDiagnostics = useRef<GenuiDiagnostic[]>([]);
  const [, reportEvent] = useReducer((n: number) => n + 1, 0);
  const lastKey = useRef(key);
  if (lastKey.current !== key) {
    lastKey.current = key;
    eventDiagnostics.current = [];
  }
  const hostCapabilities = useContext(GenuiCapabilitiesContext);
  const reportFailure = useContext(GenuiDiagnosticsContext);
  const reportState = useContext(GenuiStateContext);
  const eventDepthRef = useRef(0);
  const mergedCapabilities = useMemo(
    () => (capabilities ? { ...hostCapabilities, ...capabilities } : hostCapabilities),
    [hostCapabilities, capabilities]
  );
  const guardedCapabilities = useMemo(
    () => guardCapabilitiesForEvents(mergedCapabilities, () => eventDepthRef.current > 0),
    [mergedCapabilities]
  );
  const { t } = useTranslation();
  // Keep translations out of persisted surface state and skip unrelated GenUI blocks.
  const lody = useMemo(() => {
    let labels: ReturnType<typeof connectorCardCopy> | undefined;
    return {
      ...guardedCapabilities,
      get connectorCopy() {
        return (labels ??= connectorCardCopy(t));
      },
    };
  }, [guardedCapabilities, t]);
  const derivedDiagnostics: GenuiDiagnostic[] = [];
  const scope = surfaceScope(surface, { lody }, derivedDiagnostics);
  const ctx: RenderContext = {
    scope,
    diagnostics: [],
    report: (diagnostic) => {
      eventDiagnostics.current.push(diagnostic);
      reportEvent();
    },
    runEvent: (run) => {
      eventDepthRef.current += 1;
      try {
        return run();
      } finally {
        eventDepthRef.current -= 1;
      }
    },
    componentDepth: 0,
  };
  const body = renderUiNode(surface.program.view, ctx, 0);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const intervalSpecs = surface.program.intervals.map((entry) => {
    let rawDelay: unknown = null;
    try {
      rawDelay = evaluate(entry.delay, scope);
    } catch {
      rawDelay = null;
    }
    const ms =
      typeof rawDelay === 'number' && Number.isFinite(rawDelay) && rawDelay > 0
        ? Math.max(50, Math.min(60_000, Math.round(rawDelay)))
        : null;
    return { callback: entry.callback, ms };
  });
  const intervalKey = intervalSpecs.map((spec) => String(spec.ms ?? 'off')).join(',');
  useEffect(() => {
    if (streaming || intervalSpecs.length === 0) return;
    const timers: ReturnType<typeof setInterval>[] = [];
    for (const spec of intervalSpecs) {
      if (spec.ms === null) continue;
      timers.push(
        setInterval(() => {
          try {
            const cb = evaluate(spec.callback, scopeRef.current);
            if (isInterpretedFunction(cb)) {
              callValue(cb, undefined, []);
            }
          } catch (error) {
            eventDiagnostics.current.push({
              phase: 'eval',
              message: error instanceof Error ? error.message : String(error),
            });
            reportEvent();
          }
        }, spec.ms)
      );
    }
    return () => {
      for (const timer of timers) clearInterval(timer);
    };
    // `intervalSpecs` derives from `surface.program.intervals` and `intervalKey`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streaming, surface.program, intervalKey]);
  const diagnostics = [
    ...surface.diagnostics,
    ...derivedDiagnostics,
    ...ctx.diagnostics,
    ...eventDiagnostics.current,
  ];
  // Only a settled fence reports: a streaming fence is still being written, and
  // its partial compile is not a failure the model should hear about.
  const diagnosticsSignature = diagnostics
    .map((diagnostic) => `${diagnostic.phase}:${diagnostic.message}`)
    .join('\n');
  useEffect(() => {
    if (!reportFailure || streaming || diagnosticsSignature.length === 0) return;
    reportFailure({ surfaceKey: surfaceId ?? 'genui', code, diagnostics });
    // `diagnostics` is rebuilt every render; the signature stands in for it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reportFailure, streaming, surfaceId, code, diagnosticsSignature]);
  const stateVersion = surface.state.version;
  useEffect(() => {
    if (!reportState || streaming || !surface.state.isDirty) return;
    reportState({
      surfaceKey: surfaceId ?? 'genui',
      state: surface.state.dirtySnapshot(),
    });
  }, [reportState, streaming, surfaceId, surface.state, stateVersion]);
  const empty =
    (surface.program.view.kind === 'text' && (surface.program.view.parts?.length ?? 0) === 0) ||
    (surface.program.view.kind === 'element' && surface.program.view.children.length === 0);
  const fatal = empty && !streaming;
  return (
    <div {...stylex.props(styles.surface)}>
      {fatal ? (
        fallback ?? <GenuiErrorView diagnostics={diagnostics} />
      ) : (
        <GenuiCapabilitiesContext.Provider value={mergedCapabilities}>
          {body}
        </GenuiCapabilitiesContext.Provider>
      )}
      {!fatal && fallback === undefined && diagnostics.length > 0 ? (
        <GenuiErrorView diagnostics={diagnostics.slice(0, 3)} />
      ) : null}
    </div>
  );
}
