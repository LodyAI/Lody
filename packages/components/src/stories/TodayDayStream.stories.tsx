import { colors as uiColors } from '@lody/ui/tokens/colors.stylex';
import { text as uiText } from '@lody/ui/tokens/scales.stylex';
import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { LoroDoc } from 'loro-crdt';
import { useEffect, useMemo, useState, type ComponentProps } from 'react';
import { useSetAtom } from 'jotai';
import { CalendarDays, MoreHorizontal, Pin } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { Toggle } from '@lody/ui/toggle';
import { sidebarCollapsedAtom } from '@/atoms/sidebar-state';
import { TodayPinnedCard } from '@/components/today/today-pinned-column';
import { TodayNodeActions, TodayToolbar } from '@/components/today/today-view';
import { WorkspaceCard } from '@/components/workspace-frame';
import {
  TODAY_MENTION_CHAR,
  buildTodayLink,
  getTodayDocId,
  openTodayOutline,
  createTodayAssetId,
  parseTodayPaste,
  TodayAssetError,
  type MachineId,
  type TodayDate,
  type TodayAssetId,
  type TodayImageRef,
} from '@lody/shared';
import {
  prepareTodayImage,
  resolveTodayImage,
  seedTodayImage,
} from '@/components/today/today-image-assets';
import { Toast } from '@lody/ui';
import i18n from 'i18next';
import { toastManager } from '@/lib/toast';
import { reportTodayCopy } from '@/components/today/today-copy-toast';
import type { TodayPageStore } from '@/lib/today/today-page-store';
import { TodayEditorContext } from '@/components/today/editor/today-editor-context';
import {
  TodayEditorController,
  type TodayCopyStatus,
} from '@/components/today/editor/today-editor-controller';
import { TodayConvertImages } from '@/components/today/today-convert-images';
import { TodayUploadGuard } from '@/components/today/today-upload-guard';
import type { TodayConvertDialogComponent } from '@/components/today/today-view';
import { TodayDaySection } from '@/components/today/today-day-section';
import { TodayOutlineSurface } from '@/components/today/today-view';
import { createTodayPageStoreCache } from '@/providers/today-page-store-cache';

const USER = 'demo-user';
const TODAY = '2026-11-20' as TodayDate;
const LINKS_DAY = '2026-11-19' as TodayDate;
const RICH_DAY = '2026-11-17' as TodayDate;
const IMAGES_DAY = '2026-11-16' as TodayDate;
const COPY_DAY = '2026-11-15' as TodayDate;
const CONVERT_DAY = '2026-11-14' as TodayDate;
const UPLOAD_DAY = '2026-11-13' as TodayDate;
/** Image-only nodes under "Gallery" on the copy day: two more than one copy inlines. */
const COPY_GALLERY = 22;
const STORY_WORKSPACE = 'ws';
/** Synthetic pictures: a wide chart, a tall screenshot (collapsed at 480 px), one held elsewhere. */
const STORY_IMAGES: (TodayImageRef & { hue: number })[] = [
  {
    assetId: createTodayAssetId(1, (b) => b.fill(1)),
    transport: 'cloud',
    mime: 'image/png',
    bytes: 1,
    width: 1200,
    height: 600,
    hue: 210,
  },
  {
    assetId: createTodayAssetId(2, (b) => b.fill(2)),
    transport: 'cloud',
    mime: 'image/png',
    bytes: 1,
    width: 600,
    height: 1400,
    displayWidth: 320,
    hue: 30,
  },
  {
    assetId: createTodayAssetId(3, (b) => b.fill(3)),
    transport: 'local',
    machineId: 'other-mac',
    mime: 'image/png',
    bytes: 1,
    width: 800,
    height: 400,
    hue: 140,
  },
];

async function seedStoryImages() {
  for (const image of STORY_IMAGES) {
    if (image.transport !== 'cloud') continue;
    const canvas = new OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext('2d')!;
    const gradient = context.createLinearGradient(0, 0, image.width, image.height);
    gradient.addColorStop(0, `hsl(${image.hue} 70% 60%)`);
    gradient.addColorStop(1, `hsl(${image.hue + 60} 70% 35%)`);
    context.fillStyle = gradient;
    context.fillRect(0, 0, image.width, image.height);
    seedTodayImage(STORY_WORKSPACE, image, await canvas.convertToBlob({ type: 'image/png' }));
  }
}
const LONG_CODE = Array.from({ length: 28 }, (_, index) => `  step(${index + 1});`).join('\n');
const PAGES: Record<string, string> = {
  [getTodayDocId(USER, TODAY)]:
    'Release checklist\n  Check the nightly build\n  Draft notes\nPrompt for later\n  Refactor the sync retry so a failed join never caches\n  Keep the test deterministic',
  [getTodayDocId(USER, '2026-11-18' as TodayDate)]:
    'Ideas\n  Pin Today next to the sidebar\n  Drag nodes between days',
  [getTodayDocId(USER, LINKS_DAY)]:
    'Read https://lody.ai/docs before the review, then reply on the thread.\n看这个https://www.notion.so/help/links-and-backlinks，链接样式参考它\n  Talk to watch\n    https://www.youtube.com/watch?v=jNQXAC9IVRw\n  Post to quote\n    https://x.com/jack/status/20',
  [getTodayDocId(USER, IMAGES_DAY)]: 'Screens from the review',
  [getTodayDocId(USER, CONVERT_DAY)]: 'Ship the chart',
  [getTodayDocId(USER, UPLOAD_DAY)]: 'Screenshots\n\nAfter',
  [getTodayDocId(USER, COPY_DAY)]: [
    '- Plan',
    '  - [ ] Ship copy',
    '  - [x] Write tests',
    '',
    '```ts',
    'const a = 1 < 2;',
    '```',
    '',
    '| Name | Value |',
    '| --- | ---: |',
    '| p95 | 42 ms |',
  ].join('\n'),
  [getTodayDocId(USER, RICH_DAY)]: [
    '# Deploy notes',
    '',
    'Run the migration first:',
    '',
    '```sh',
    'pnpm --filter @lody/cli migrate --dry-run',
    '```',
    '',
    'Then the retry:',
    '',
    '```ts',
    'export async function retryJoin(room: Room, attempt = 0): Promise<void> {',
    '  const delay = Math.min(300_000, 1_000 * 2 ** attempt);',
    '  // A failed join is never cached.',
    '  await room.join().catch(() => wait(delay).then(() => retryJoin(room, attempt + 1)));',
    '}',
    '```',
    '',
    '## Results',
    '',
    '| Region | Latency | Status |',
    '| :-- | --: | :-: |',
    '| eu-west | 42 ms | ok |',
    '| us-east | 118 ms | slow, check the \\| pipe |',
    '',
    '```ts',
    'function run() {',
    LONG_CODE,
    '}',
    '```',
  ].join('\n'),
};

/** In-memory pages so the stream renders without a workspace runtime. */
function useDemoCache() {
  return useMemo(
    () =>
      createTodayPageStoreCache({
        releaseDelayMs: 60_000,
        idleCap: 4,
        retryDelayMs: () => 1_000,
        setTimer: (callback, ms) => {
          const timer = setTimeout(callback, ms);
          return () => clearTimeout(timer);
        },
        repo: {
          openDoc: async (docId) => {
            const doc = new LoroDoc();
            const seed = PAGES[docId];
            if (seed) {
              const outline = openTodayOutline(doc);
              outline.paste({ kind: 'page-start' }, parseTodayPaste(seed));
              if (docId === getTodayDocId(USER, IMAGES_DAY)) {
                outline.paste(
                  { kind: 'page-end' },
                  STORY_IMAGES.map(({ hue: _hue, ...image }, index) => ({
                    text: ['Latency chart', 'Settings screenshot', ''][index]!,
                    image,
                    children: [],
                  }))
                );
              }
              if (docId === getTodayDocId(USER, CONVERT_DAY)) {
                const [ship] = outline.getAllNodes();
                const { hue: _a, ...chart } = STORY_IMAGES[0]!;
                const { hue: _b, ...elsewhere } = STORY_IMAGES[2]!;
                outline.setTodo([ship!.id], 'todo');
                outline.insertFragments({ parentId: ship!.id, index: 0 }, [
                  { text: 'retry(() => a < b)', block: { kind: 'code', lang: 'ts' }, children: [] },
                  {
                    text: '| Metric | p95 |\n| --- | ---: |\n| load | 42 ms |',
                    block: { kind: 'table' },
                    children: [],
                  },
                  { text: 'Before', image: { ...chart, alt: 'before' }, children: [] },
                  { text: '', image: elsewhere, children: [] },
                ]);
              }
              if (docId === getTodayDocId(USER, COPY_DAY)) {
                const { hue: _hue, ...chart } = STORY_IMAGES[0]!;
                outline.paste({ kind: 'page-end' }, [
                  { text: 'Latency chart', image: { ...chart, alt: 'p95 week' }, children: [] },
                  {
                    text: 'Gallery',
                    children: Array.from({ length: COPY_GALLERY }, () => ({
                      text: '',
                      image: chart,
                      children: [],
                    })),
                  },
                ]);
              }
              if (docId === getTodayDocId(USER, RICH_DAY)) {
                // A link to the first node, as a pasted node link renders; the
                // day still ends in a code block.
                const [first, second] = outline.getAllNodes();
                outline.paste({ kind: 'after', nodeId: second!.id }, [
                  {
                    text: `See ${TODAY_MENTION_CHAR}`,
                    mentions: [
                      {
                        start: 4,
                        kind: 'today',
                        id: buildTodayLink('ws', USER, RICH_DAY, first!.id),
                        label: 'Deploy notes',
                      },
                    ],
                    children: [],
                  },
                ]);
              }
            }
            return {
              doc,
              joinRoom: async () => ({
                room: { unsubscribe: () => {} },
                synced: Promise.resolve(),
              }),
            };
          },
          isRegistered: async (docId) => docId in PAGES,
          upsertDocMeta: async () => {},
          unloadDoc: async () => {},
          observeDocs: () => ({ docIds: Object.keys(PAGES), unsubscribe: () => {} }),
        },
      }),
    []
  );
}

function DayStream(props: {
  dates: TodayDate[];
  /** Fill the canvas, as the Today page does in a wide main area. */
  wide?: boolean;
  fullWidth?: boolean;
  placement?: 'page' | 'pinned' | 'pinnedAtWindowEdge';
  /** Exposes the controller to the copy tests (`window.__todayCopy`). */
  copyProbe?: boolean;
  /** Puts image uploads under the tests' control (`window.__todayUploads`). */
  uploadProbe?: boolean;
}) {
  const cache = useDemoCache();
  const [controller, setController] = useState<TodayEditorController | null>(null);
  useEffect(() => {
    const created = new TodayEditorController(cache);
    created.today = TODAY;
    created.imageEnv = {
      workspaceId: STORY_WORKSPACE,
      storage: 'cloud',
      encrypted: false,
      localMachineId: 'this-mac',
      token: () => null,
    };
    // No service here: a pasted or dropped image is compressed and kept in memory.
    created.storeImage = async (_env, prepared, { assetId, onProgress }) => {
      onProgress?.(1);
      return storyImageRef(assetId, prepared);
    };
    if (props.copyProbe) installCopyProbe(created, props.dates[0]!);
    if (props.uploadProbe) installUploadProbe(created, props.dates[0]!);
    // The pictures exist before any row asks for them.
    let live = true;
    void seedStoryImages().then(() => {
      if (live) setController(created);
    });
    return () => {
      live = false;
      created.dispose();
    };
  }, [cache, props.copyProbe, props.uploadProbe]);
  return (
    <TodayEditorContext.Provider value={controller}>
      {props.copyProbe || props.uploadProbe ? <Toast.Provider manager={toastManager} /> : null}
      <div
        style={{
          maxWidth: props.wide ? undefined : 720,
          height: props.placement === 'pinnedAtWindowEdge' ? '100%' : 640,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <TodayOutlineSurface
          controller={controller}
          fullWidth={props.fullWidth}
          placement={props.placement}
        >
          {props.dates.map((date, index) => (
            <TodayDaySection
              key={date}
              cache={cache}
              userId={USER}
              date={date}
              today={TODAY}
              isTop={index === 0}
              onEmptyChange={() => {}}
            />
          ))}
        </TodayOutlineSurface>
        <TodayNodeActions
          pinned={props.placement !== undefined && props.placement !== 'page'}
          ConvertDialog={props.copyProbe ? ProbeConvertDialog : () => null}
        />
        <TodayUploadGuard />
      </div>
    </TodayEditorContext.Provider>
  );
}

const meta: Meta<typeof DayStream> = {
  title: 'Today/Day stream',
  component: DayStream,
  excludeStories: ['PinnedTodayToolbar'],
};
export default meta;

export const TodayWithEarlierDay: StoryObj<typeof DayStream> = {
  args: { dates: [TODAY, '2026-11-18' as TodayDate] },
};

/** Addresses in notes are links; a node that is only a YouTube or X address embeds it. */
export const LinksAndEmbeds: StoryObj<typeof DayStream> = {
  args: { dates: [LINKS_DAY] },
};

/** Markdown pasted as structure: headings nest, a code block (one folded), a table, a node link. */
export const CodeTablesAndNodeLinks: StoryObj<typeof DayStream> = {
  args: { dates: [RICH_DAY] },
};

/** Images under their text: fit to the column, a tall one collapsed, one stored on another machine. */
export const Images: StoryObj<typeof DayStream> = {
  args: { dates: [IMAGES_DAY] },
};

/**
 * Copying blocks with images: lists, to-dos, code, a table, a captioned chart
 * and a gallery of more images than one copy inlines.
 */
export const CopyWithImages: StoryObj<typeof DayStream> = {
  args: { dates: [COPY_DAY], copyProbe: true },
};

/**
 * "Convert to task" on a to-do with code, a table, a cloud image and one kept
 * on another machine. The dialog here shows the prompt the real one is seeded
 * with, and the real image strip with a machine picker.
 */
export const ConvertWithImages: StoryObj<typeof DayStream> = {
  args: { dates: [CONVERT_DAY], copyProbe: true },
};

/**
 * Images on their way in: each upload's progress, a failure with Retry and
 * Remove, and the image written only once stored. The tests drive every step.
 */
export const ImageUploads: StoryObj<typeof DayStream> = {
  args: { dates: [UPLOAD_DAY], uploadProbe: true },
};

function storyImageRef(
  assetId: TodayAssetId,
  prepared: { blob: Blob; mime: TodayImageRef['mime']; width: number; height: number }
): TodayImageRef {
  const image: TodayImageRef = {
    assetId,
    transport: 'cloud',
    mime: prepared.mime,
    bytes: prepared.blob.size,
    width: prepared.width,
    height: prepared.height,
  };
  seedTodayImage(STORY_WORKSPACE, image, prepared.blob);
  return image;
}

type UploadCall = {
  assetId: TodayAssetId;
  progress(fraction: number): void;
  succeed(): void;
  fail(): void;
};

type UploadProbe = {
  /** Every store call, in order; a retry adds a call with the same asset id. */
  calls: UploadCall[];
  /** Preparations waiting for `prepared()`. */
  preparing: number;
  /** Let every waiting preparation finish. */
  prepared(): void;
  /** The day's nodes: text and image asset. */
  nodes(): { text: string; asset?: string }[];
  /** Insert `count` generated pictures at the node with this text (`null` = page end). */
  insert(at: string | null, count: number): Promise<void>;
  /** Select the node with this text. */
  select(text: string): void;
  undo(): void;
  controller: TodayEditorController;
};

declare global {
  interface Window {
    __todayUploads?: UploadProbe;
  }
}

function installUploadProbe(controller: TodayEditorController, day: TodayDate) {
  const stores = new Map<TodayDate, TodayPageStore>();
  const register = controller.registerDay.bind(controller);
  controller.registerDay = (date, store) => {
    stores.set(date, store);
    return register(date, store);
  };
  const release: (() => void)[] = [];
  const probe: UploadProbe = {
    calls: [],
    preparing: 0,
    prepared() {
      for (const done of release.splice(0)) done();
      probe.preparing = 0;
    },
    nodes() {
      return stores
        .get(day)!
        .outline.getAllNodes()
        .map((node) => ({ text: node.text, ...(node.image ? { asset: node.image.assetId } : {}) }));
    },
    async insert(at, count) {
      const store = stores.get(day)!;
      const nodeId =
        at === null ? null : store.outline.getAllNodes().find((n) => n.text === at)!.id;
      const files = await Promise.all(
        Array.from({ length: count }, async (_, index) => {
          const canvas = new OffscreenCanvas(640, 360);
          const context = canvas.getContext('2d')!;
          context.fillStyle = `hsl(${200 + index * 40} 60% 55%)`;
          context.fillRect(0, 0, 640, 360);
          return canvas.convertToBlob({ type: 'image/png' });
        })
      );
      void controller.insertImages(store, nodeId, files);
    },
    select(text) {
      const store = stores.get(day)!;
      const node = store.outline.getAllNodes().find((candidate) => candidate.text === text)!;
      controller.selectBlocks(store, [node.id]);
    },
    undo() {
      stores.get(day)!.undo.undo();
    },
    controller,
  };
  controller.prepareImage = async (file) => {
    probe.preparing += 1;
    await new Promise<void>((resolve) => release.push(resolve));
    return prepareTodayImage(file);
  };
  controller.storeImage = (_env, prepared, { assetId, onProgress }) =>
    new Promise<TodayImageRef>((resolve, reject) => {
      probe.calls.push({
        assetId,
        progress: (fraction) => onProgress?.(fraction),
        succeed: () => resolve(storyImageRef(assetId, prepared)),
        fail: () => reject(new TodayAssetError('unavailable', 'today_asset_http_503')),
      });
    });
  controller.onImageError = () => {};
  window.__todayUploads = probe;
}

function ProbeConvertDialog(props: ComponentProps<TodayConvertDialogComponent>) {
  const [machineId, setMachineId] = useState<MachineId>('this-mac' as MachineId);
  if (!props.open) return null;
  return (
    <div role="dialog" aria-label="Convert to task" data-testid="today-convert-dialog">
      <select
        aria-label="Machine"
        value={machineId}
        onChange={(event) => setMachineId(event.target.value as MachineId)}
      >
        <option value="this-mac">This Mac</option>
        <option value="other-mac">Other Mac</option>
      </select>
      <TodayConvertImages
        images={props.images ?? []}
        env={props.imageEnv ?? null}
        machineId={machineId}
        onUseMachine={setMachineId}
      />
      <pre data-testid="today-convert-prompt">{props.prompt}</pre>
      <button type="button" onClick={() => props.onOpenChange(false)}>
        Cancel
      </button>
    </div>
  );
}

type CopyProbe = {
  statuses: TodayCopyStatus[];
  /** Every asynchronous clipboard write and how it ended. */
  writes: { state: 'pending' | 'ok' | 'error' }[];
  /** Image reads started for copies. */
  reads: number;
  /** The day's nodes: text, to-do, block kind and image asset. */
  nodes(): { text: string; todo?: string; block?: string; asset?: string }[];
  /** While set, image reads wait for it (a copy finds its images not ready). */
  gate: Promise<void> | null;
  /** Select the nodes with these texts; `''` picks the gallery's images, in order. */
  select(texts: string[]): void;
  /** Select every node of the day. */
  selectAll(): void;
  controller: TodayEditorController;
};

declare global {
  interface Window {
    __todayCopy?: CopyProbe;
  }
}

function installCopyProbe(controller: TodayEditorController, day: TodayDate) {
  const stores = new Map<TodayDate, TodayPageStore>();
  const register = controller.registerDay.bind(controller);
  controller.registerDay = (date, store) => {
    stores.set(date, store);
    return register(date, store);
  };
  controller.workspaceId = STORY_WORKSPACE;
  const probe: CopyProbe = {
    statuses: [],
    writes: [],
    reads: 0,
    gate: null,
    controller,
    nodes() {
      return stores
        .get(COPY_DAY)!
        .outline.getAllNodes()
        .map((node) => ({
          text: node.text,
          ...(node.todo ? { todo: node.todo } : {}),
          ...(node.block ? { block: node.block.kind } : {}),
          ...(node.image ? { asset: node.image.assetId } : {}),
        }));
    },
    select(texts) {
      const store = stores.get(day)!;
      const nodes = store.outline.getAllNodes();
      const images = nodes.filter((node) => !node.text && node.image);
      let image = 0;
      const ids = texts.map((text) =>
        text ? nodes.find((node) => node.text === text)!.id : images[image++]!.id
      );
      controller.selectBlocks(store, ids);
    },
    selectAll() {
      const store = stores.get(day)!;
      controller.selectBlocks(
        store,
        store.outline.getAllNodes().map((node) => node.id)
      );
    },
  };
  const clipboard = navigator.clipboard;
  const write = clipboard.write.bind(clipboard);
  clipboard.write = (items) => {
    const entry: CopyProbe['writes'][number] = { state: 'pending' };
    probe.writes.push(entry);
    return write(items).then(
      () => {
        entry.state = 'ok';
      },
      (error: unknown) => {
        entry.state = 'error';
        throw error;
      }
    );
  };
  controller.copyImageSource = async (image) => {
    probe.reads += 1;
    while (probe.gate) await probe.gate;
    const response = await fetch(await resolveTodayImage(controller.imageEnv!, image));
    return response.blob();
  };
  controller.onCopyStatus = (status) => {
    probe.statuses.push(status);
    reportTodayCopy(status, i18n.t.bind(i18n), controller);
  };
  window.__todayCopy = probe;
}

export const EmptyToday: StoryObj<typeof DayStream> = {
  args: { dates: ['2026-11-21' as TodayDate] },
};

/** A wide main area: the stream keeps its readable column, centred. */
export const WideWindow: StoryObj<typeof DayStream> = {
  args: { dates: [TODAY, '2026-11-18' as TodayDate], wide: true },
};

/** The same with the page's Full width preference on. */
export const WideWindowFullWidth: StoryObj<typeof DayStream> = {
  args: { dates: [TODAY, '2026-11-18' as TodayDate], wide: true, fullWidth: true },
};

export function PinnedTodayToolbar() {
  return (
    <TodayToolbar surface="pinned" title={null}>
      <Button variant="ghost" size="small" icon aria-label="Pick a date">
        <CalendarDays size={16} strokeWidth={1.5} />
      </Button>
      <Toggle size="small" icon pressed aria-label="Pin to sidebar">
        <Pin size={16} strokeWidth={1.5} fill="none" />
      </Toggle>
      <Button variant="ghost" size="small" icon aria-label="More">
        <MoreHorizontal size={16} strokeWidth={1.5} />
      </Button>
    </TodayToolbar>
  );
}

/** Draws where macOS puts the traffic lights (close button centred at 23, 23). */
function TrafficLights() {
  return (
    <div
      aria-hidden
      style={{ position: 'fixed', top: 16, left: 16, display: 'flex', gap: 8, zIndex: 100 }}
    >
      {['#ff5f57', '#febc2e', '#28c840'].map((color) => (
        <span key={color} style={{ width: 14, height: 14, borderRadius: 7, background: color }} />
      ))}
    </div>
  );
}

/** Desktop macOS with the navigation sidebar hidden, as the shell renders it. */
function PinnedAtWindowEdge() {
  const [ready] = useState(() => {
    window.__LODY_ELECTRON__ = true;
    window.__LODY_PLATFORM__ = { ...window.__LODY_PLATFORM__, os: 'darwin' } as never;
    return true;
  });
  const setCollapsed = useSetAtom(sidebarCollapsedAtom);
  useEffect(() => {
    setCollapsed(true);
    return () => {
      window.__LODY_ELECTRON__ = undefined as never;
    };
  }, [setCollapsed]);
  if (!ready) return null;
  return (
    <div {...stylex.props(themeStyles.row)}>
      <TrafficLights />
      <TodayPinnedCard width={360} anchored={false} label="Today">
        <PinnedTodayToolbar />
        <DayStream dates={[TODAY, '2026-11-18' as TodayDate]} placement="pinnedAtWindowEdge" />
      </TodayPinnedCard>
      <WorkspaceCard anchored>
        <div {...stylex.props(themeStyles.hint)}>Conversation</div>
      </WorkspaceCard>
    </div>
  );
}

/**
 * Pinned with the sidebar hidden: Today is the leftmost surface, carries the
 * sidebar toggle and Back/Forward, and its fold toggles line up under the
 * close button.
 */
export const PinnedSidebarHidden: StoryObj<typeof DayStream> = {
  args: { dates: [TODAY] },
  parameters: { layout: 'fullscreen' },
  render: () => <PinnedAtWindowEdge />,
};

const themeStyles = stylex.create({
  row: {
    display: 'flex',
    height: '100dvh',
    width: '100%',
    overflow: 'hidden',
    backgroundColor: uiColors.secondaryBackground,
    color: uiColors.label,
  },
  hint: {
    padding: 'calc(var(--spacing) * 6)',
    fontSize: uiText.subheadlineSize,
    lineHeight: uiText.subheadlineLeading,
    color: uiColors.secondaryLabel,
  },
});
