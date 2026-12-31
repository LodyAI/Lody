import { useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { useAtomValue } from 'jotai';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { conversationWideModeAtom } from '@/atoms/settings';
import type { DropZone } from '@/hooks/use-drop-zone';
import { isElectronRenderer, isMacOSElectronRenderer, useElectronFullscreen } from '@/lib/electron';
import { getSessionChatInputAreaShellClassName } from '@/components/sessions/session-chat-input-area';
import { ConversationColumn } from '@/components/shared/conversation-column';
import {
  ConversationDropOverlay,
  type ConversationDropKind,
} from '@/components/shared/conversation-drop-overlay';
import { focusFirstChatLandingOption } from '@/hooks/use-chat-landing-keyboard-nav';
import { FocusScope } from '@/ui/focus-scope';
import { WINDOW_DRAG_EXEMPT_CLASS, WindowDragStrip } from '@/ui/window-drag-region';

import { WORKSPACE_FOCUS_SCOPES } from '@/atoms';
import { themeColors } from '../../style/theme-colors.stylex';
import { themeSpace } from '../../style/theme-scale.stylex';
import { LandingStageContext, type LandingStage } from './landing-stage';
import { useLandingCornerSlotPlacement } from './use-landing-corner-slot';

/*
 * The heading and boards centre in the room above the notices. When space runs out they
 * scroll with the notices, leaving the composer (or its fallback) docked and usable.
 */
const stage = stylex.create({
  root: {
    display: 'flex',
    flex: '1 1 0%',
    flexDirection: 'column',
    minHeight: 0,
    overflow: 'auto',
  },
  spacer: { flex: '1 1 0%', minHeight: space[3] },
  group: {
    display: 'flex',
    flexShrink: 0,
    flexDirection: 'column',
    alignItems: 'center',
    paddingInline: space[4],
    gap: '20px',
  },
  settling: { visibility: 'hidden' },
  notices: { flexShrink: 0 },
  /* A plain heading in the interface font. */
  heading: {
    margin: 0,
    fontSize: 'calc(var(--ui-font-size, 14px) * 36 / 14)',
    lineHeight: 'calc(var(--ui-font-size, 14px) * 40 / 14)',
    fontWeight: 600,
    letterSpacing: '-0.025em',
    color: colors.label,
  },
  /* The page the landing sits on. */
  screen: {
    position: 'relative',
    containerType: 'inline-size',
    display: 'flex',
    height: '100%',
    width: '100%',
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    flexDirection: 'column',
    overflow: 'hidden',
    backgroundColor: themeColors.background,
    color: themeColors.foreground,
  },
  /* The chrome that opens the sidebar, in the window's top-left corner. */
  sidebarToggle: { position: 'absolute', top: themeSpace[3], zIndex: 20 },
  /* The shell card's 4px rim plus 5px top inset centers the h-7 toggle at
     23px, matching the macOS traffic lights. A 92px left inset leaves 20px
     after the light cluster, which ends at x=76. */
  sidebarToggleMac: { top: '5px', left: '92px' },
  sidebarTogglePlain: { left: themeSpace[3] },
  /* The Electron screen is not selectable; its text fields say so again. */
  selectNone: {
    userSelect: 'none',
    ':is(*) :is(input,textarea,[contenteditable])': { userSelect: 'text' },
  },
  /* The scope the greeting and the composer share. */
  scope: {
    position: 'relative',
    display: 'flex',
    minHeight: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    flexDirection: 'column',
  },
  /* The composer's column is a container, so the composer can size itself to it. */
  composerColumn: { containerType: 'inline-size' },
  hint: { paddingBottom: themeSpace[2] },
  cornerSlot: {
    position: 'absolute',
    right: '16px',
    bottom: '16px',
    zIndex: 15,
    // Below 1024px even the lifted position crowds the centered composer, so
    // the slot yields entirely; wider panes are governed by
    // `useLandingCornerSlotPlacement` against the real composer geometry.
    display: {
      default: 'block',
      '@container (max-width: 1023.5px)': 'none',
    },
  },
  cornerSlotHidden: { display: 'none' },
});

export type WebChatLandingScreenProps = {
  title: string;
  /** Optional subtle notice rendered above the greeting (e.g. narrow annual-review pill). */
  topNotice?: ReactNode;
  /** What sits under the greeting, in the composer's column (the last seven days). */
  ambient?: ReactNode;
  /** Quiet corner card shown when the stage has collision-free space. */
  cornerAccessory?: ReactNode;
  contextSwitch?: ReactNode;
  homeNotices?: ReactNode;
  composer: ReactNode;
  noMachineHint?: ReactNode;
  agentConfigHint?: ReactNode;
  leftSidebarExpandSlot?: ReactNode;
  /** Page-level drop target (a sidebar session dragged onto the new chat). */
  dropActive?: boolean;
  dropKind?: ConversationDropKind;
  dropHandlers?: DropZone['handlers'];
  /** The same drop surface for pointer drags (pinned sidebar rows). */
  dropRef?: Ref<HTMLDivElement>;
  /** Scope root for keyboard navigation — wraps the title, context switch and composer
   *  so arrow/Esc nav covers the config controls but not the surrounding page chrome. */
  navRootRef?: Ref<HTMLDivElement>;
  /** Only the centred group changes position as the first Home notices arrive. */
  settling?: boolean;
};

export function WebChatLandingScreen({
  title,
  topNotice,
  ambient,
  cornerAccessory,
  contextSwitch,
  homeNotices,
  composer,
  noMachineHint,
  agentConfigHint,
  leftSidebarExpandSlot,
  navRootRef,
  settling = false,
  dropActive = false,
  dropKind = 'session-mention',
  dropHandlers,
  dropRef,
}: WebChatLandingScreenProps) {
  const isElectron = isElectronRenderer();
  const isElectronFullscreen = useElectronFullscreen();
  const wideComposer = useAtomValue(conversationWideModeAtom);
  // The stage and its group, for what in the group fits itself to the window (`landing-stage.ts`).
  const [stageElement, setStageElement] = useState<HTMLElement | null>(null);
  const [groupElement, setGroupElement] = useState<HTMLElement | null>(null);
  const [noticesElement, setNoticesElement] = useState<HTMLElement | null>(null);
  const landingStage = useMemo<LandingStage | null>(
    () =>
      stageElement && groupElement
        ? { stage: stageElement, group: groupElement, notices: noticesElement }
        : null,
    [stageElement, groupElement, noticesElement]
  );

  const screenRef = useRef<HTMLDivElement | null>(null);
  const cornerPlacement = useLandingCornerSlotPlacement(screenRef);
  const screenStyle = stylex.props(stage.screen, isElectron && stage.selectNone);
  const screenClassName = screenStyle.className;
  const sidebarToggleProps = stylex.props(
    stage.sidebarToggle,
    isMacOSElectronRenderer() && !isElectronFullscreen
      ? stage.sidebarToggleMac
      : stage.sidebarTogglePlain
  );
  const cornerSlotProps = stylex.props(stage.cornerSlot, wideComposer && stage.cornerSlotHidden);

  return (
    <div
      ref={(node) => {
        screenRef.current = node;
        if (typeof dropRef === 'function') dropRef(node);
        else if (dropRef) dropRef.current = node;
      }}
      className={screenClassName}
      style={screenStyle.style}
      {...dropHandlers}
    >
      <WindowDragStrip />
      <ConversationDropOverlay active={dropActive} kind={dropKind} />
      {leftSidebarExpandSlot != null ? (
        <div
          {...sidebarToggleProps}
          className={[sidebarToggleProps.className, WINDOW_DRAG_EXEMPT_CLASS]
            .filter(Boolean)
            .join(' ')}
        >
          {leftSidebarExpandSlot}
        </div>
      ) : null}
      {/* Greeting + composer share one keyboard-nav scope (navRootRef); the
          absolutely-positioned sidebar-expand chrome above stays outside it. */}
      <FocusScope
        id={WORKSPACE_FOCUS_SCOPES.chatLanding}
        ref={navRootRef}
        {...stylex.props(stage.scope)}
        onFocus={(event) => {
          if (event.target === event.currentTarget) {
            focusFirstChatLandingOption(event.currentTarget);
          }
        }}
      >
        <div ref={setStageElement} {...stylex.props(stage.root)}>
          <div aria-hidden="true" {...stylex.props(stage.spacer)} />
          <div
            ref={setGroupElement}
            inert={settling}
            aria-hidden={settling || undefined}
            {...stylex.props(stage.group, settling && stage.settling)}
          >
            {topNotice}
            <h1 {...stylex.props(stage.heading)}>{title}</h1>
            {/* The same column as the composer, so the card and the input share edges. */}
            {ambient != null ? (
              <LandingStageContext.Provider value={landingStage}>
                <ConversationColumn>{ambient}</ConversationColumn>
              </LandingStageContext.Provider>
            ) : null}
            {contextSwitch}
          </div>
          <div aria-hidden="true" {...stylex.props(stage.spacer)} />
          {homeNotices != null ? (
            <div ref={setNoticesElement} {...stylex.props(stage.notices)}>
              <ConversationColumn>{homeNotices}</ConversationColumn>
            </div>
          ) : null}
        </div>

        {/* The workspace root owns the native keyboard lift; the composer shell
            supplies only safe-area spacing. Hints stay above the composer. */}
        <div className={getSessionChatInputAreaShellClassName()}>
          <ConversationColumn className={stylex.props(stage.composerColumn).className}>
            {noMachineHint != null ? (
              <div {...stylex.props(stage.hint)}>{noMachineHint}</div>
            ) : null}
            {agentConfigHint != null ? (
              <div {...stylex.props(stage.hint)}>{agentConfigHint}</div>
            ) : null}
            {composer}
          </ConversationColumn>
        </div>
      </FocusScope>
      {cornerAccessory != null ? (
        <div
          data-testid="chat-landing-corner-slot"
          className={[cornerSlotProps.className, WINDOW_DRAG_EXEMPT_CLASS]
            .filter(Boolean)
            .join(' ')}
          style={{
            ...cornerSlotProps.style,
            ...(cornerPlacement.mode === 'hidden'
              ? { visibility: 'hidden' }
              : { bottom: `${cornerPlacement.bottom}px` }),
          }}
        >
          {cornerAccessory}
        </div>
      ) : null}
    </div>
  );
}
