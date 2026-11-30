'use client';

/**
 * LandingPreviewPanel — the session Browser panel of the landing's product stage.
 *
 * Uses a replica of the app's `SessionBrowserToolbar` (back / forward / reload /
 * address bar / annotate / share) over a mock page surface, mirroring `SessionBrowserPanel`
 * (packages/components/src/components/sessions/session-browser-panel.tsx), which
 * replaced the old `SessionPreviewPanel` — there is no Preview header, device
 * toolbar or dotted canvas any more; the page fills the panel like a browser tab.
 * The annotation hover box / draft card / saved comment still replicate the app's
 * visual annotation UI (@lody/shared visual-annotation-inspector styles +
 * VisualAnnotationDraftCard + visual-annotation-comments-overlay), driven by the
 * visitor through `actions` instead of postMessage.
 */

import { type ReactNode } from 'react';
import { Check, Send, SendHorizontal, X } from 'lucide-react';
import { ReplicaBrowserToolbar } from './landing-replica/browser-toolbar';
import { Button } from './landing-replica/button';
import type { ReplicaLocale } from './landing-replica/types';
import { cn } from './landing-replica/utils';

export type LandingPreviewDemoState = {
  loading: boolean;
  /** Annotation mode active (MessageCircle pressed + hover boxes live). */
  annotating: boolean;
  /** Index of the hovered mock landing copy line (0..2) while annotating. */
  hoverLine: number | null;
  /** Open draft comment card, anchored to a copy line. */
  draft: { line: number; text: string } | null;
  /** Saved comment (after "Add comment"): pin + white card. */
  savedComment: { line: number; text: string; staged: boolean } | null;
  /** Hot-reload applied: line 2 loses the "— desktop, browser, or phone." tail. */
  edited: boolean;
};

/** Visitor controls; without them the panel renders as a static display. */
export type LandingPreviewActions = {
  reload: () => void;
  toggleAnnotate: () => void;
  hoverLine: (line: number | null) => void;
  selectLine: (line: number) => void;
  changeDraft: (text: string) => void;
  cancelDraft: () => void;
  submitDraft: () => void;
  toggleStaged: () => void;
  resolveComment: () => void;
};

export const INITIAL_LANDING_PREVIEW_STATE: LandingPreviewDemoState = {
  loading: true,
  annotating: false,
  hoverLine: null,
  draft: null,
  savedComment: null,
  edited: false,
};

// The previewed dev server is the (English) Lody landing page.
const PAGE_LINES = [
  'Ship with parallel AI agents',
  'Every task runs in its own isolated git worktree.',
  'Conversations, diffs, and previews stay in sync — desktop, browser, or phone.',
];
const PAGE_LINE_2_EDITED = 'Conversations, diffs, and previews stay in sync.';

// Exact hover-highlight style from @lody/shared/visual-annotation-inspector.ts
// (border 2px rgba(37,99,235,.9), bg rgba(37,99,235,.08), radius 4px, 80ms ease).
const HOVER_BOX_STYLE: React.CSSProperties = {
  border: '2px solid rgba(37, 99, 235, 0.9)',
  background: 'rgba(37, 99, 235, 0.08)',
  borderRadius: '4px',
  transition: 'transform 80ms ease, width 80ms ease, height 80ms ease',
};

const BROWSER_ADDRESS = 'http://127.0.0.1:3002/';

const PANEL_COPY: Record<
  ReplicaLocale,
  {
    previewComment: string;
    placeholder: string;
    cancel: string;
    addComment: string;
    draft: string;
    collapseComment: string;
    added: string;
    send: string;
    resolve: string;
  }
> = {
  en: {
    previewComment: 'Preview comment',
    placeholder: 'Describe what should change here...',
    cancel: 'Cancel',
    addComment: 'Add comment',
    draft: 'Draft',
    collapseComment: 'Collapse comment',
    added: 'Added',
    send: 'Send',
    resolve: 'Resolve',
  },
  zh: {
    previewComment: '预览评论',
    placeholder: '描述这里需要修改的内容…',
    cancel: '取消',
    addComment: '添加评论',
    draft: '草稿',
    collapseComment: '收起评论',
    added: '已添加',
    send: '发送',
    resolve: '解决',
  },
  'zh-hant': {
    previewComment: '預覽留言',
    placeholder: '描述這裡需要修改的內容…',
    cancel: '取消',
    addComment: '新增留言',
    draft: '草稿',
    collapseComment: '收合留言',
    added: '已加入',
    send: '傳送',
    resolve: '解決',
  },
  ja: {
    previewComment: 'プレビューコメント',
    placeholder: '変更してほしい内容を記入…',
    cancel: 'キャンセル',
    addComment: 'コメントを追加',
    draft: '下書き',
    collapseComment: 'コメントを折りたたむ',
    added: '追加済み',
    send: '送信',
    resolve: '解決',
  },
  ko: {
    previewComment: '미리보기 댓글',
    placeholder: '여기서 변경할 내용을 설명하세요…',
    cancel: '취소',
    addComment: '댓글 추가',
    draft: '초안',
    collapseComment: '댓글 접기',
    added: '추가됨',
    send: '보내기',
    resolve: '해결',
  },
  es: {
    previewComment: 'Comentario de vista previa',
    placeholder: 'Describe qué debería cambiar aquí…',
    cancel: 'Cancelar',
    addComment: 'Añadir comentario',
    draft: 'Borrador',
    collapseComment: 'Contraer comentario',
    added: 'Añadido',
    send: 'Enviar',
    resolve: 'Resolver',
  },
  fr: {
    previewComment: "Commentaire d'aperçu",
    placeholder: 'Décrivez ce qui doit changer ici…',
    cancel: 'Annuler',
    addComment: 'Ajouter un commentaire',
    draft: 'Brouillon',
    collapseComment: 'Réduire le commentaire',
    added: 'Ajouté',
    send: 'Envoyer',
    resolve: 'Résoudre',
  },
  ru: {
    previewComment: 'Комментарий к предпросмотру',
    placeholder: 'Опишите, что нужно изменить…',
    cancel: 'Отмена',
    addComment: 'Добавить комментарий',
    draft: 'Черновик',
    collapseComment: 'Свернуть комментарий',
    added: 'Добавлено',
    send: 'Отправить',
    resolve: 'Решить',
  },
};

export function LandingPreviewPanel({
  state,
  locale = 'en',
  actions,
}: {
  state: LandingPreviewDemoState;
  locale?: ReplicaLocale;
  actions?: LandingPreviewActions;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <ReplicaBrowserToolbar
        address={BROWSER_ADDRESS}
        loading={state.loading}
        annotating={state.annotating}
        locale={locale}
        onReload={actions?.reload}
        onToggleAnnotate={actions?.toggleAnnotate}
      />

      {/* The page fills the panel — the browser has no device canvas. */}
      <div className="relative min-h-0 flex-1 overflow-hidden bg-white">
        {state.loading ? (
          <MockPreviewLoading />
        ) : (
          <MockLandingSite state={state} locale={locale} actions={actions} />
        )}
      </div>
    </div>
  );
}

function MockPreviewLoading() {
  // Mirrors PreviewLoadingOverlay: calm breathe on the Lody mark on white.
  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center bg-white">
      <img
        src="/landing/icon-transparent.png"
        alt=""
        aria-hidden
        className="h-16 w-16 animate-pulse select-none opacity-90"
        draggable={false}
      />
    </div>
  );
}

// ---- The previewed page: a mock Lody landing hero -----------------------------

function MockLandingSite({
  state,
  locale,
  actions,
}: {
  state: LandingPreviewDemoState;
  locale: ReplicaLocale;
  actions?: LandingPreviewActions;
}) {
  const lines = [PAGE_LINES[0], PAGE_LINES[1], state.edited ? PAGE_LINE_2_EDITED : PAGE_LINES[2]];
  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[radial-gradient(circle_at_50%_0%,#1f1f1f_0%,#0a0a0a_62%)] text-neutral-100">
      {/* Mock site nav */}
      <div className="flex shrink-0 items-center justify-between px-6 py-4">
        <span className="flex items-center gap-2 text-sm font-semibold tracking-wide">
          <img src="/landing/icon-transparent.png" alt="" className="h-5 w-5" draggable={false} />
          Lody
        </span>
        <div className="flex items-center gap-4 text-xs text-neutral-400">
          <span>Docs</span>
          <span>Pricing</span>
          <span className="rounded-md bg-neutral-100 px-2.5 py-1 font-medium text-neutral-950">
            Download
          </span>
        </div>
      </div>

      {/* Hero: the three copy lines the visitor can annotate. */}
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-8 pb-10 text-center">
        <CopyLine index={0} state={state} locale={locale} actions={actions}>
          <h2 className="text-balance text-2xl font-bold leading-tight tracking-tight text-white sm:text-3xl">
            {lines[0]}
          </h2>
        </CopyLine>
        <CopyLine index={1} state={state} locale={locale} actions={actions}>
          <p className="text-pretty text-sm leading-6 text-neutral-400 sm:text-base">{lines[1]}</p>
        </CopyLine>
        <CopyLine index={2} state={state} locale={locale} actions={actions}>
          <p className="text-pretty text-sm leading-6 text-neutral-400 sm:text-base">{lines[2]}</p>
        </CopyLine>
        <div className="mt-3 flex items-center gap-3">
          <span className="rounded-lg bg-neutral-100 px-4 py-2 text-sm font-semibold text-neutral-950">
            Get started
          </span>
          <span className="rounded-lg border border-neutral-700 px-4 py-2 text-sm font-medium text-neutral-200">
            View docs
          </span>
        </div>
      </div>
    </div>
  );
}

// A hoverable copy line: relative wrapper hugging the text so the annotation
// hover box / draft card / saved pin anchor to the element rect (resize-proof).
function CopyLine({
  index,
  state,
  locale,
  actions,
  children,
}: {
  index: number;
  state: LandingPreviewDemoState;
  locale: ReplicaLocale;
  actions?: LandingPreviewActions;
  children: ReactNode;
}) {
  const hovered = state.hoverLine === index;
  const draft = state.draft?.line === index ? state.draft : null;
  const saved = state.savedComment?.line === index ? state.savedComment : null;
  const inspectable = Boolean(actions && state.annotating && !state.draft);
  return (
    <div
      className={cn('relative w-fit max-w-full', inspectable && 'cursor-crosshair')}
      data-demo={`pv-line-${index}`}
      data-interactive={inspectable ? '' : undefined}
      onMouseEnter={inspectable ? () => actions?.hoverLine(index) : undefined}
      onMouseLeave={inspectable ? () => actions?.hoverLine(null) : undefined}
      onClick={inspectable ? () => actions?.selectLine(index) : undefined}
    >
      {children}
      {hovered || draft ? (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0"
          style={HOVER_BOX_STYLE}
        />
      ) : null}
      {saved ? (
        // Anchor pin — visual-annotation-comments-overlay.tsx pin dot.
        <span
          aria-hidden
          className="absolute -left-4 top-1/2 z-30 block h-3 w-3 -translate-y-1/2 rounded-full bg-amber-500 ring-2 ring-background"
        />
      ) : null}
      {draft ? <DraftCommentCard text={draft.text} locale={locale} actions={actions} /> : null}
      {saved ? (
        <SavedCommentCard
          text={saved.text}
          staged={saved.staged}
          locale={locale}
          actions={actions}
        />
      ) : null}
    </div>
  );
}

// 1:1 with the annotation draft card in `sessions/managed-preview-surface.tsx`.
function DraftCommentCard({
  text,
  locale,
  actions,
}: {
  text: string;
  locale: ReplicaLocale;
  actions?: LandingPreviewActions;
}) {
  const t = PANEL_COPY[locale];
  return (
    <div
      data-demo="pv-draft"
      onClick={(event) => event.stopPropagation()}
      className="absolute left-6 top-[calc(100%+12px)] z-30 w-[280px] rounded-xl border border-border bg-popover p-3 text-left text-popover-foreground shadow-2xl"
    >
      <div className="mb-2 flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-xs font-semibold">{t.previewComment}</div>
          <div className="truncate font-mono text-[10px] text-muted-foreground">
            p &quot;{PAGE_LINES[2].slice(0, 42)}&quot;
          </div>
        </div>
        <button
          type="button"
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-hover-foreground"
          aria-label={t.cancel}
          onClick={actions?.cancelDraft}
          data-interactive={actions ? '' : undefined}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      {/* The app's `ui/textarea` classes merged with the card's overrides. */}
      <textarea
        value={text}
        readOnly={!actions}
        onChange={actions ? (event) => actions.changeDraft(event.target.value) : undefined}
        onKeyDown={
          actions
            ? (event) => {
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && text.trim()) {
                  event.preventDefault();
                  actions.submitDraft();
                }
              }
            : undefined
        }
        data-interactive={actions ? '' : undefined}
        placeholder={t.placeholder}
        className="flex min-h-20 w-full resize-none rounded-md border border-input-border bg-background px-3 py-2 text-xs text-input-foreground ring-offset-background placeholder:text-input-placeholder focus-visible:outline-hidden focus-visible:ring-0 focus-visible:ring-offset-0 disabled:cursor-not-allowed disabled:bg-muted disabled:opacity-60"
      />
      <div className="mt-2 flex justify-end gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={actions?.cancelDraft}
          data-interactive={actions ? '' : undefined}
        >
          {t.cancel}
        </Button>
        <Button
          type="button"
          size="sm"
          data-demo="pv-draft-send"
          disabled={text.trim().length === 0}
          onClick={actions?.submitDraft}
          data-interactive={actions ? '' : undefined}
        >
          <Send className="h-3.5 w-3.5" />
          {t.addComment}
        </Button>
      </div>
    </div>
  );
}

// Mirrors the open comment card in visual-annotation-comments-overlay.tsx, but
// uses app tokens so dark mode (landing default) stays legible on the mock page.
function SavedCommentCard({
  text,
  staged,
  locale,
  actions,
}: {
  text: string;
  staged: boolean;
  locale: ReplicaLocale;
  actions?: LandingPreviewActions;
}) {
  const t = PANEL_COPY[locale];
  return (
    <article
      onClick={(event) => event.stopPropagation()}
      className="absolute left-6 top-[calc(100%+12px)] z-30 w-[260px] overflow-hidden rounded-xl border border-border bg-popover text-left text-popover-foreground shadow-2xl"
    >
      <div className="flex items-start gap-2.5 px-3 pt-3">
        <span
          aria-hidden
          className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-sky-600 text-[10px] font-semibold tracking-wide text-white"
        >
          LE
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-xs font-semibold leading-4 text-foreground">
            <span className="truncate">Leon</span>
            <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-400">
              {t.draft}
            </span>
          </p>
          <p className="mt-1 whitespace-pre-line break-words text-[13px] leading-5 text-muted-foreground">
            {text}
          </p>
        </div>
        <button
          type="button"
          aria-label={t.collapseComment}
          onClick={actions?.resolveComment}
          data-interactive={actions ? '' : undefined}
          className="-mr-1 -mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-hover hover:text-hover-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="mt-2 flex items-center justify-between gap-1 border-t border-border px-1.5 py-1">
        <button
          type="button"
          data-demo="pv-comment-send"
          aria-pressed={staged}
          onClick={actions?.toggleStaged}
          data-interactive={actions ? '' : undefined}
          className={cn(
            'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors',
            staged
              ? 'text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-400'
              : 'text-muted-foreground hover:bg-hover hover:text-hover-foreground'
          )}
        >
          {staged ? (
            <Check className="h-3 w-3" />
          ) : (
            <SendHorizontal className="h-3 w-3 -scale-x-100" />
          )}
          {staged ? t.added : t.send}
        </button>
        <button
          type="button"
          onClick={actions?.resolveComment}
          data-interactive={actions ? '' : undefined}
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-emerald-600 transition-colors hover:bg-emerald-500/10 dark:text-emerald-400"
        >
          <Check className="h-3 w-3" />
          {t.resolve}
        </button>
      </div>
    </article>
  );
}
