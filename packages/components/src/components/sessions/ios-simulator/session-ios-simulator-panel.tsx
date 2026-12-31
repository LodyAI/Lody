import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type FormEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react';
import { useAtomValue } from 'jotai';
import * as shared from '@lody/shared';
import * as stylex from '@stylexjs/stylex';
import * as Ic from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Combobox } from '@lody/ui/combobox';
import { Dialog } from '@lody/ui/dialog';
import { Field } from '@lody/ui/field';
import { Input } from '@lody/ui/input';
import { Menu } from '@lody/ui/menu';
import { Popover } from '@lody/ui/popover';
import { Separator } from '@lody/ui/separator';
import { Spinner } from '@lody/ui/spinner';
import { Textarea } from '@lody/ui/textarea';
import { Toggle } from '@lody/ui/toggle';
import { ToggleGroup } from '@lody/ui/toggle-group';
import { Toolbar } from '@lody/ui/toolbar';
import { Tooltip } from '@lody/ui/tooltip';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { activeWorkspaceRuntimeAtom, userAtom } from '@/atoms';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { machineOnlineStatusAtomFamily } from '@/atoms/presence';
import { useWindowClipboard } from '@/lib/popup-window-context';
import { saveBytesAsFile } from '@/lib/download-file';
import { toast } from '@/lib/toast';
import { usePopupWindow } from '@/lib/popup-window-portal';
import { protectedPreviewControlDeniedMessage } from '@/lib/workspace-feature';
import * as M from '@/lib/ios-simulator/ios-simulator-model';
import { PreviewDisconnectButton } from '../preview-disconnect-button';
import * as cache from './device-preview-cache';
import {
  IosSimulatorDeviceFrame,
  IosSimulatorViewer,
  type IosSimulatorViewerHandle,
} from './ios-simulator-viewer';

export type IosSimulatorCatalogState =
  | { phase: 'loading' }
  | { phase: 'error'; error: M.SimError }
  | { phase: 'ready'; runtimes: M.SimRuntime[]; devices: M.SimDevice[] };

export type IosSimulatorPanelViewProps = {
  quality?: { onChange: (v: shared.AndroidEmulatorQuality) => void };
  deviceExterior?: { udid: string; geometry: shared.IosSimulatorExterior; imageUrl: string };
  machineName: string;
  blocker: 'upgrade-required' | 'offline' | 'read-only' | null;
  tunnelDisclosure?: boolean;
  catalog: IosSimulatorCatalogState;
  refreshing?: boolean;
  selectedUdid: string | null;
  status: M.SimStatus;
  viewerState?: M.SimViewerState | null;
  viewerReloadKey?: number;
  pendingAction?: 'start' | 'cancel' | 'stop' | null;
  bootExpected?: boolean;
  cacheKey?: string;
  active?: boolean;
  leadingSlot?: ReactNode;
  controlsLayout?: 'toolbar' | 'menu';
  turns?: M.SimTurns;
  viewerRef?: Ref<IosSimulatorViewerHandle>;
  controls?: {
    controlsSupported: boolean;
    unsupportedHint?: string;
    availability: Partial<Record<M.SimControlId, boolean>>;
    pendingControl?: M.SimControlId | null;
    capturing?: boolean;
    canAttach: boolean;
    viewMode: 'device' | 'screen';
    fullscreen: boolean;
    canFullscreen: boolean;
    onControl: (c: shared.DevicePreviewControl) => Promise<boolean> | void;
    onScreenshot: (t: 'attach' | 'save') => void;
    onViewModeChange: (m: 'device' | 'screen') => void;
    onToggleFullscreen: () => void;
  } | null;
  actions: {
    onSelectDevice: (udid: string) => void;
    onPickerOpenChange?: (open: boolean) => void;
    onRefresh: () => void;
    onStart: (device: M.SimDevice) => void;
    onCancel: () => void;
    onStop: () => void;
    onStopAndShutdown?: () => void;
    onRestore: () => void;
    onRetry: () => void;
    onCopyDiagnostics: () => void;
    onViewerStateChange?: (s: M.SimViewerState, d?: M.SimDiagnostics | null) => void;
    onRotationChange?: (turns: M.SimTurns) => void;
    onFullscreenChange?: (fs: boolean) => void;
  };
};

type PanelProps = {
  platform?: 'ios' | 'android';
  session: Pick<shared.SessionMeta, 'id' | 'machineId'>;
  instanceId?: string;
  autoAttachExisting?: boolean;
  active?: boolean;
  leadingSlot?: ReactNode;
  controlsLayout?: 'toolbar' | 'menu';
  onAttachScreenshot?: (file: File) => boolean;
  onTabLabelChange?: (label: string | null) => void;
};
type Icon = ComponentType<{ size?: number | string; className?: string; 'aria-hidden'?: boolean }>;
type StatusKind = 'idle' | 'preparing' | 'direct' | 'remote' | 'interrupted' | 'failed';
type Spec = readonly [
  number,
  M.SimControlId,
  string,
  Icon,
  ('left' | 'right' | 'shake' | 'text' | 'url')?,
];

const ALL = '__all__';
const IDLE: M.SimStatus = { phase: 'idle' };
const STAGES = ['preparing', 'booting', 'connecting'] as const;
const ANDROID_AVAIL: Partial<Record<M.SimControlId, boolean>> = {
  home: true,
  back: true,
  'app-switcher': true,
  'rotate-right': true,
  text: true,
  appearance: true,
};
const GRP = [
  ['navigation', 0],
  ['orientation', 1],
  ['hardware', 2],
  ['input', 2],
] as const;
const ITEMS: readonly Spec[] = [
  [0, 'back', 'back', Ic.RotateCcw],
  [0, 'home', 'home', Ic.House],
  [0, 'app-switcher', 'appSwitcher', Ic.Layers2],
  [0, 'lock', 'lock', Ic.Lock],
  [1, 'rotate-left', 'rotateLeft', Ic.RotateCcw, 'left'],
  [1, 'rotate-right', 'rotateRight', Ic.RotateCw, 'right'],
  [2, 'volume-down', 'volumeDown', Ic.Volume1],
  [2, 'volume-up', 'volumeUp', Ic.Volume2],
  [2, 'action', 'action', Ic.CircleDot],
  [2, 'shake', 'shake', Ic.Vibrate, 'shake'],
  [3, 'software-keyboard', 'toggleKeyboard', Ic.Keyboard],
  [3, 'text', 'typeText', Ic.TextCursorInput, 'text'],
  [3, 'open-url', 'openUrl', Ic.Link, 'url'],
];
const STATUS_IC: Record<StatusKind, Icon | null> = {
  direct: Ic.Monitor,
  remote: Ic.RadioTower,
  preparing: null,
  interrupted: Ic.Link2Off,
  failed: Ic.TriangleAlert,
  idle: Ic.CircleDashed,
};
const STATE_MAP: Record<string, readonly [string, 'r' | 'l' | 'b']> = {
  current: ['previewing', 'l'],
  occupied: ['inUse', 'b'],
  unavailable: ['unavailable', 'b'],
  settling: ['shuttingDown', 'r'],
  booted: ['booted', 'r'],
  booting: ['booting', 'r'],
};
const ERR_KEY: Record<M.SimError['code'], string> = {
  environment: 'xcodeMissing',
  denied: 'unauthorized',
  failed: 'generic',
  occupied: 'occupied',
  timeout: 'timeout',
  unavailable: 'unavailable',
  unsupported: 'unsupported',
};
const BTN_KEY: Record<string, string> = {
  'volume-up': 'volumeUp',
  'volume-down': 'volumeDown',
  home: 'home',
  action: 'action',
};
const DOT = {
  width: 5,
  height: 5,
  borderRadius: 9999,
  background: 'currentColor',
  opacity: 0.45,
} as const;
const cidOf = (c: shared.DevicePreviewControl): M.SimControlId =>
  c.kind === 'button'
    ? c.button
    : c.kind === 'rotate'
      ? c.direction === 'left'
        ? 'rotate-left'
        : 'rotate-right'
      : c.kind;
const appOrigin = () => (typeof window === 'undefined' ? '' : window.location.origin);

const s = stylex.create({
  col: { display: 'flex', flexDirection: 'column' },
  grow: { flexGrow: 1, minHeight: 0, minWidth: 0 },
  row: { display: 'flex', alignItems: 'center', gap: space[1] },
  wrap: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[1.5] },
  ctr: { alignItems: 'center', justifyContent: 'center', textAlign: 'center' },
  root: { height: '100%', backgroundColor: colors.background, color: colors.label },
  stage: { backgroundColor: colors.secondaryBackground },
  bar: {
    boxSizing: 'border-box',
    minWidth: 0,
    padding: space[1.5],
    paddingTop: `calc(${space[1.5]} + var(--safe-area-top, 0px))`,
    containerType: 'inline-size',
  },
  ellip: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  dim: { flexShrink: 0, color: colors.secondaryLabel },
  rSt: {
    flexShrink: 0,
    marginInlineStart: 'auto',
    paddingInlineStart: space[2],
    fontSize: text.footnoteSize,
    color: colors.tertiaryLabel,
  },
  live: { color: colors.accent },
  word: { display: { default: 'inline', '@container (max-width: 360px)': 'none' } },
  slot: {
    width: '100%',
    height: '100%',
    padding: space[4],
    overflow: 'hidden',
    backgroundColor: colors.wellBackground,
    boxShadow: shadow.inset,
  },
  txt: { margin: 0, overflowWrap: 'anywhere' },
  hd: {
    fontWeight: 600,
    color: colors.label,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
  },
  devHd: {
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    letterSpacing: text.controlTracking,
  },
  sub: { fontSize: text.footnoteSize, lineHeight: '18px', color: colors.secondaryLabel },
  raw: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
    maxWidth: '22rem',
  },
  stCur: { color: colors.label, fontWeight: 500 },
  list: { margin: 0, padding: 0, listStyle: 'none' },
  disclosure: {
    paddingInline: space[2],
    paddingBottom: space[1.5],
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    textAlign: 'start',
  },
});

const btn = (
  ch: ReactNode,
  onClick: () => void,
  v: 'primary' | 'secondary' | 'ghost' = 'secondary',
  dis = false,
  mini = false
) => (
  <Button type="button" variant={v} size={mini ? 'mini' : 'small'} disabled={dis} onClick={onClick}>
    {ch}
  </Button>
);
const ibtn = (label: string, ic: ReactNode, onClick?: () => void, dis?: boolean) => (
  <Button
    type="button"
    variant="ghost"
    size="small"
    icon
    aria-label={label}
    disabled={dis}
    onClick={onClick}
  >
    {ic}
  </Button>
);
const sec = (label: string, ch?: ReactNode, key?: string) => (
  <Menu.Group key={key}>
    <Menu.GroupLabel>{label}</Menu.GroupLabel>
    {ch}
  </Menu.Group>
);
const tip = (label: string, render: ReactElement) => (
  <Tooltip.Root>
    <Tooltip.Trigger render={render} />
    <Tooltip.Content>{label}</Tooltip.Content>
  </Tooltip.Root>
);
const mi = (
  k: string,
  label: string,
  onClick: () => void,
  ic?: Icon | ReactElement,
  dis?: boolean
) => (
  <Menu.Item key={k} icon={ic} disabled={dis} onClick={onClick}>
    {label}
  </Menu.Item>
);
function tbtn(
  label: string,
  G: Icon,
  onClick?: () => void,
  menu?: ReactNode,
  dis?: boolean,
  key?: string
) {
  const b = (
    <Toolbar.Button
      render={ibtn(
        label,
        <G size="100%" aria-hidden />,
        menu ? undefined : onClick,
        menu ? undefined : dis
      )}
    />
  );
  const tr = tip(label, menu ? <Menu.Trigger disabled={dis} render={b} /> : b);
  return menu ? (
    <Menu.Root key={key}>
      {tr}
      <Menu.Content align="end">{menu}</Menu.Content>
    </Menu.Root>
  ) : (
    <span key={key} style={{ display: 'contents' }}>
      {tr}
    </span>
  );
}

function ControlsBar(
  p: NonNullable<IosSimulatorPanelViewProps['controls']> & {
    layout: 'toolbar' | 'menu';
    onOpenInput: (k: 'text' | 'url') => void;
    quality?: { onChange: (v: shared.AndroidEmulatorQuality) => void; disabled?: boolean } | null;
  }
) {
  const { t } = useTranslation();
  const tc = (k: string) => t(`sessions.iosSimulator.controls.${k}`);
  const isAndroid = cache.useDevicePreviewPlatform() === 'android';
  const rowRef = useRef<HTMLDivElement>(null);
  const [rank, setRank] = useState(2);

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row || typeof ResizeObserver === 'undefined') return undefined;
    const obs = new ResizeObserver(
      ([e]) => e && setRank(e.contentRect.width > 520 ? 2 : e.contentRect.width > 380 ? 1 : 0)
    );
    obs.observe(row);
    return () => obs.disconnect();
  }, []);

  const groups = GRP.map(([id, minRank], gi) => ({
    id,
    label: tc(id),
    minRank,
    items: ITEMS.filter(
      ([g, cid]) =>
        g === gi && (isAndroid ? p.availability[cid] : cid !== 'back' || p.availability.back)
    ).map(([, cid, k, icon, act]) => ({
      id: cid,
      icon,
      label:
        cid === 'back'
          ? t('sessions.devicePreview.back')
          : isAndroid && cid === 'rotate-right'
            ? t('sessions.devicePreview.rotate')
            : tc(k),
      dis: !p.controlsSupported || !p.availability[cid] || p.pendingControl === cid,
      run: () =>
        act === 'text' || act === 'url'
          ? p.onOpenInput(act)
          : void p.onControl(
              act === 'left' || act === 'right'
                ? { kind: 'rotate', direction: act }
                : act === 'shake'
                  ? { kind: 'shake' }
                  : { kind: 'button', button: cid as M.SimButton }
            ),
    })),
  })).filter((g) => g.items.length > 0);

  const appOff =
    !p.controlsSupported || !p.availability.appearance || p.pendingControl === 'appearance';
  const appLabel = tc('appearance');
  const appItems = (
    [
      ['light', Ic.Sun],
      ['dark', Ic.Moon],
    ] as const
  ).map(([m, ic]) =>
    mi(m, tc(m), () => void p.onControl({ kind: 'appearance', appearance: m }), ic, appOff)
  );
  const shotOff = !p.controlsSupported || Boolean(p.capturing);
  const shotItems = (
    <>
      {mi(
        'att',
        tc('screenshotAttach'),
        () => p.onScreenshot('attach'),
        Ic.Paperclip,
        shotOff || !p.canAttach
      )}
      {mi('sav', tc('screenshotSave'), () => p.onScreenshot('save'), Ic.Download, shotOff)}
    </>
  );
  const frameLabel = tc('deviceFrame');
  const fsLabel = tc(p.fullscreen ? 'exitFullscreen' : 'fullscreen');
  const FsIc = p.fullscreen ? Ic.Minimize : Ic.Maximize;
  const qGroup = p.quality
    ? sec(
        t('sessions.androidEmulator.quality.label'),
        (['saver', 'balanced', 'clear'] as const).map((v) =>
          mi(
            v,
            t(`sessions.androidEmulator.quality.${v}`),
            () => p.quality?.onChange(v),
            undefined,
            p.quality?.disabled
          )
        )
      )
    : null;
  const rGrp = (g: (typeof groups)[number]) =>
    sec(
      g.label,
      g.items.map((c) => mi(c.id, c.label, c.run, c.icon, c.dis)),
      g.id
    );
  const folds = p.controlsSupported && rank < 2;
  const renderMenu = (full: boolean) => (
    <>
      {full && !p.controlsSupported && p.unsupportedHint && sec(p.unsupportedHint)}
      {(full || folds) && groups.filter((g) => full || rank < g.minRank).map(rGrp)}
      {(full || folds) && sec(appLabel, appItems)}
      {full && sec(tc('screenshot'), shotItems)}
      {full &&
        sec(
          tc('view'),
          <>
            <Menu.CheckboxItem
              checked={p.viewMode === 'device'}
              onCheckedChange={(c) => p.onViewModeChange(c ? 'device' : 'screen')}
            >
              {frameLabel}
            </Menu.CheckboxItem>
            {p.canFullscreen &&
              mi('fs', fsLabel, p.onToggleFullscreen, <FsIc size="100%" aria-hidden />)}
          </>
        )}
      {qGroup}
    </>
  );

  if (p.layout === 'menu')
    return (
      <Menu.Root>
        <Menu.Trigger render={ibtn(tc('more'), <Ic.Ellipsis size="100%" aria-hidden />)} />
        <Menu.Content align="end">{renderMenu(true)}</Menu.Content>
      </Menu.Root>
    );

  return (
    <div
      ref={rowRef}
      {...stylex.props(s.row)}
      style={{ boxSizing: 'border-box', minWidth: 0, padding: '0 6px 6px' }}
      data-testid="ios-simulator-controls"
    >
      <Tooltip.Provider delay={350}>
        <Toolbar.Root aria-label={tc('label')} {...stylex.props(s.grow)}>
          {p.controlsSupported ? (
            groups
              .filter((g) => rank >= g.minRank)
              .map((g, i) => (
                <span key={g.id} style={{ display: 'contents' }}>
                  {i > 0 && <Toolbar.Separator />}
                  <Toolbar.Group aria-label={g.label}>
                    {g.items.map((c) => tbtn(c.label, c.icon, c.run, undefined, c.dis, c.id))}
                  </Toolbar.Group>
                </span>
              ))
          ) : (
            <span {...stylex.props(s.ellip, s.sub)}>{p.unsupportedHint}</span>
          )}
          {p.controlsSupported && !folds && tbtn(appLabel, Ic.SunMoon, undefined, appItems)}
          {(folds || qGroup) && tbtn(tc('moreControls'), Ic.Ellipsis, undefined, renderMenu(false))}
          <span {...stylex.props(s.grow)} />
          {tbtn(tc('screenshot'), Ic.Camera, undefined, shotItems, shotOff)}
          {tip(
            frameLabel,
            <Toolbar.Button
              render={
                <Toggle
                  size="small"
                  icon
                  aria-label={frameLabel}
                  pressed={p.viewMode === 'device'}
                  onPressedChange={(on) => p.onViewModeChange(on ? 'device' : 'screen')}
                >
                  <Ic.Smartphone size="100%" aria-hidden />
                </Toggle>
              }
            />
          )}
          {p.canFullscreen && tbtn(fsLabel, FsIc, p.onToggleFullscreen)}
        </Toolbar.Root>
      </Tooltip.Provider>
    </div>
  );
}

function InputDialog(p: {
  kind: 'text' | 'url' | null;
  deviceName: string;
  busy?: boolean;
  onClose: () => void;
  onSubmit: (k: 'text' | 'url', v: string) => Promise<boolean> | void;
}) {
  const { readTextFromClipboard } = useWindowClipboard();
  const { t } = useTranslation();
  const ti = (k: string, v?: Record<string, unknown>) => t(`sessions.iosSimulator.input.${k}`, v);
  const fieldId = useId();
  const [st, setSt] = useState({ v: '', t: false, p: false });
  const refused = useRef<{ kind: 'text' | 'url'; v: string } | null>(null);
  useEffect(() => {
    if (p.kind !== null)
      setSt({ v: refused.current?.kind === p.kind ? refused.current.v : '', t: false, p: false });
  }, [p.kind]);

  const isUrl = p.kind === 'url';
  const prob =
    p.kind === 'text'
      ? M.validateIosSimulatorText(st.v)
      : isUrl
        ? M.validateIosSimulatorUrl(st.v)
        : null;
  const err =
    prob === 'too-long'
      ? ti(isUrl ? 'urlTooLong' : 'textTooLong', {
          count: isUrl ? M.IOS_SIMULATOR_URL_MAX_LENGTH : M.IOS_SIMULATOR_TEXT_MAX_LENGTH,
        })
      : prob === 'invalid'
        ? ti('urlInvalid')
        : prob === 'scheme'
          ? ti('urlScheme')
          : null;
  const pre = isUrl ? 'url' : 'text';
  const onChange = (e: { target: { value: string } }) =>
    setSt((x) => ({ ...x, v: e.target.value }));
  const onBlur = () => setSt((x) => ({ ...x, t: true }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSt((x) => ({ ...x, t: true }));
    if (!p.kind || prob !== null || p.busy) return;
    const { kind } = p;
    const sent = p.onSubmit(kind, isUrl ? st.v.trim() : st.v);
    refused.current = null;
    p.onClose();
    // The control reports its own failure; the next open starts from what was refused.
    if ((await sent) === false) refused.current = { kind, v: st.v };
  };

  return (
    <Dialog.Root open={p.kind !== null} onOpenChange={(o) => !o && p.onClose()}>
      <Dialog.Content>
        <Dialog.Header>
          <Dialog.Title>{ti(`${pre}Title`, { device: p.deviceName })}</Dialog.Title>
          <Dialog.Description>{ti(`${pre}Description`)}</Dialog.Description>
        </Dialog.Header>
        <form {...stylex.props(s.col)} style={{ gap: 12 }} onSubmit={(e) => void submit(e)}>
          <Field.Root invalid={st.t && err !== null}>
            <Field.Label htmlFor={fieldId}>{ti(`${pre}Label`)}</Field.Label>
            {isUrl ? (
              <Input
                id={fieldId}
                autoFocus
                value={st.v}
                onChange={onChange}
                onBlur={onBlur}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                inputMode="url"
                placeholder="https://example.com"
              />
            ) : (
              <Textarea
                id={fieldId}
                autoFocus
                value={st.v}
                onChange={onChange}
                onBlur={onBlur}
                rows={4}
                resize="vertical"
              />
            )}
            {st.t && err && <Field.Error match>{err}</Field.Error>}
          </Field.Root>
          {p.kind === 'text' && (
            <div
              {...stylex.props(s.row, s.raw)}
              style={{ justifyContent: 'space-between', maxWidth: 'none' }}
            >
              {btn(
                <>
                  <Ic.ClipboardPaste size={12} aria-hidden />
                  {ti(st.p ? 'pasteFailed' : 'paste')}
                </>,
                () =>
                  void readTextFromClipboard().then((c) =>
                    setSt((x) => ({ ...x, p: c === null, v: c !== null ? x.v + c : x.v }))
                  ),
                'ghost',
                false,
                true
              )}
              <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                {st.v.length} / {M.IOS_SIMULATOR_TEXT_MAX_LENGTH}
              </span>
            </div>
          )}
          <Dialog.Footer>
            <Dialog.Close render={<Button type="button" variant="secondary" size="small" />}>
              {t('common.cancel')}
            </Dialog.Close>
            <Button
              type="submit"
              variant="primary"
              size="small"
              disabled={Boolean(p.busy) || prob === 'empty'}
            >
              {ti(isUrl ? 'open' : 'type')}
            </Button>
          </Dialog.Footer>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

export function IosSimulatorPanelView(p: IosSimulatorPanelViewProps) {
  const { t } = useTranslation();
  const ts = (k: string, v?: Record<string, string>) => t(`sessions.iosSimulator.${k}`, v);
  const isAndroid = cache.useDevicePreviewPlatform() === 'android';
  const [query, setQuery] = useState('');
  const [rtFilter, setRtFilter] = useState<string | null>(null);
  const [inputKind, setInputKind] = useState<'text' | 'url' | null>(null);

  const {
    catalog,
    status,
    blocker,
    machineName,
    selectedUdid,
    actions,
    controls = null,
    controlsLayout = 'toolbar',
    viewerState = null,
    pendingAction = null,
  } = p;
  const runtimes = catalog.phase === 'ready' ? catalog.runtimes : [];
  const devices = catalog.phase === 'ready' ? catalog.devices : [];
  const statusUdid = M.statusUdid(status);
  const selected = devices.find((d) => d.udid === selectedUdid) ?? null;
  const statusDevice = statusUdid ? (devices.find((d) => d.udid === statusUdid) ?? null) : null;
  const busy = pendingAction !== null;
  const bezel = (controls?.viewMode ?? 'device') === 'device';
  const ctrlProps = controls
    ? {
        ...controls,
        onOpenInput: setInputKind,
        quality:
          p.quality && status.phase === 'ready'
            ? { onChange: p.quality.onChange, disabled: busy }
            : null,
      }
    : null;

  const allGroups = M.groupIosSimulatorDevices(devices, runtimes);
  const rts = allGroups.map((g) => g.runtime);
  const effRt = rtFilter && rts.some((r) => r.key === rtFilter) ? rtFilter : null;
  const toks = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filteredGroups =
    !effRt && !toks.length
      ? allGroups
      : allGroups
          .filter((g) => !effRt || g.runtime.key === effRt)
          .map((g) => ({
            ...g,
            devices: toks.length
              ? g.devices.filter((d) =>
                  toks.every((tok) => `${d.name} ${g.runtime.name}`.toLowerCase().includes(tok))
                )
              : g.devices,
          }))
          .filter((g) => g.devices.length > 0);

  const stopBtn = (size: 'small' | 'mini', testId?: string) => (
    <PreviewDisconnectButton
      size={size}
      primaryLabel={ts('action.stop')}
      menuAriaLabel={ts('action.stopOptions')}
      disconnectOnlyLabel={ts('action.stopPreviewOnly')}
      disconnectAndTerminateLabel={
        isAndroid
          ? t('sessions.androidEmulator.action.stopAndShutdown')
          : ts('action.stopAndShutdown')
      }
      disabled={busy}
      onDisconnectOnly={actions.onStop}
      onDisconnectAndTerminate={actions.onStopAndShutdown}
      testId={testId}
    />
  );
  const msg = (title: string, detail?: string, ch?: ReactNode, raw?: string) => (
    <div
      {...stylex.props(s.col, s.grow, s.ctr)}
      style={{ boxSizing: 'border-box', gap: 12, padding: 24 }}
      role="status"
      aria-live="polite"
    >
      <div {...stylex.props(s.col, s.ctr)} style={{ gap: 4, maxWidth: '22rem' }}>
        <p {...stylex.props(s.txt, s.hd)}>{title}</p>
        {detail && <p {...stylex.props(s.txt, s.sub)}>{detail}</p>}
      </div>
      {ch && <div {...stylex.props(s.wrap, s.ctr)}>{ch}</div>}
      {raw && <p {...stylex.props(s.txt, s.raw)}>{M.redactIosSimulatorText(raw)}</p>}
    </div>
  );
  const slot = (dev: M.SimDevice | null, ch: ReactNode) => {
    const ext = p.deviceExterior?.udid === dev?.udid ? p.deviceExterior : undefined;
    return (
      <IosSimulatorDeviceFrame
        exterior={ext}
        screenAspect={M.getIosSimulatorAspectRatio(dev?.family)}
        turns={0}
        bezel={bezel && Boolean(ext)}
      >
        <div
          {...stylex.props(s.col, s.ctr, s.slot)}
          style={{ boxSizing: 'border-box', gap: 12 }}
          data-testid="ios-simulator-slot"
        >
          {ch}
        </div>
      </IosSimulatorDeviceFrame>
    );
  };
  const errCopy = (err: M.SimError) => {
    if (err.code === 'environment' && isAndroid) {
      return [
        t('sessions.androidEmulator.environmentTitle'),
        t('sessions.androidEmulator.environmentDetail'),
      ] as const;
    }
    const key = Object.hasOwn(ERR_KEY, err.code) ? ERR_KEY[err.code] : 'generic';
    return [ts(`error.${key}`, { machine: machineName }), ts(`error.${key}Detail`)] as const;
  };
  const copyBtn = (mini = false) =>
    btn(
      <>
        <Ic.Copy size={mini ? 12 : 14} aria-hidden />
        {ts('connection.copyDiagnostics')}
      </>,
      actions.onCopyDiagnostics,
      'ghost',
      false,
      mini
    );
  const refreshBtn = btn(
    ts('action.refresh'),
    actions.onRefresh,
    'secondary',
    Boolean(p.refreshing)
  );
  const glyphBox = (ch: ReactNode) => (
    <span {...stylex.props(s.row, s.ctr)} style={{ width: 14, height: 14, flexShrink: 0 }}>
      {ch}
    </span>
  );

  const kind: StatusKind =
    status.phase === 'ready'
      ? viewerState === 'disconnected' || viewerState === 'error'
        ? 'interrupted'
        : status.transport === 'local'
          ? 'direct'
          : 'remote'
      : status.phase === 'closed'
        ? 'interrupted'
        : status.phase;
  const StatusIc = STATUS_IC[kind];
  const word = ts(`connection.${kind}`);
  const popTitle =
    kind === 'preparing' && status.phase === 'preparing'
      ? ts(`stage.${status.stage === 'booting' ? 'bootingDevice' : status.stage}`)
      : ts(
          `connection.${kind === 'direct' || kind === 'remote' ? 'previewingTitle' : `${kind}Title`}`,
          { device: statusDevice?.name ?? ts('connection.thisDevice') }
        );
  const showDiag =
    catalog.phase === 'error' ||
    kind === 'failed' ||
    (status.phase === 'ready' && (viewerState === 'error' || viewerState === 'disconnected'));

  const stage = (): ReactNode => {
    if (blocker === 'read-only') {
      return msg(protectedPreviewControlDeniedMessage(t));
    }
    if (blocker) {
      const pre = blocker === 'upgrade-required' ? 'upgrade' : 'offline';
      return msg(ts(`blocker.${pre}Title`, { machine: machineName }), ts(`blocker.${pre}Detail`));
    }
    if (catalog.phase === 'loading')
      return msg(
        ts('catalog.loading', { machine: machineName }),
        undefined,
        <Spinner size="small" label={null} />
      );
    if (catalog.phase === 'error') {
      const [et, ed] = errCopy(catalog.error);
      return msg(
        et,
        ed,
        <>
          {refreshBtn}
          {copyBtn()}
        </>,
        catalog.error.message
      );
    }
    if (!devices.length)
      return msg(
        ts('catalog.emptyTitle', { machine: machineName }),
        isAndroid ? t('sessions.androidEmulator.emptyDetail') : ts('catalog.emptyDetail'),
        refreshBtn
      );

    const onStatus = statusUdid !== null && statusUdid === selectedUdid;
    if (onStatus && status.phase === 'ready') {
      return (
        <div {...stylex.props(s.col, s.grow)}>
          {(viewerState === 'disconnected' || viewerState === 'error') && (
            <div
              {...stylex.props(s.txt, s.sub, s.wrap, s.ctr)}
              style={{ gap: 8, padding: '12px 16px 0' }}
              role="status"
            >
              {ts(viewerState === 'error' ? 'viewer.error' : 'viewer.disconnected')}
              {btn(ts('action.restore'), actions.onRestore, 'secondary', false, true)}
            </div>
          )}
          <IosSimulatorViewer
            key={`${status.operationId}:${p.viewerReloadKey ?? 0}:${controlsLayout}`}
            ref={p.viewerRef}
            cacheKey={p.cacheKey}
            alreadyReady={viewerState === 'ready'}
            viewerUrl={status.viewerUrl}
            viewerOrigin={status.viewerOrigin}
            operationId={status.operationId}
            title={ts('viewerTitle', { device: statusDevice?.name ?? '' })}
            family={statusDevice?.family}
            turns={p.turns ?? 0}
            rotateWithDevice={controlsLayout !== 'menu'}
            bezel={bezel}
            visible={p.active ?? true}
            onStateChange={actions.onViewerStateChange ?? (() => {})}
            onRotationChange={actions.onRotationChange}
            onFullscreenChange={actions.onFullscreenChange}
            onPressButton={
              controls?.controlsSupported
                ? (button) => void controls.onControl({ kind: 'button', button })
                : undefined
            }
            isPressAvailable={(b) =>
              Boolean(controls?.availability[b]) && controls?.pendingControl !== b
            }
            buttonLabel={(b) => ts(`hardware.${BTN_KEY[b] ?? 'side'}`)}
          />
        </div>
      );
    }
    if (onStatus && (status.phase === 'preparing' || status.phase === 'closed')) {
      const prep = status.phase === 'preparing';
      const steps = prep
        ? STAGES.filter(
            (st) => (p.bootExpected ?? false) || st !== 'booting' || status.stage === 'booting'
          )
        : [];
      const idx = prep ? steps.indexOf(status.stage) : -1;
      return slot(
        statusDevice,
        <>
          <p {...stylex.props(s.txt, s.hd, s.devHd)}>{statusDevice?.name}</p>
          {prep ? (
            <>
              <ol {...stylex.props(s.col, s.list)} style={{ gap: 6, textAlign: 'start' }}>
                {steps.map((step, i) => (
                  <li
                    key={step}
                    {...stylex.props(s.row, s.sub, i === idx && s.stCur)}
                    style={{ gap: 8 }}
                    aria-current={i === idx ? 'step' : undefined}
                  >
                    {glyphBox(
                      i < idx ? (
                        <Ic.Check size={14} aria-hidden />
                      ) : i === idx ? (
                        <Spinner size="small" label={null} />
                      ) : (
                        <span style={DOT} />
                      )
                    )}
                    {ts(`stage.${step === 'booting' ? 'bootingDevice' : step}`)}
                  </li>
                ))}
              </ol>
              {btn(
                ts('action.cancel'),
                actions.onCancel,
                'secondary',
                !status.operationId || pendingAction === 'cancel'
              )}
            </>
          ) : (
            <>
              <p {...stylex.props(s.txt, s.sub)}>
                {ts('closed.detail')} {ts('interrupted.stillRunning')}
              </p>
              {status.message && (
                <p {...stylex.props(s.txt, s.raw)}>{M.redactIosSimulatorText(status.message)}</p>
              )}
              {btn(ts('action.restore'), actions.onRestore, 'primary', busy)}
            </>
          )}
        </>
      );
    }
    if (status.phase === 'failed' && (statusUdid === null || statusUdid === selectedUdid)) {
      const [et, ed] = errCopy(status.error);
      return msg(
        et,
        ed,
        <>
          {status.error.code !== 'denied' &&
            status.error.code !== 'unsupported' &&
            btn(ts('action.retry'), actions.onRetry, 'primary', busy)}
          {status.error.code === 'timeout' &&
            status.operationId &&
            btn(ts('action.stop'), actions.onStop, 'secondary', busy)}
          {copyBtn()}
        </>,
        status.error.message
      );
    }
    if (!selected) return msg(ts('choose.title'), ts('choose.detail'));

    const act = M.getIosSimulatorDeviceAction(selected, status);
    const rt = runtimes.find((r) => r.key === selected.runtimeKey);
    const canStart = act.kind === 'preview' || act.kind === 'start-and-preview';
    const switching =
      statusDevice &&
      statusDevice.udid !== selected.udid &&
      (status.phase === 'ready' || status.phase === 'preparing');
    const [sk] = STATE_MAP[canStart ? selected.state : act.kind] ?? ['shutdown', 'r'];
    const blocked =
      act.kind === 'occupied'
        ? ts('occupied.anonymous')
        : act.kind === 'unavailable'
          ? (act.reason ?? ts('unavailable.detail'))
          : act.kind === 'settling'
            ? ts('settling.detail')
            : null;
    return slot(
      selected,
      <>
        <div {...stylex.props(s.col, s.ctr)} style={{ gap: 4, maxWidth: '22rem' }}>
          <p {...stylex.props(s.txt, s.hd, s.devHd)}>{selected.name}</p>
          <p {...stylex.props(s.txt, s.sub)}>
            {[rt?.name, ts(`state.${sk}`)].filter(Boolean).join(' · ')}
          </p>
        </div>
        {canStart &&
          btn(
            ts(act.kind === 'start-and-preview' ? 'action.startAndPreview' : 'action.preview'),
            () => actions.onStart(selected),
            'primary',
            busy
          )}
        {blocked && <p {...stylex.props(s.txt, s.sub)}>{blocked}</p>}
        {switching && (
          <>
            {canStart && (
              <p {...stylex.props(s.txt, s.sub)}>
                {ts('switching.detail', { device: statusDevice.name })}
              </p>
            )}
            {btn(
              ts('switching.back', { device: statusDevice.name }),
              () => actions.onSelectDevice(statusDevice.udid),
              'ghost'
            )}
          </>
        )}
      </>
    );
  };

  const ph = ts('picker.placeholder');
  const sl = ts('picker.search');
  const pickerSearch = (
    <div>
      <div {...stylex.props(s.row)}>
        <span {...stylex.props(s.grow)}>
          <Combobox.Search aria-label={sl} placeholder={sl} />
        </span>
        {ibtn(ts('picker.refresh'), <Ic.RefreshCw />, actions.onRefresh, p.refreshing)}
      </div>
      {rts.length > 1 && (
        <div style={{ paddingBottom: 6 }}>
          <ToggleGroup
            size="mini"
            shape="pill"
            wrap
            aria-label={ts('picker.runtimeFilter')}
            value={[effRt ?? ALL]}
            onValueChange={([n]) => setRtFilter(!n || n === ALL ? null : n)}
          >
            <Toggle value={ALL}>{ts('picker.allRuntimes')}</Toggle>
            {rts.map((r) => (
              <Toggle key={r.key} value={r.key}>
                {r.name}
              </Toggle>
            ))}
          </ToggleGroup>
        </div>
      )}
    </div>
  );
  const statusTrigger = (
    <Button
      type="button"
      variant="ghost"
      size="small"
      tone={kind === 'failed' ? 'destructive' : 'neutral'}
      aria-label={ts('connection.statusLabel', { status: word })}
      data-testid="ios-simulator-status-trigger"
    >
      {glyphBox(
        StatusIc ? <StatusIc size="100%" aria-hidden /> : <Spinner size="small" label={null} />
      )}
      <span {...stylex.props(s.word)}>{word}</span>
    </Button>
  );

  return (
    <div {...stylex.props(s.col, s.grow, s.root)} data-testid="ios-simulator-panel">
      <div {...stylex.props(s.row, s.bar)}>
        {p.leadingSlot}
        <div {...stylex.props(s.row, s.grow)}>
          <Combobox.Root
            items={allGroups}
            filteredItems={filteredGroups}
            value={selected}
            disabled={blocker !== null || catalog.phase !== 'ready' || !devices.length}
            inputValue={query}
            onInputValueChange={setQuery}
            itemToStringLabel={(d: M.SimDevice) => d.name}
            isItemEqualToValue={(a: M.SimDevice, b: M.SimDevice) => a.udid === b.udid}
            onValueChange={(d: M.SimDevice | null) => d && actions.onSelectDevice(d.udid)}
            onOpenChange={(o) => {
              if (!o) setQuery('');
              actions.onPickerOpenChange?.(o);
            }}
          >
            <Combobox.Button
              size="small"
              aria-label={ts('picker.label')}
              placeholder={ph}
              style={{ minWidth: 0, maxWidth: '100%', flexShrink: 1 }}
            >
              {(dev: M.SimDevice | null) =>
                dev ? (
                  <span style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
                    <span {...stylex.props(s.ellip)}>{dev.name}</span>
                    <span {...stylex.props(s.dim)}>
                      {runtimes.find((r) => r.key === dev.runtimeKey)?.name ?? ''}
                    </span>
                  </span>
                ) : (
                  ph
                )
              }
            </Combobox.Button>
            <Combobox.Content
              align="start"
              search={pickerSearch}
              empty={<Combobox.Empty>{ts('picker.noMatch')}</Combobox.Empty>}
            >
              {(g: { runtime: M.SimRuntime; devices: M.SimDevice[] }) => (
                <Combobox.Group key={g.runtime.key} items={g.devices}>
                  <Combobox.GroupLabel>{g.runtime.name}</Combobox.GroupLabel>
                  {g.devices.map((dev) => {
                    const ak = M.getIosSimulatorDeviceAction(dev, status).kind;
                    const [k, tone] = STATE_MAP[
                      ak === 'preview' || ak === 'start-and-preview' ? dev.state : ak
                    ] ?? ['shutdown', 'r'];
                    return (
                      <Combobox.Item key={dev.udid} value={dev}>
                        {dev.name}
                        <span
                          {...stylex.props(s.rSt, tone === 'l' && s.live, tone === 'b' && s.dim)}
                        >
                          {ts(`state.${k}`)}
                        </span>
                      </Combobox.Item>
                    );
                  })}
                </Combobox.Group>
              )}
            </Combobox.Content>
          </Combobox.Root>
        </div>
        {blocker === null && (
          <div style={{ display: 'flex', flexShrink: 0, marginInlineStart: 'auto' }}>
            <Popover.Root>
              <Popover.Trigger render={statusTrigger} />
              <Popover.Content align="end">
                <div {...stylex.props(s.col)} style={{ gap: 8, width: '17rem' }}>
                  <Popover.Title {...stylex.props(s.txt, s.hd)}>{popTitle}</Popover.Title>
                  <Popover.Description {...stylex.props(s.txt, s.sub)}>
                    {ts(`connection.${kind}Detail`)}
                  </Popover.Description>
                  {(kind === 'direct' || kind === 'remote' || kind === 'interrupted') && (
                    <ul {...stylex.props(s.col, s.sub, s.list)} style={{ gap: 4 }}>
                      <li>{ts('connection.controlFact')}</li>
                      <li>{ts('connection.stopFact')}</li>
                    </ul>
                  )}
                  {(showDiag ||
                    kind === 'preparing' ||
                    status.phase === 'ready' ||
                    kind === 'interrupted') && <Separator />}
                  <div {...stylex.props(s.wrap)} style={{ justifyContent: 'flex-end' }}>
                    {showDiag && <span style={{ marginInlineEnd: 'auto' }}>{copyBtn(true)}</span>}
                    {kind === 'preparing' &&
                      btn(
                        ts('action.cancel'),
                        actions.onCancel,
                        'secondary',
                        !(status.phase === 'preparing' && status.operationId) ||
                          pendingAction === 'cancel',
                        true
                      )}
                    {status.phase === 'ready' && stopBtn('mini')}
                    {kind === 'interrupted' &&
                      btn(ts('action.restore'), actions.onRestore, 'primary', busy, true)}
                    {kind === 'failed' &&
                      btn(ts('action.retry'), actions.onRetry, 'primary', busy, true)}
                  </div>
                </div>
              </Popover.Content>
            </Popover.Root>
          </div>
        )}
        {status.phase === 'ready' &&
          blocker === null &&
          stopBtn('small', 'device-preview-disconnect-button')}
        {ctrlProps && controlsLayout === 'menu' && <ControlsBar layout="menu" {...ctrlProps} />}
      </div>
      {p.tunnelDisclosure && (
        <p
          {...stylex.props(s.txt, s.disclosure)}
          role="note"
          data-testid="device-preview-tunnel-disclosure"
        >
          {t(
            'sessions.devicePreview.tunnelDisclosure',
            'Preview video and controls pass through the relay or tunnel service and are not end-to-end encrypted.'
          )}
        </p>
      )}
      {ctrlProps && controlsLayout === 'toolbar' && <ControlsBar layout="toolbar" {...ctrlProps} />}
      <div {...stylex.props(s.col, s.grow, s.stage)}>{stage()}</div>
      {controls && (
        <InputDialog
          kind={inputKind}
          deviceName={statusDevice?.name ?? ts('connection.thisDevice')}
          busy={controls.pendingControl === 'text' || controls.pendingControl === 'open-url'}
          onClose={() => setInputKind(null)}
          onSubmit={(k, v) =>
            controls.onControl(
              k === 'url' ? { kind: 'open-url', url: v } : { kind: 'text', text: v }
            )
          }
        />
      )}
    </div>
  );
}

const initState = (isAndroid: boolean) => ({
  catalog: { phase: 'loading' } as IosSimulatorCatalogState,
  refreshing: false,
  status: IDLE as M.SimStatus,
  viewerState: null as M.SimViewerState | null,
  viewerDiagnostics: null as M.SimDiagnostics | null,
  viewerReloadKey: 0,
  fullscreen: false,
  pendingAction: null as 'start' | 'cancel' | 'stop' | null,
  bootExpected: false,
  chosenUdid: null as string | null,
  turns: 0 as M.SimTurns,
  viewMode: (isAndroid ? 'screen' : 'device') as 'device' | 'screen',
  pendingControl: null as M.SimControlId | null,
  capturing: false,
});
type PanelState = ReturnType<typeof initState>;

export function SessionDevicePreviewPanel(props: PanelProps) {
  const user = useAtomValue(userAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const platform = props.platform ?? 'ios';
  const instanceSuffix = props.instanceId ? `:${props.instanceId}` : '';
  const key = `${platform}:${user?.id}:${runtime?.workspaceId}:${props.session.id}${instanceSuffix}:${props.session.machineId}`;
  return (
    <cache.DevicePreviewPlatformContext.Provider value={platform}>
      <PanelController key={key} {...props} />
    </cache.DevicePreviewPlatformContext.Provider>
  );
}

export const SessionIosSimulatorPanel = (props: PanelProps) => (
  <SessionDevicePreviewPanel {...props} platform="ios" />
);

function PanelController(p: PanelProps) {
  const { writeTextToClipboard } = useWindowClipboard();
  const {
    session,
    platform = 'ios',
    instanceId,
    autoAttachExisting = true,
    active = true,
    leadingSlot,
    controlsLayout = 'toolbar',
    onAttachScreenshot,
    onTabLabelChange,
  } = p;
  const popupWindow = usePopupWindow();
  const ownerDocument =
    popupWindow?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  const { t } = useTranslation();
  const ts = (k: string, v?: Record<string, string>) => t(`sessions.iosSimulator.${k}`, v);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const user = useAtomValue(userAtom);
  const machine = useAtomValue(getMachineMetaByIdAtomFamily(session.machineId));
  const machineOnline = useAtomValue(machineOnlineStatusAtomFamily(session.machineId));
  const isLocal = useAtomValue(localMachineIdAtom) === session.machineId;
  const isAndroid = platform === 'android';
  const availability = isAndroid
    ? shared.machineSupportsAndroidEmulatorProtocol(machine)
      ? 'available'
      : 'upgrade-required'
    : M.getIosSimulatorPanelAvailability(machine, runtime?.contentMode);
  const controlsSupported = isAndroid
    ? shared.machineSupportsAndroidEmulatorProtocol(machine)
    : shared.machineSupportsIosSimulatorControls(machine);
  const supportsShutdown = isAndroid
    ? shared.machineSupportsAndroidEmulatorShutdown(machine)
    : shared.machineSupportsIosSimulatorShutdown(machine);
  const supportsQuality = isAndroid && shared.machineSupportsAndroidEmulatorQuality(machine);
  const supportsExterior = !isAndroid && shared.machineSupportsIosSimulatorExterior(machine);
  const roleSrc = runtime?.contentMode === 'e2ee' ? runtime.protectedCodeCollabRole : undefined;
  const subRole = useCallback(
    (listener: () => void) => roleSrc?.subscribe(listener) ?? (() => {}),
    [roleSrc]
  );
  const getRole = useCallback(() => roleSrc?.get() ?? null, [roleSrc]);
  const protectedRole = useSyncExternalStore(subRole, getRole, getRole);
  const readOnlyGuest =
    runtime?.contentMode === 'e2ee' && protectedRole !== null && protectedRole !== 'write';
  const blocker =
    availability === 'upgrade-required'
      ? ('upgrade-required' as const)
      : readOnlyGuest
        ? ('read-only' as const)
        : machineOnline === 'offline' && !isLocal
          ? ('offline' as const)
          : null;
  const tunnelDisclosure = runtime?.contentMode === 'e2ee' && !isLocal && blocker === null;
  const scopedSessionId = instanceId ? `${session.id}:${instanceId}` : session.id;
  const prefScope: M.SimScope | null = runtime
    ? {
        accountId: user?.id,
        workspaceId: runtime.workspaceId,
        machineId: session.machineId,
        sessionId: isAndroid ? `android:${scopedSessionId}` : scopedSessionId,
      }
    : null;
  const cacheScope: cache.DevicePreviewCacheScope = {
    platform,
    userId: user?.id ?? '',
    workspaceId: runtime?.workspaceId ?? null,
    sessionId: session.id,
    ...(instanceId ? { instanceId } : {}),
    machineId: session.machineId,
  };
  const cacheKey = cache.buildDevicePreviewCacheKey(cacheScope);
  const defaultQuality: shared.AndroidEmulatorQuality = isLocal ? 'clear' : 'balanced';

  const [initial] = useState(() => cache.readDevicePreviewSnapshot<Partial<PanelState>>(cacheKey));
  const [st, setSt] = useState<PanelState>(() => ({ ...initState(isAndroid), ...initial }));
  const [preferredUdid] = useState(() => M.readIosSimulatorSelectedDevice(prefScope));
  const [deviceExterior, setDeviceExterior] = useState<{
    udid: string;
    geometry: shared.IosSimulatorExterior;
    imageUrl: string;
  }>();
  const patch = (u: Partial<PanelState> | ((s: PanelState) => Partial<PanelState>)) =>
    setSt((s) => ({ ...s, ...(typeof u === 'function' ? u(s) : u) }));
  const epochs = useRef({ status: 0, action: 0, catalog: 0 });
  const viewerRef = useRef<IosSimulatorViewerHandle>(null);
  const uid = user?.id ?? null;

  const request = async (
    cmd: shared.IosSimulatorCommand,
    quality: shared.AndroidEmulatorQuality = defaultQuality
  ) => {
    if (!runtime || !uid || readOnlyGuest) return null;
    const base = { machineId: session.machineId, sessionId: session.id, requestedByUserId: uid };
    if (isAndroid) {
      if (cmd.action === 'exterior') return null;
      const command =
        cmd.action === 'start'
          ? { action: 'start' as const, id: cmd.udid, ...(supportsQuality ? { quality } : {}) }
          : cmd;
      return M.androidEmulatorResponseForPanel(
        await runtime.requestAndroidEmulatorControl({ ...base, command })
      );
    }
    return runtime.requestIosSimulatorControl({
      ...base,
      command: cmd,
      timeoutMs: cmd.action === 'exterior' ? 45000 : undefined,
    });
  };

  const refreshCatalog = async () => {
    const epoch = ++epochs.current.catalog;
    patch({ refreshing: true });
    try {
      const res = await request({ action: 'list' });
      if (!res || epoch !== epochs.current.catalog) return;
      patch({
        catalog: res.success
          ? { phase: 'ready', ...M.toIosSimulatorCatalog(res.devices ?? []) }
          : { phase: 'error', error: { code: res.error ?? 'failed', message: res.message } },
      });
    } finally {
      if (epoch === epochs.current.catalog) patch({ refreshing: false });
    }
  };

  const refreshStatus = async (opId?: string) => {
    const epoch = ++epochs.current.status;
    const cur = refs.current.status;
    const res = await request({ action: 'status', operationId: opId });
    if (!res || epoch !== epochs.current.status || (!res.success && res.error === 'failed')) return;
    patch({
      ...(!opId && res.success && res.preview && res.preview.operationId !== M.statusOpId(cur)
        ? { chosenUdid: null }
        : {}),
      status: M.toIosSimulatorPanelStatus(res, {
        udid: M.statusUdid(cur) ?? undefined,
        appOrigin: appOrigin(),
      }),
    });
  };

  const refs = useRef({ status: st.status, request, refreshCatalog, refreshStatus });
  refs.current = { status: st.status, request, refreshCatalog, refreshStatus };

  const live = active && availability !== 'hidden' && blocker === null && Boolean(runtime && uid);
  const loadedRef = useRef(initial?.catalog?.phase === 'ready');
  useEffect(() => {
    if (!live) return;
    if (!loadedRef.current) {
      loadedRef.current = true;
      void refs.current.refreshCatalog();
    }
    if (autoAttachExisting) {
      void refs.current.refreshStatus();
    } else {
      const curOpId = M.statusOpId(refs.current.status);
      if (curOpId) void refs.current.refreshStatus(curOpId);
    }
  }, [autoAttachExisting, live]);

  const operationId = M.statusOpId(st.status);
  const polling =
    live && st.pendingAction === null && st.status.phase === 'preparing' && operationId !== null;
  useEffect(() => {
    if (!polling || !operationId) return undefined;
    let cancelled = false;
    let polls = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      if (cancelled) return;
      if (polls >= 180) {
        epochs.current.status += 1;
        return setSt((s) =>
          s.status.phase === 'preparing' && s.status.operationId === operationId
            ? {
                ...s,
                status: {
                  phase: 'failed',
                  udid: s.status.udid,
                  operationId,
                  error: { code: 'timeout' },
                },
              }
            : s
        );
      }
      timer = setTimeout(
        () => {
          polls += 1;
          void refs.current.refreshStatus(operationId).finally(tick);
        },
        [250, 350, 500, 750, 1_000][Math.min(polls, 4)] ?? 1_000
      );
    };
    tick();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [operationId, polling]);

  const prev = useRef({ op: operationId, phase: st.status.phase });
  useEffect(() => {
    if (prev.current.op !== operationId) {
      prev.current.op = operationId;
      patch({ viewerState: null, viewerDiagnostics: null, turns: 0, pendingControl: null });
    }
    if (prev.current.phase !== st.status.phase) {
      const was = prev.current.phase;
      prev.current.phase = st.status.phase;
      if (was === 'preparing' && st.status.phase !== 'preparing' && live)
        void refs.current.refreshCatalog();
    }
    if (st.status.phase !== 'ready' || blocker === 'read-only')
      cache.clearDevicePreviewFrame(cacheKey);
  }, [blocker, cacheKey, live, operationId, st.status.phase]);

  useEffect(() => {
    const { catalog, status, viewerState, viewerDiagnostics, chosenUdid, turns, viewMode } = st;
    cache.rememberDevicePreviewSnapshot(
      cacheKey,
      {
        catalog,
        status,
        viewerState,
        viewerDiagnostics,
        chosenUdid,
        turns,
        viewMode,
      },
      cacheScope
    );
  }, [
    cacheKey,
    cacheScope.instanceId,
    cacheScope.machineId,
    cacheScope.platform,
    cacheScope.sessionId,
    cacheScope.userId,
    cacheScope.workspaceId,
    st,
  ]);

  const devices = st.catalog.phase === 'ready' ? st.catalog.devices : [];
  const selectedUdid = M.resolveIosSimulatorSelection(devices, {
    chosenUdid: st.chosenUdid,
    preferredUdid,
    status: st.status,
  });

  useEffect(() => {
    if (!live || !selectedUdid || !supportsExterior) return undefined;
    let cancelled = false;
    let imageUrl: string | undefined;
    void refs.current
      .request({ action: 'exterior', udid: selectedUdid })
      .then((res) => {
        if (cancelled || !res?.success) return;
        const parsed = shared.IosSimulatorExteriorAssetSchema.safeParse(res.exterior);
        const ext = parsed.success
          ? cache.parseExteriorObjectUrl(
              parsed.data.geometry,
              Uint8Array.from(atob(parsed.data.pngBase64), (c) => c.charCodeAt(0))
            )
          : null;
        if (!ext) return;
        imageUrl = ext.imageUrl;
        setDeviceExterior({ udid: selectedUdid, ...ext });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (imageUrl) URL.revokeObjectURL(imageUrl);
      setDeviceExterior(undefined);
    };
  }, [live, selectedUdid, supportsExterior]);

  const statusUdid = M.statusUdid(st.status) ?? undefined;
  const statusDevice = statusUdid ? (devices.find((d) => d.udid === statusUdid) ?? null) : null;
  useEffect(() => {
    if (!onTabLabelChange) return;
    onTabLabelChange(
      st.status.phase === 'ready' || st.status.phase === 'preparing'
        ? (statusDevice?.name ?? null)
        : null
    );
  }, [onTabLabelChange, st.status.phase, statusDevice?.name]);
  const machineName = machine?.name ?? t('sessions.devicePreview.thisMachine');
  const selectDevice = (udid: string) => {
    patch({ chosenUdid: udid });
    M.writeIosSimulatorSelectedDevice(prefScope, udid);
  };

  const runAction = async (
    kind: 'start' | 'cancel' | 'stop',
    udid: string | undefined,
    cmd: shared.IosSimulatorCommand,
    quality: shared.AndroidEmulatorQuality = defaultQuality
  ) => {
    const id = ++epochs.current.action;
    epochs.current.status += 1;
    patch({ pendingAction: kind });
    try {
      const res = await request(cmd, quality);
      if (!res || id !== epochs.current.action) return;
      epochs.current.status += 1;
      patch({
        status:
          cmd.action === 'stop' && res.success
            ? IDLE
            : M.toIosSimulatorPanelStatus(res, { udid, appOrigin: appOrigin() }),
      });
    } finally {
      if (id === epochs.current.action) patch({ pendingAction: null });
      void refreshCatalog();
    }
  };
  const start = (
    udid: string,
    opts?: {
      boot?: boolean;
      stage?: 'preparing' | 'connecting';
      quality?: shared.AndroidEmulatorQuality;
      select?: boolean;
    }
  ) => {
    if (opts?.select) selectDevice(udid);
    if (opts?.stage || opts?.boot !== undefined)
      patch({
        bootExpected: Boolean(opts?.boot),
        status: { phase: 'preparing', udid, stage: opts?.stage ?? 'preparing' },
      });
    else patch({ bootExpected: false });
    void runAction('start', udid, { action: 'start', udid }, opts?.quality);
  };
  const startDevice = (udid: string) => {
    const d = devices.find((x) => x.udid === udid);
    start(
      udid,
      d
        ? { select: true, boot: d.state !== 'booted' && d.state !== 'booting', stage: 'preparing' }
        : undefined
    );
  };
  const stopOp = (kind: 'cancel' | 'stop', shutdown = false) =>
    operationId &&
    void runAction(kind, statusUdid, {
      action: 'stop',
      operationId,
      ...(shutdown && supportsShutdown ? { shutdownDevice: true } : {}),
    });

  const sendControl = async (control: shared.DevicePreviewControl) => {
    const h = viewerRef.current;
    if (st.status.phase !== 'ready' || !h || !controlsSupported || st.pendingControl) return false;
    patch({ pendingControl: cidOf(control) });
    try {
      const res = await h.control(control);
      if (viewerRef.current !== h) return false;
      if (res.success) return true;
      if (res.error !== 'busy')
        toast.error(
          res.error === 'unavailable'
            ? ts('controls.errorUnavailable')
            : res.error === 'unsupported'
              ? ts('controls.errorUnsupported', { machine: machineName })
              : ts('controls.errorFailed')
        );
      return false;
    } finally {
      if (viewerRef.current === h) patch({ pendingControl: null });
    }
  };

  const takeScreenshot = async (target: 'attach' | 'save') => {
    const h = viewerRef.current;
    if (!h) return;
    patch({ capturing: true });
    try {
      const res = await h.capture();
      if (viewerRef.current !== h) return;
      if (!res.ok)
        return void toast.error(
          ts(`screenshot.${res.error === 'too-large' ? 'tooLarge' : res.error}`)
        );
      const file = M.getIosSimulatorScreenshotFileName(
        statusDevice?.name ?? 'Simulator',
        new Date()
      );
      if (target === 'save') return void (await saveBytesAsFile(file, new Uint8Array(res.bytes)));
      if (onAttachScreenshot?.(new File([res.bytes], file, { type: 'image/png' })))
        toast.success(ts('screenshot.attached'), { description: ts('screenshot.attachedDetail') });
      else toast.error(ts('screenshot.noComposer'));
    } catch {
      toast.error(t('sessions.fileActions.downloadFailed'));
    } finally {
      patch({ capturing: false });
    }
  };

  const copyDiagnostics = async () => {
    const dev = devices.find((d) => d.udid === (statusUdid ?? selectedUdid)) ?? null;
    const cat = st.catalog;
    const text = M.buildIosSimulatorDiagnostics({
      now: new Date(),
      machine: {
        os: machine?.os,
        cliVersion: machine?.cliVersion,
        online: machineOnline,
        local: isLocal,
      },
      availability,
      status: st.status,
      viewerState: st.viewerState,
      viewerDiagnostics: st.viewerDiagnostics,
      client: {
        online: navigator.onLine,
        visible: (ownerDocument?.visibilityState ?? 'visible') === 'visible',
        webRtc: typeof RTCPeerConnection !== 'undefined',
        webCodecs: typeof VideoDecoder !== 'undefined',
      },
      device: dev,
      runtime:
        dev && cat.phase === 'ready'
          ? (cat.runtimes.find((r) => r.key === dev.runtimeKey) ?? null)
          : null,
      catalog:
        cat.phase === 'ready'
          ? { phase: 'ready', deviceCount: cat.devices.length }
          : cat.phase === 'error'
            ? { phase: 'error', errorCode: cat.error.code, errorMessage: cat.error.message }
            : { phase: blocker ?? 'loading' },
    });
    const ok = await writeTextToClipboard(text);
    toast[ok ? 'success' : 'error'](ts(ok ? 'diagnosticsCopied' : 'diagnosticsCopyFailed'));
  };

  if (availability === 'hidden') return null;

  const showing = blocker === null && st.status.phase === 'ready' && statusUdid === selectedUdid;
  const refreshAll = () => {
    void refreshCatalog();
    if (autoAttachExisting) void refreshStatus();
    else if (operationId) void refreshStatus(operationId);
  };
  return (
    <IosSimulatorPanelView
      {...st}
      quality={
        supportsQuality
          ? {
              onChange: (q) =>
                !st.pendingAction &&
                st.status.phase === 'ready' &&
                statusUdid &&
                start(statusUdid, { boot: false, stage: 'connecting', quality: q }),
            }
          : undefined
      }
      deviceExterior={deviceExterior}
      machineName={machineName}
      blocker={blocker}
      tunnelDisclosure={tunnelDisclosure}
      selectedUdid={selectedUdid}
      cacheKey={cacheKey}
      active={active}
      leadingSlot={leadingSlot}
      controlsLayout={controlsLayout}
      viewerRef={viewerRef}
      controls={
        showing
          ? {
              controlsSupported,
              unsupportedHint: ts('controls.updateHint', { machine: machineName }),
              availability: isAndroid
                ? ANDROID_AVAIL
                : M.getIosSimulatorControlAvailability(
                    statusDevice,
                    Boolean(statusDevice) && shared.machineSupportsIosSimulatorControls(machine, 2)
                  ),
              pendingControl: st.pendingControl,
              capturing: st.capturing,
              canAttach: Boolean(onAttachScreenshot),
              viewMode: st.viewMode,
              fullscreen: st.fullscreen,
              canFullscreen: ownerDocument?.fullscreenEnabled === true,
              onControl: sendControl,
              onScreenshot: (target) => void takeScreenshot(target),
              onViewModeChange: (viewMode) => patch({ viewMode }),
              onToggleFullscreen: () => viewerRef.current?.toggleFullscreen(),
            }
          : null
      }
      actions={{
        onSelectDevice: selectDevice,
        onPickerOpenChange: (o) => o && live && void refreshCatalog(),
        onRefresh: refreshAll,
        onStart: (dev) => startDevice(dev.udid),
        onCancel: () => stopOp('cancel'),
        onStop: () => stopOp('stop'),
        onStopAndShutdown: supportsShutdown ? () => stopOp('stop', true) : undefined,
        onRestore: () => {
          cache.clearDevicePreviewFrame(cacheKey);
          if (st.status.phase === 'ready') {
            patch((s) => ({
              viewerState: null,
              viewerDiagnostics: null,
              viewerReloadKey: s.viewerReloadKey + 1,
            }));
            void refreshStatus(autoAttachExisting ? undefined : (operationId ?? undefined));
          } else if (statusUdid) startDevice(statusUdid);
        },
        onRetry: () => (statusUdid ? startDevice(statusUdid) : refreshAll()),
        onCopyDiagnostics: () => void copyDiagnostics(),
        onViewerStateChange: (viewerState, d) => {
          patch({ viewerState, ...(d !== undefined ? { viewerDiagnostics: d } : {}) });
          if (viewerState === 'disconnected' || viewerState === 'error')
            void refreshStatus(autoAttachExisting ? undefined : (operationId ?? undefined));
        },
        onRotationChange: (turns) => patch({ turns }),
        onFullscreenChange: (fullscreen) => patch({ fullscreen }),
      }}
    />
  );
}
