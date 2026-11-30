'use client';

/**
 * The landing's product stage: the display-only replica of the Lody app, made
 * directly interactive. There is no scripted demo; the visitor drives every
 * state. Components come from `landing-replica/` and take data + handlers as
 * props — nothing here imports the app.
 *
 * Reachable flows (each was previously a scripted tab):
 * - Chat landing: toggle worktree, type, send → a local session streams a reply.
 * - That session: send the suggested follow-up → dev server starts and the info
 *   bar gains Browser → open it, annotate a line, add the comment, send → the
 *   page hot-reloads.
 * - The PR session: open Changes from the ±diff summary or the panel toggle,
 *   open a file's diff, drag the split, close the diff tab.
 * - Phone: open a chat, or start a new one from the sheet and watch the image
 *   reply stream in.
 *
 * Controls with no modelled outcome (menus, settings, new tabs, sharing…) are
 * made inert at runtime so they cannot imply behaviour or break the layout.
 */

import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { StageMode } from './home-experience';
import type { LandingLocale } from './landing';
import { LandingMobilePreview, type MobileDemoScreen } from './landing-mobile-preview';
import {
  INITIAL_LANDING_PREVIEW_STATE,
  LandingPreviewPanel,
  type LandingPreviewActions,
  type LandingPreviewDemoState,
} from './landing-preview-panel';
import {
  buildDemoIntroHistory,
  buildDemoTask,
  buildDesignAnnotation,
  buildDesignDemoHistory,
  buildJellyfishHistory,
  buildLocalSession,
  buildLodyPrHistory,
  buildTasks,
  DEMO_COPY,
  DEMO_PROJECT_NAME,
  DEMO_TASK_ID,
  DESIGN_DEMO_COPY,
  DIFF_DEMO_TASK_ID,
  GITHUB_OWNER_AVATAR,
  GITHUB_REPO,
  INITIAL_DESIGN_TURNS,
  JELLYFISH_TASK_ID,
  MOCK_CHANGE_FILES,
  PREVIEW_COPY,
  WORKSPACE_LOGO,
  type DesignDemoInputs,
  type DesignDemoTurns,
} from './landing-preview-data';
import {
  ReplicaChangesList,
  ReplicaDiffSkeleton,
  ReplicaDiffViewer,
} from './landing-replica/changes';
import { ConversationColumn, ReplicaChatStream } from './landing-replica/chat-stream';
import {
  ReplicaBranchWorktreePill,
  ReplicaChatLandingView,
  ReplicaComposer,
  ReplicaMachineMenuTrigger,
  ReplicaMobileRunConfigTrigger,
  ReplicaPermissionModeTrigger,
  ReplicaProjectSelectorTrigger,
  ReplicaRunConfigTrigger,
  ReplicaSendButton,
} from './landing-replica/composer';
import {
  MOBILE_SESSION_HEADER_INSET,
  ReplicaMobileSessionHeader,
  ReplicaMobileSheetFooterPickers,
  type ReplicaMobileChat,
} from './landing-replica/mobile';
import {
  ReplicaPanelToggle,
  ReplicaSessionInfoBar,
  ReplicaSessionLayout,
  ReplicaSessionTabBar,
  ReplicaSessionToolbar,
  ReplicaSidePanelTabBar,
  type ReplicaSidePanelTab,
} from './landing-replica/session-shell';
import { ReplicaSidebar } from './landing-replica/sidebar';
import type { ReplicaChatUser, ReplicaMessage, ReplicaSessionRow } from './landing-replica/types';
import { cn } from './landing-replica/utils';

/* Images the phone view and the jellyfish reply need. Warm them on idle after
   the stage mounts so the phone frame does not materialise piece by piece. */
const IMAGE_WARMUP = [
  '/landing/iphone-17-pro-silver.webp',
  '/landing/jellyfish.webp',
  WORKSPACE_LOGO,
];

function warmImages(): () => void {
  const images: HTMLImageElement[] = [];
  const run = () => {
    for (const src of IMAGE_WARMUP) {
      const image = new Image();
      image.src = src;
      void image.decode?.().catch(() => undefined);
      images.push(image);
    }
  };
  const hasIdle = typeof window.requestIdleCallback === 'function';
  const handle = hasIdle
    ? window.requestIdleCallback(run, { timeout: 4000 })
    : window.setTimeout(run, 1200);
  return () => {
    if (hasIdle) window.cancelIdleCallback(handle);
    else window.clearTimeout(handle);
    for (const image of images) image.src = '';
  };
}

const CHAT_USER: ReplicaChatUser = {
  name: 'You',
  avatarUrl: 'https://avatars.githubusercontent.com/u/30241095?v=4&size=64',
};

/** Sessions with a modelled conversation; every other row stays inert. */
const OPENABLE_SESSIONS = new Set([DEMO_TASK_ID, DIFF_DEMO_TASK_ID, JELLYFISH_TASK_ID]);
const DIFF_SKELETON_MS = 90;

// ---- Agent-response timing ----------------------------------------------------------

/**
 * Keyed timers for the replica's simulated agent responses. Cancelling a key
 * drops a flow the visitor restarted; everything is cleared on unmount.
 * Reduced motion collapses streams to their final text.
 */
function useResponseTimers() {
  const timers = useRef(new Map<string, number[]>());
  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const ids of map.values()) ids.forEach((id) => window.clearTimeout(id));
      map.clear();
    };
  }, []);
  return useMemo(() => {
    const at = (key: string, ms: number, fn: () => void) => {
      const id = window.setTimeout(fn, ms);
      const ids = timers.current.get(key) ?? [];
      ids.push(id);
      timers.current.set(key, ids);
    };
    const cancel = (key: string) => {
      timers.current.get(key)?.forEach((id) => window.clearTimeout(id));
      timers.current.delete(key);
    };
    const stream = (
      key: string,
      startMs: number,
      text: string,
      durationMs: number,
      apply: (slice: string, done: boolean) => void
    ) => {
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        at(key, startMs, () => apply(text, true));
        return;
      }
      const tickMs = 28;
      const ticks = Math.max(1, Math.floor(durationMs / tickMs));
      const perTick = Math.max(4, Math.ceil(text.length / ticks));
      for (let offset = perTick, i = 0; ; offset += perTick, i++) {
        const end = Math.min(text.length, offset);
        at(key, startMs + i * tickMs, () => apply(text.slice(0, end), end >= text.length));
        if (end >= text.length) break;
      }
    };
    return { at, cancel, stream };
  }, []);
}

/**
 * Buttons and fields the host did not wire (`data-interactive`) are marked
 * `data-inert-control`: no pointer events, out of the tab order. Re-applied as
 * the replica re-renders its own subtrees.
 */
function useInertUnwiredControls(ref: React.RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return undefined;
    const apply = () => {
      root.querySelectorAll<HTMLElement>('button, input, textarea, select').forEach((el) => {
        const wired = el.hasAttribute('data-interactive');
        const marked = el.hasAttribute('data-inert-control');
        if (!wired && !marked) {
          el.setAttribute('data-inert-control', '');
          el.tabIndex = -1;
        } else if (wired && marked) {
          el.removeAttribute('data-inert-control');
          el.removeAttribute('tabindex');
        }
      });
    };
    apply();
    let frame = 0;
    const observer = new MutationObserver(() => {
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          apply();
        });
      }
    });
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-interactive'],
    });
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [ref]);
}

// ---- Session surfaces --------------------------------------------------------------

type PanelTabId = 'changes' | 'browser' | 'diff';
type PanelState = { open: boolean; tab: PanelTabId; diff: 'hidden' | 'skeleton' | 'shown' };
const PANEL_CLOSED: PanelState = { open: false, tab: 'changes', diff: 'hidden' };

function DesktopSession({
  locale,
  task,
  messages,
  composer,
  dark,
  panel,
  browser,
  onTogglePanel,
  onSelectPanelTab,
  onOpenChanges,
  onOpenDiffFile,
  onCloseDiff,
  onOpenBrowser,
}: {
  locale: LandingLocale;
  task: ReplicaSessionRow;
  messages: ReplicaMessage[];
  composer: ReactNode;
  dark: boolean;
  panel: PanelState;
  /** Present once the session's dev server reported a preview. */
  browser: { state: LandingPreviewDemoState; actions: LandingPreviewActions } | null;
  onTogglePanel: () => void;
  onSelectPanelTab: (tab: PanelTabId) => void;
  onOpenChanges: () => void;
  onOpenDiffFile: () => void;
  onCloseDiff: () => void;
  onOpenBrowser: () => void;
}) {
  const t = PREVIEW_COPY[locale];
  const isLocalSession = task.id.startsWith('local-');
  const hasChanges = Boolean(task.repoFullName && (task.addedLines || task.deletedLines));
  const pr = task.prNumber ? { number: task.prNumber, status: task.prStatus ?? 'open' } : null;
  const diffStat = {
    add: MOCK_CHANGE_FILES.reduce((sum, file) => sum + file.add, 0),
    del: MOCK_CHANGE_FILES.reduce((sum, file) => sum + file.del, 0),
  };
  const actions = !hasChanges
    ? []
    : pr
      ? [{ id: 'commit-and-push', label: t.commitAndPush }]
      : [
          { id: 'create-pr', label: t.createPr },
          { id: 'commit-and-push', label: t.commitAndPush },
        ];
  const activeTab =
    panel.tab === 'browser' && browser ? 'browser' : panel.tab === 'diff' ? 'diff' : 'changes';
  const panelTabs: ReplicaSidePanelTab[] = [
    { id: 'files', label: t.files, kind: 'files' },
    { id: 'changes', label: t.allChanges, kind: 'changes', selectable: true },
    ...(pr ? [{ id: 'pr', label: 'PR', kind: 'pr' as const }] : []),
    ...(browser
      ? [{ id: 'browser', label: t.browser, kind: 'browser' as const, selectable: true }]
      : []),
    ...(panel.diff !== 'hidden'
      ? [
          {
            id: 'diff',
            label: t.allChanges,
            kind: 'diff' as const,
            closeable: true,
            selectable: true,
          },
        ]
      : []),
  ];
  const panelBody =
    activeTab === 'browser' && browser ? (
      <LandingPreviewPanel state={browser.state} locale={locale} actions={browser.actions} />
    ) : activeTab === 'diff' && panel.diff === 'skeleton' ? (
      <ReplicaDiffSkeleton />
    ) : activeTab === 'diff' ? (
      <div className="h-full space-y-3 overflow-y-auto bg-background p-3">
        {MOCK_CHANGE_FILES.map((file) => (
          <ReplicaDiffViewer key={file.path} file={file} dark={dark} />
        ))}
      </div>
    ) : (
      <ReplicaChangesList
        files={hasChanges ? MOCK_CHANGE_FILES : []}
        locale={locale}
        onOpenFile={onOpenDiffFile}
      />
    );

  return (
    <ReplicaSessionLayout
      topBar={
        <ReplicaSessionTabBar
          tabs={[{ id: task.id, title: task.title, agent: 'codex' }]}
          activeTabId={task.id}
          rightSlot={
            <ReplicaSessionToolbar
              locale={locale}
              panelOpen={panel.open}
              onTogglePanel={onTogglePanel}
            />
          }
          locale={locale}
        />
      }
      chat={
        <div className="flex h-full min-h-0 flex-col bg-background">
          <div className="min-h-0 flex-1">
            <ReplicaChatStream
              messages={messages}
              user={CHAT_USER}
              variant="desktop"
              locale={locale}
            />
          </div>
          <ReplicaSessionInfoBar
            projectName={task.repoFullName ?? task.title}
            projectKind={isLocalSession ? 'local' : task.repoFullName ? 'github' : 'chat'}
            branch={task.branchName || null}
            worktree={isLocalSession && task.isWorktree !== false}
            pr={pr}
            diffStat={hasChanges ? diffStat : null}
            actions={actions}
            showBrowserAction={Boolean(browser)}
            locale={locale}
            variant="desktop"
            onOpenBrowser={onOpenBrowser}
            onOpenChanges={hasChanges ? onOpenChanges : undefined}
          />
          <div className="relative shrink-0 bg-background pb-3 pt-0">
            <ConversationColumn>{composer}</ConversationColumn>
          </div>
        </div>
      }
      panel={
        <>
          <ReplicaSidePanelTabBar
            tabs={panelTabs}
            activeTabId={activeTab}
            endSlot={<ReplicaPanelToggle locale={locale} panelOpen onToggle={onTogglePanel} />}
            locale={locale}
            onSelectTab={(id) => onSelectPanelTab(id as PanelTabId)}
            onCloseTab={onCloseDiff}
          />
          <div className="min-h-0 flex-1 overflow-hidden">{panelBody}</div>
        </>
      }
      panelOpen={panel.open}
      defaultPanelPercent={40}
    />
  );
}

/** The phone session: floating header over the conversation. */
function MobileSession({
  locale,
  task,
  messages,
  composer,
  onBack,
}: {
  locale: LandingLocale;
  task: ReplicaSessionRow;
  messages: ReplicaMessage[];
  composer: ReactNode;
  onBack: () => void;
}) {
  const isLocalSession = task.id.startsWith('local-');
  const isPlainChat = !task.repoFullName;
  const pr = task.prNumber ? { number: task.prNumber, status: task.prStatus ?? 'open' } : null;
  return (
    <div
      className="relative flex h-full min-h-0 w-full min-w-0 flex-col bg-background"
      style={{ '--conversation-top-inset': MOBILE_SESSION_HEADER_INSET } as CSSProperties}
    >
      <ReplicaMobileSessionHeader
        title={task.title}
        projectLabel={isPlainChat ? null : task.repoFullName}
        projectKind={isPlainChat ? null : isLocalSession ? 'local' : 'github'}
        locale={locale}
        onBack={onBack}
      />
      <div className="min-h-0 flex-1">
        <ReplicaChatStream messages={messages} user={CHAT_USER} variant="mobile" locale={locale} />
      </div>
      <ReplicaSessionInfoBar
        projectName={isPlainChat ? null : task.repoFullName}
        projectKind={isPlainChat ? 'chat' : isLocalSession ? 'local' : 'github'}
        branch={null}
        worktree={isLocalSession}
        pr={pr}
        diffStat={null}
        actions={[]}
        showBrowserAction={false}
        locale={locale}
        variant="mobile"
      />
      {/* Home-indicator inset is simulated inside the device frame via
          `--landing-phone-safe-bottom`. ConversationColumn owns the gutter. */}
      <div className="relative z-40 shrink-0 bg-background pb-[calc(0.5rem+var(--landing-phone-safe-bottom,34px))] pt-0">
        <ConversationColumn>{composer}</ConversationColumn>
      </div>
    </div>
  );
}

function toMobileChat(task: ReplicaSessionRow): ReplicaMobileChat {
  const isPlainChat = !task.repoFullName;
  return {
    id: task.id,
    title: task.title,
    prNumber: task.prNumber ?? null,
    prStatus: task.prStatus ?? null,
    addedLines: task.addedLines,
    deletedLines: task.deletedLines,
    isWorking: task.isWorking,
    isWaitingPermission: task.isWaitingPermission,
    hasUnreadMessages: task.hasUnreadMessages,
    isWorktree: !isPlainChat && task.isWorktree !== false,
  };
}

type StreamState = { text: string; done: boolean };
type MobileTurn = { text: string; image: boolean; done: boolean };

// ---- The stage -----------------------------------------------------------------------

export function LandingAppPreview({ locale, mode }: { locale: LandingLocale; mode: StageMode }) {
  const t = PREVIEW_COPY[locale];
  const introCopy = DEMO_COPY[locale];
  const designCopy = DESIGN_DEMO_COPY[locale];
  const jellyfish = t.jellyfish;
  const timers = useResponseTimers();
  const shellRef = useRef<HTMLDivElement | null>(null);
  useInertUnwiredControls(shellRef);

  const [isDark, setIsDark] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [landingPrompt, setLandingPrompt] = useState(introCopy.promptText);
  const [worktree, setWorktree] = useState(true);
  const [intro, setIntro] = useState<{ prompt: string; stream: StreamState } | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [panel, setPanel] = useState<PanelState>(PANEL_CLOSED);
  const [designTurns, setDesignTurns] = useState<DesignDemoTurns>(INITIAL_DESIGN_TURNS);
  const [designInputs, setDesignInputs] = useState<DesignDemoInputs>({});
  const [preview, setPreview] = useState<LandingPreviewDemoState>(INITIAL_LANDING_PREVIEW_STATE);
  const [previewAvailable, setPreviewAvailable] = useState(false);
  const [mobileScreen, setMobileScreen] = useState<MobileDemoScreen>('home');
  const [mobileSessionId, setMobileSessionId] = useState<string | null>(null);
  const [mobilePrompt, setMobilePrompt] = useState(jellyfish.user);
  const [mobileSent, setMobileSent] = useState<{ prompt: string; turn: MobileTurn } | null>(null);

  // Follow the site theme toggle (`.dark` on <html>) for the diff's highlighter;
  // everything else themes through `dark:` variants and the scoped tokens.
  useEffect(() => {
    const root = document.documentElement;
    const sync = () => setIsDark(root.classList.contains('dark'));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    const cancelWarm = warmImages();
    return () => {
      observer.disconnect();
      cancelWarm();
    };
  }, []);

  const tasks = useMemo(() => buildTasks(locale), [locale]);
  const localSession = useMemo(() => buildLocalSession(locale), [locale]);
  const chatTasks = useMemo(() => tasks.filter((task) => !task.repoFullName), [tasks]);
  const githubTasks = useMemo(() => tasks.filter((task) => task.repoFullName), [tasks]);

  const designRunning =
    (designTurns.turn2User && !designTurns.turn2?.done) ||
    (designTurns.turn3User && !designTurns.turn3?.done);
  const demoTask = intro
    ? buildDemoTask(locale, !intro.stream.done || designRunning, {
        title: intro.prompt,
        worktree,
      })
    : null;
  const allTasks = [...(demoTask ? [demoTask] : []), ...tasks, localSession];
  const findTask = (id: string | null) => allTasks.find((task) => task.id === id) ?? null;
  const isOpenable = useCallback(
    (id: string) => OPENABLE_SESSIONS.has(id) && (id !== DEMO_TASK_ID || intro !== null),
    [intro]
  );

  const jellyfishTurn: MobileTurn = mobileSent?.turn ?? {
    text: jellyfish.intro,
    image: true,
    done: true,
  };
  const messagesFor = (id: string | null): ReplicaMessage[] => {
    if (id === DEMO_TASK_ID && intro) {
      return designTurns.turn2User
        ? buildDesignDemoHistory(locale, designTurns, designInputs)
        : buildDemoIntroHistory(locale, intro.stream, intro.prompt);
    }
    if (id === JELLYFISH_TASK_ID)
      return buildJellyfishHistory(locale, jellyfishTurn, mobileSent?.prompt);
    if (id === DIFF_DEMO_TASK_ID) return buildLodyPrHistory(locale);
    return [];
  };

  // ---- Desktop actions ----

  const selectSession = (id: string | null) => {
    if (id === selectedTaskId) return;
    setSelectedTaskId(id);
    setPanel(PANEL_CLOSED);
  };

  const sendLanding = () => {
    const prompt = landingPrompt.trim();
    if (!prompt) return;
    timers.cancel('intro');
    timers.cancel('design');
    setDesignTurns(INITIAL_DESIGN_TURNS);
    setDesignInputs({});
    setPreview(INITIAL_LANDING_PREVIEW_STATE);
    setPreviewAvailable(false);
    setIntro({ prompt, stream: { text: '', done: false } });
    setDrafts((current) => ({ ...current, [DEMO_TASK_ID]: '' }));
    setLandingPrompt('');
    setSelectedTaskId(DEMO_TASK_ID);
    setPanel(PANEL_CLOSED);
    timers.stream('intro', 350, introCopy.reply, 1600, (text, done) => {
      setIntro((current) => (current ? { ...current, stream: { text, done } } : current));
      if (done) {
        setDrafts((current) =>
          current[DEMO_TASK_ID] ? current : { ...current, [DEMO_TASK_ID]: designCopy.prompt }
        );
      }
    });
  };

  const stagedComment =
    preview.savedComment?.staged && !designTurns.turn3User ? preview.savedComment : null;
  const demoDraft = drafts[DEMO_TASK_ID] ?? '';
  const canSendDemo =
    intro?.stream.done === true &&
    ((!designTurns.turn2User && demoDraft.trim().length > 0) ||
      (designTurns.turn2?.done === true && stagedComment !== null));

  const sendDemoReply = () => {
    if (!canSendDemo) return;
    setDrafts((current) => ({ ...current, [DEMO_TASK_ID]: '' }));
    if (!designTurns.turn2User) {
      setDesignInputs({ intro: intro?.prompt, prompt: demoDraft });
      setDesignTurns((turns) => ({ ...turns, turn2User: true }));
      timers.at('design', 500, () =>
        setDesignTurns((turns) => ({
          ...turns,
          turn2: { devDone: false, reportDone: false, text: '', done: false },
        }))
      );
      timers.at('design', 1400, () =>
        setDesignTurns((turns) =>
          turns.turn2 ? { ...turns, turn2: { ...turns.turn2, devDone: true } } : turns
        )
      );
      timers.at('design', 1900, () => {
        setDesignTurns((turns) =>
          turns.turn2 ? { ...turns, turn2: { ...turns.turn2, reportDone: true } } : turns
        );
        setPreviewAvailable(true);
      });
      timers.stream('design', 2200, designCopy.turn2Text, 700, (text, done) =>
        setDesignTurns((turns) =>
          turns.turn2 ? { ...turns, turn2: { ...turns.turn2, text, done } } : turns
        )
      );
      return;
    }
    if (!stagedComment) return;
    setDesignInputs((inputs) => ({ ...inputs, comment: stagedComment.text }));
    setPreview((state) =>
      state.savedComment
        ? { ...state, savedComment: { ...state.savedComment, staged: false } }
        : state
    );
    setDesignTurns((turns) => ({ ...turns, turn3User: true }));
    timers.at('design', 400, () =>
      setDesignTurns((turns) => ({ ...turns, turn3: { editDone: false, text: '', done: false } }))
    );
    timers.at('design', 1000, () => {
      setDesignTurns((turns) =>
        turns.turn3 ? { ...turns, turn3: { ...turns.turn3, editDone: true } } : turns
      );
      setPreview((state) => ({ ...state, edited: true }));
    });
    timers.stream('design', 1200, designCopy.turn3Text, 500, (text, done) =>
      setDesignTurns((turns) =>
        turns.turn3 ? { ...turns, turn3: { ...turns.turn3, text, done } } : turns
      )
    );
  };

  const finishPreviewLoad = () => {
    timers.cancel('preview');
    setPreview((state) => ({ ...state, loading: true }));
    timers.at('preview', 600, () => setPreview((state) => ({ ...state, loading: false })));
  };

  const openBrowser = () => {
    setPanel((state) => ({ ...state, open: true, tab: 'browser' }));
    if (preview.loading) finishPreviewLoad();
  };

  const openDiffFile = () => {
    setPanel((state) => ({ ...state, open: true, tab: 'diff', diff: 'skeleton' }));
    timers.cancel('diff');
    timers.at('diff', DIFF_SKELETON_MS, () =>
      setPanel((state) => (state.diff === 'skeleton' ? { ...state, diff: 'shown' } : state))
    );
  };

  const previewActions: LandingPreviewActions = {
    reload: finishPreviewLoad,
    toggleAnnotate: () =>
      setPreview((state) => ({
        ...state,
        annotating: !state.annotating,
        hoverLine: null,
        draft: state.annotating ? null : state.draft,
      })),
    hoverLine: (line) => setPreview((state) => ({ ...state, hoverLine: line })),
    selectLine: (line) =>
      setPreview((state) => ({
        ...state,
        hoverLine: line,
        draft: { line, text: state.savedComment ? '' : designCopy.comment },
      })),
    changeDraft: (text) =>
      setPreview((state) => (state.draft ? { ...state, draft: { ...state.draft, text } } : state)),
    cancelDraft: () => setPreview((state) => ({ ...state, draft: null, hoverLine: null })),
    submitDraft: () =>
      setPreview((state) =>
        state.draft && state.draft.text.trim()
          ? {
              ...state,
              draft: null,
              hoverLine: null,
              savedComment: { line: state.draft.line, text: state.draft.text, staged: true },
            }
          : state
      ),
    toggleStaged: () =>
      setPreview((state) =>
        state.savedComment
          ? {
              ...state,
              savedComment: { ...state.savedComment, staged: !state.savedComment.staged },
            }
          : state
      ),
    resolveComment: () => setPreview((state) => ({ ...state, savedComment: null })),
  };

  // ---- Mobile actions ----

  const sendMobile = () => {
    const prompt = mobilePrompt.trim();
    if (!prompt) return;
    timers.cancel('mobile');
    setMobilePrompt('');
    setMobileSessionId(JELLYFISH_TASK_ID);
    setMobileScreen('session');
    setMobileSent({ prompt, turn: { text: '', image: false, done: false } });
    const update = (patch: Partial<MobileTurn>) =>
      setMobileSent((current) =>
        current ? { ...current, turn: { ...current.turn, ...patch } } : current
      );
    timers.stream('mobile', 300, jellyfish.intro, 200, (text) => update({ text }));
    timers.at('mobile', 800, () => update({ image: true }));
    timers.at('mobile', 1000, () => update({ done: true }));
  };

  const runConfigFooter = (
    <div className="contents">
      <ReplicaRunConfigTrigger agent="codex" modelLabel={t.modelLabel} thinkLabel={t.thinkLabel} />
      <ReplicaPermissionModeTrigger label={t.permissionLabel} />
    </div>
  );

  const selectedTask = findTask(selectedTaskId);
  let content: ReactNode;

  if (mode === 'mobile') {
    const mobileTask = findTask(mobileSessionId);
    const mobileChats = [
      ...(demoTask ? [demoTask] : []),
      ...chatTasks,
      localSession,
      ...githubTasks,
    ]
      .sort((a, b) => b.latestMessageAt - a.latestMessageAt)
      .map(toMobileChat);
    const mobileDraft = mobileTask ? (drafts[mobileTask.id] ?? '') : '';
    content = (
      <LandingMobilePreview
        locale={locale}
        screen={mobileScreen}
        chats={mobileChats}
        machineName={t.machineName}
        onNewChat={() => setMobileScreen('compose')}
        onDismissSheet={() => setMobileScreen('home')}
        onOpenChat={(id) =>
          isOpenable(id)
            ? () => {
                setMobileSessionId(id);
                setMobileScreen('session');
              }
            : undefined
        }
        sheetComposer={
          <ReplicaComposer
            variant="mobile-sheet"
            value={mobilePrompt}
            onChange={setMobilePrompt}
            onSubmit={sendMobile}
            footer={
              <ReplicaMobileSheetFooterPickers
                locale={locale}
                modelLabel={t.modelLabel}
                thinkLabel={t.thinkLabel}
              />
            }
            primaryAction={
              <ReplicaSendButton
                variant="mobile-sheet"
                disabled={mobilePrompt.trim().length === 0}
                onClick={sendMobile}
              />
            }
            locale={locale}
          />
        }
        sheetBelowComposer={{
          agentLabel: t.agentName,
          permissionMode: 'default',
          permissionLabel: t.permissionLabel,
        }}
        sessionNode={
          mobileTask ? (
            <MobileSession
              locale={locale}
              task={mobileTask}
              messages={messagesFor(mobileTask.id)}
              onBack={() => setMobileScreen('home')}
              composer={
                <ReplicaComposer
                  variant="mobile-session"
                  value={mobileDraft}
                  onChange={(value) =>
                    setDrafts((current) => ({ ...current, [mobileTask.id]: value }))
                  }
                  footer={
                    <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-hidden">
                      <div className="min-w-0 flex-1 overflow-hidden">
                        <ReplicaMobileRunConfigTrigger
                          agent="codex"
                          modelLabel={t.modelLabel}
                          thinkLabel={t.thinkLabel}
                        />
                      </div>
                    </div>
                  }
                  primaryAction={<ReplicaSendButton variant="mobile-session" disabled />}
                  locale={locale}
                />
              }
            />
          ) : null
        }
      />
    );
  } else {
    const isDemoSession = selectedTask?.id === DEMO_TASK_ID;
    const sessionDraft = selectedTask ? (drafts[selectedTask.id] ?? '') : '';
    const annotations =
      isDemoSession && stagedComment ? [buildDesignAnnotation(locale, stagedComment.text)] : [];
    content = (
      <div className="landing-app-preview-stage">
        <div className="landing-desktop-demo-shell flex">
          <ReplicaSidebar
            locale={locale}
            workspace={{ name: 'Lody', logoUrl: WORKSPACE_LOGO }}
            demoProject={demoTask ? { name: DEMO_PROJECT_NAME, sessions: [demoTask] } : null}
            localProjects={[{ name: t.localProjectName, sessions: [localSession] }]}
            chats={chatTasks}
            github={[
              {
                repoFullName: GITHUB_REPO,
                ownerAvatarUrl: GITHUB_OWNER_AVATAR,
                sessions: githubTasks,
              },
            ]}
            selectedSessionId={selectedTaskId}
            homeActive={!selectedTask}
            select={{ onSelect: selectSession, isSelectable: isOpenable }}
            onHome={() => selectSession(null)}
          />
          <div className="min-w-0 flex-1">
            {selectedTask ? (
              <DesktopSession
                key={selectedTask.id}
                locale={locale}
                task={selectedTask}
                messages={messagesFor(selectedTask.id)}
                dark={isDark}
                panel={panel}
                browser={
                  isDemoSession && previewAvailable
                    ? { state: preview, actions: previewActions }
                    : null
                }
                onTogglePanel={() => setPanel((state) => ({ ...state, open: !state.open }))}
                onSelectPanelTab={(tab) => setPanel((state) => ({ ...state, tab }))}
                onOpenChanges={() =>
                  setPanel((state) => ({ ...state, open: true, tab: 'changes' }))
                }
                onOpenDiffFile={openDiffFile}
                onCloseDiff={() =>
                  setPanel((state) => ({ ...state, tab: 'changes', diff: 'hidden' }))
                }
                onOpenBrowser={openBrowser}
                composer={
                  <ReplicaComposer
                    variant="session"
                    value={sessionDraft}
                    onChange={(value) =>
                      setDrafts((current) => ({ ...current, [selectedTask.id]: value }))
                    }
                    onSubmit={isDemoSession ? sendDemoReply : undefined}
                    footer={runConfigFooter}
                    annotations={annotations}
                    primaryAction={
                      <ReplicaSendButton
                        variant="session"
                        disabled={!isDemoSession || !canSendDemo}
                        onClick={isDemoSession ? sendDemoReply : undefined}
                      />
                    }
                    locale={locale}
                  />
                }
              />
            ) : (
              <ReplicaChatLandingView
                title={t.landing.title}
                composer={
                  <ReplicaComposer
                    variant="landing"
                    value={landingPrompt}
                    onChange={setLandingPrompt}
                    onSubmit={sendLanding}
                    placeholder={t.landing.placeholder}
                    topSelector={
                      <div className="flex w-full min-w-0 items-center gap-2">
                        <ReplicaMachineMenuTrigger label={t.machineName} />
                        <ReplicaProjectSelectorTrigger
                          label={DEMO_PROJECT_NAME}
                          kind="local"
                          locale={locale}
                        />
                        <ReplicaBranchWorktreePill
                          branch="main"
                          worktree={worktree}
                          showWorktree
                          locale={locale}
                          onToggleWorktree={() => setWorktree((value) => !value)}
                        />
                      </div>
                    }
                    footer={runConfigFooter}
                    primaryAction={
                      <ReplicaSendButton
                        variant="landing"
                        disabled={landingPrompt.trim().length === 0}
                        onClick={sendLanding}
                      />
                    }
                    locale={locale}
                  />
                }
              />
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={shellRef}
      className={cn(
        'lody-app-preview relative h-full w-full overflow-hidden text-foreground',
        mode === 'mobile' ? 'landing-app-preview--mobile' : 'landing-app-preview--desktop'
      )}
    >
      {content}
    </div>
  );
}
