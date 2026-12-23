import { useState } from 'react';
import { Button } from '@lody/ui/button';
import { BrowserPreviewToolbar } from '@lody/views/browser-preview';
import { ComposerShell, RunConfigTriggerChip } from '@lody/views/composer';
import { AssistantTurnView } from '@lody/views/conversation';
import { DiffPatchView } from '@lody/views/diff-viewer';
import { TreeView, type TreeDataItem } from '@lody/views/file-tree';
import { OpenAIIcon } from '@lody/views/icons';
import type { SiteLocale } from '@site/src/site-pages/shared';
import {
  Check,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  MessageSquare,
  PanelRight,
  Plus,
  Send,
  Sparkles,
  X,
} from 'lucide-react';
import { SiteViewsPreviewScope } from '../views-preview-scope';

/* Interactive docs previews for the conversation & review reference pages,
   powered by @lody/views and @lody/ui with synthetic data only. */

const svgDataUri = (markup: string): string =>
  `data:image/svg+xml;utf8,${encodeURIComponent(markup)}`;

const ATTACHMENT_PREVIEW_IMAGE = svgDataUri(`
<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320" viewBox="0 0 320 320" fill="none">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="320" y2="320" gradientUnits="userSpaceOnUse">
      <stop stop-color="#111b31" />
      <stop offset="1" stop-color="#050912" />
    </linearGradient>
  </defs>
  <rect width="320" height="320" rx="36" fill="url(#bg)" />
  <rect x="28" y="42" width="264" height="44" rx="12" fill="#1a2742" stroke="#2b3c5f" />
  <circle cx="52" cy="64" r="6" fill="#f87171" />
  <circle cx="72" cy="64" r="6" fill="#fbbf24" />
  <circle cx="92" cy="64" r="6" fill="#34d399" />
  <rect x="28" y="106" width="264" height="72" rx="14" fill="#17243d" stroke="#31486f" />
  <text x="48" y="138" fill="#e2e8f0" font-family="ui-sans-serif, system-ui, sans-serif" font-size="18" font-weight="600">Checkout Banner</text>
  <text x="48" y="162" fill="#94a3b8" font-family="ui-sans-serif, system-ui, sans-serif" font-size="14">Overlap on 375px viewport</text>
  <rect x="28" y="198" width="160" height="44" rx="12" fill="#38bdf8" />
  <text x="108" y="226" fill="#082f49" font-family="ui-sans-serif, system-ui, sans-serif" font-size="16" font-weight="700" text-anchor="middle">Pay now</text>
  <rect x="198" y="198" width="94" height="44" rx="12" fill="#1e293b" stroke="#475569" />
  <text x="245" y="226" fill="#cbd5e1" font-family="ui-sans-serif, system-ui, sans-serif" font-size="15" text-anchor="middle">Cancel</text>
</svg>
`);

const GENERATED_SHOT_IMAGE = svgDataUri(`
<svg xmlns="http://www.w3.org/2000/svg" width="440" height="240" viewBox="0 0 440 240" fill="none">
  <rect width="440" height="240" rx="18" fill="#0b1220" />
  <rect x="16" y="16" width="408" height="32" rx="8" fill="#131e33" />
  <circle cx="34" cy="32" r="5" fill="#475569" />
  <circle cx="50" cy="32" r="5" fill="#475569" />
  <rect x="74" y="24" width="210" height="16" rx="5" fill="#1e293b" />
  <text x="84" y="36" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="10">http://127.0.0.1:5173/health</text>
  <rect x="16" y="62" width="194" height="72" rx="12" fill="#111c30" stroke="#1e3a5f" />
  <text x="32" y="88" fill="#94a3b8" font-family="ui-sans-serif, system-ui" font-size="12">API Status</text>
  <text x="32" y="118" fill="#34d399" font-family="ui-sans-serif, system-ui" font-size="22" font-weight="700">200 OK</text>
  <rect x="230" y="62" width="194" height="72" rx="12" fill="#111c30" stroke="#1e3a5f" />
  <text x="246" y="88" fill="#94a3b8" font-family="ui-sans-serif, system-ui" font-size="12">P95 Latency</text>
  <text x="246" y="118" fill="#38bdf8" font-family="ui-sans-serif, system-ui" font-size="22" font-weight="700">18 ms</text>
  <rect x="16" y="148" width="408" height="76" rx="12" fill="#111c30" stroke="#1e293b" />
  <text x="32" y="176" fill="#e2e8f0" font-family="ui-sans-serif, system-ui" font-size="13" font-weight="600">Mobile layout verified (375px)</text>
  <text x="32" y="200" fill="#94a3b8" font-family="ui-sans-serif, system-ui" font-size="12">Primary CTA no longer overlaps secondary button.</text>
</svg>
`);

type SummaryFile = {
  filePath: string;
  add: number;
  del: number;
};

const CONVERSATION_DIFF_COPY: Record<SiteLocale, { finished: string; assistantText: string }> = {
  en: {
    finished: 'Finished working',
    assistantText:
      'Added the /health endpoint with cached version lookup and updated the route test suite.',
  },
  zh: {
    finished: '已完成工作',
    assistantText: '已新增 /health 接口（启动时缓存版本号）并补齐了路由单元测试。',
  },
  'zh-hant': {
    finished: '已完成工作',
    assistantText: '已新增 /health 端點（啟動時快取版本號）並補齊路由單元測試。',
  },
  ja: {
    finished: '作業完了',
    assistantText:
      '/health エンドポイントを追加し、バージョン参照のキャッシュとテストを実装しました。',
  },
  ko: {
    finished: '작업 완료',
    assistantText: '캐시된 버전을 반환하는 /health 엔드포인트와 라우트 테스트를 추가했습니다.',
  },
  es: {
    finished: 'Trabajo finalizado',
    assistantText:
      'Se añadió el endpoint /health con versión en caché y se actualizaron las pruebas de rutas.',
  },
  fr: {
    finished: 'Travail terminé',
    assistantText:
      'Endpoint /health ajouté avec mise en cache de la version et tests de route mis à jour.',
  },
  ru: {
    finished: 'Работа завершена',
    assistantText: 'Добавлен эндпоинт /health с кешированием версии и обновлены тесты маршрутов.',
  },
};

const CONVERSATION_DIFF_FILES: readonly SummaryFile[] = [
  { filePath: 'src/routes/health.ts', add: 24, del: 0 },
  { filePath: 'src/routes/index.ts', add: 3, del: 1 },
  { filePath: 'src/routes/health.test.ts', add: 31, del: 0 },
];

export function ConversationDiffPreview({ locale = 'en' }: { locale?: SiteLocale }) {
  const copy = CONVERSATION_DIFF_COPY[locale];

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm sm:p-5"
      >
        <AssistantTurnView
          message={{
            id: 'docs-conv-diff',
            role: 'assistant',
            finished: true,
            durationLabel: '42s',
            leadingBadge: (
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-border bg-muted/50">
                <OpenAIIcon className="h-3.5 w-3.5" />
              </span>
            ),
            timestampLabel: copy.finished,
            items: [
              { type: 'text', text: copy.assistantText },
              {
                type: 'edited_files',
                files: CONVERSATION_DIFF_FILES.map((file) => ({
                  filePath: file.filePath,
                  add: file.add,
                  del: file.del,
                })),
              },
            ],
          }}
        />
      </SiteViewsPreviewScope>
    </div>
  );
}

const DIFF_PREVIEW_PATCH = [
  '@@ -4,10 +4,12 @@',
  " import { readFileSync } from 'node:fs';",
  ' ',
  '+const APP_VERSION = JSON.parse(readFileSync("package.json", "utf8")).version;',
  '+',
  ' export function healthHandler() {',
  '-  const pkg = JSON.parse(readFileSync("package.json", "utf8"));',
  '-  return { status: "ok", version: pkg.version };',
  '+  return { status: "ok", version: APP_VERSION };',
  ' }',
].join('\n');

const DIFF_VIEWER_COPY: Record<
  SiteLocale,
  {
    sr: string;
    commentAuthor: string;
    commentTime: string;
    commentBody: string;
    resolve: string;
    unresolve: string;
    sendToChat: string;
    sent: string;
    resolvedTag: string;
  }
> = {
  en: {
    sr: 'Interactive diff viewer preview',
    commentAuthor: 'Alex',
    commentTime: 'just now',
    commentBody: 'Good catch — also guard against missing package.json in compiled builds.',
    resolve: 'Resolve',
    unresolve: 'Unresolve',
    sendToChat: 'Send to chat',
    sent: 'Sent to chat',
    resolvedTag: 'Resolved',
  },
  zh: {
    sr: '可交互差异查看器预览',
    commentAuthor: 'Alex',
    commentTime: '刚刚',
    commentBody: '改成模块常量很棒，顺便兜底一下打包后找不到 package.json 的情况。',
    resolve: '解决',
    unresolve: '取消解决',
    sendToChat: '发送到聊天',
    sent: '已发送到聊天',
    resolvedTag: '已解决',
  },
  'zh-hant': {
    sr: '可互動差異檢視器預覽',
    commentAuthor: 'Alex',
    commentTime: '剛剛',
    commentBody: '改成模組常數很棒，順便處理打包後找不到 package.json 的情況。',
    resolve: '解決',
    unresolve: '取消解決',
    sendToChat: '傳送到聊天',
    sent: '已傳送到聊天',
    resolvedTag: '已解決',
  },
  ja: {
    sr: 'インタラクティブ差分ビューアー',
    commentAuthor: 'Alex',
    commentTime: 'たった今',
    commentBody:
      '定数化は良いですね。ビルド済み環境で package.json がない場合のフォールバックも入れましょう。',
    resolve: '解決',
    unresolve: '未解決に戻す',
    sendToChat: 'チャットに送信',
    sent: 'チャットに送信済み',
    resolvedTag: '解決済み',
  },
  ko: {
    sr: '인터랙티브 Diff 뷰어 미리보기',
    commentAuthor: 'Alex',
    commentTime: '방금 전',
    commentBody: '상수로 캐싱한 점 좋습니다. 빌드 환경에서 package.json 누락 대비도 추가해 주세요.',
    resolve: '해결',
    unresolve: '해결 취소',
    sendToChat: '채팅으로 보내기',
    sent: '채팅으로 전송됨',
    resolvedTag: '해결됨',
  },
  es: {
    sr: 'Vista previa interactiva de diff',
    commentAuthor: 'Alex',
    commentTime: 'ahora',
    commentBody: 'Buen cambio; añade también un valor por defecto si falta package.json.',
    resolve: 'Resolver',
    unresolve: 'Reabrir',
    sendToChat: 'Enviar al chat',
    sent: 'Enviado al chat',
    resolvedTag: 'Resuelto',
  },
  fr: {
    sr: 'Aperçu interactif du diff',
    commentAuthor: 'Alex',
    commentTime: 'à l’instant',
    commentBody: 'Bonne idée ; ajoutez aussi une valeur de repli si package.json est absent.',
    resolve: 'Résoudre',
    unresolve: 'Rouvrir',
    sendToChat: 'Envoyer dans le chat',
    sent: 'Envoyé dans le chat',
    resolvedTag: 'Résolu',
  },
  ru: {
    sr: 'Интерактивный просмотрщик diff',
    commentAuthor: 'Alex',
    commentTime: 'только что',
    commentBody:
      'Отличное улучшение — добавьте ещё запасное значение, если package.json отсутствует.',
    resolve: 'Решить',
    unresolve: 'Открыть снова',
    sendToChat: 'Отправить в чат',
    sent: 'Отправлено в чат',
    resolvedTag: 'Решено',
  },
};

export function DiffViewerPreview({ locale = 'en' }: { locale?: SiteLocale }) {
  const copy = DIFF_VIEWER_COPY[locale];
  const [resolved, setResolved] = useState(false);
  const [sent, setSent] = useState(false);

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-3 text-foreground shadow-sm sm:p-4"
      >
        <span className="sr-only">{copy.sr}</span>
        <DiffPatchView
          filePath="src/routes/health.ts"
          patch={DIFF_PREVIEW_PATCH}
          additions={3}
          deletions={2}
          comments={
            resolved
              ? []
              : [
                  {
                    id: 'demo-comment-1',
                    lineNumber: 6,
                    author: copy.commentAuthor,
                    timestamp: copy.commentTime,
                    body: copy.commentBody,
                  },
                ]
          }
        />
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs">
          <div className="flex items-center gap-1.5 text-muted-foreground">
            <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              {resolved ? copy.resolvedTag : `src/routes/health.ts:6 · ${copy.commentAuthor}`}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="small"
              onClick={() => setResolved((prev) => !prev)}
            >
              <Check className="mr-1 h-3 w-3" />
              {resolved ? copy.unresolve : copy.resolve}
            </Button>
            <span
              className={
                sent
                  ? 'inline-flex rounded-md'
                  : 'inline-flex rounded-md ring-2 ring-primary/60 ring-offset-2 ring-offset-background'
              }
            >
              <Button
                type="button"
                variant={sent ? 'secondary' : 'primary'}
                size="small"
                onClick={() => setSent((prev) => !prev)}
              >
                <Send className="h-3 w-3 shrink-0" />
                {sent ? copy.sent : copy.sendToChat}
              </Button>
            </span>
          </div>
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}

const SESSION_TREE_COPY: Record<
  SiteLocale,
  { files: string; changes: string; modified: string; collapseSidebar: string }
> = {
  en: {
    files: 'Files',
    changes: 'Changes',
    modified: 'M',
    collapseSidebar: 'Collapse sidebar',
  },
  zh: {
    files: '文件',
    changes: '变更',
    modified: 'M',
    collapseSidebar: '收起侧边栏',
  },
  'zh-hant': {
    files: '檔案',
    changes: '變更',
    modified: 'M',
    collapseSidebar: '收合側邊欄',
  },
  ja: {
    files: 'ファイル',
    changes: '変更',
    modified: 'M',
    collapseSidebar: 'サイドバーを折りたたむ',
  },
  ko: {
    files: '파일',
    changes: '변경 사항',
    modified: 'M',
    collapseSidebar: '사이드바 접기',
  },
  es: {
    files: 'Archivos',
    changes: 'Cambios',
    modified: 'M',
    collapseSidebar: 'Contraer barra lateral',
  },
  fr: {
    files: 'Fichiers',
    changes: 'Modifications',
    modified: 'M',
    collapseSidebar: 'Réduire la barre latérale',
  },
  ru: {
    files: 'Файлы',
    changes: 'Изменения',
    modified: 'M',
    collapseSidebar: 'Свернуть боковую панель',
  },
};

function ModifiedBadge({ label }: { label: string }) {
  return (
    <span className="rounded bg-amber-500/15 px-1 py-0.5 font-mono text-[10px] font-semibold text-amber-600 dark:text-amber-400">
      {label}
    </span>
  );
}

export function SessionFilesPreview({ locale = 'en' }: { locale?: SiteLocale }) {
  const copy = SESSION_TREE_COPY[locale];
  const [tab, setTab] = useState<'files' | 'changes'>('files');

  const filesTree: TreeDataItem[] = [
    {
      id: 'src',
      name: 'src',
      icon: Folder,
      openIcon: FolderOpen,
      children: [
        {
          id: 'src/routes',
          name: 'routes',
          icon: Folder,
          openIcon: FolderOpen,
          children: [
            {
              id: 'src/routes/health.ts',
              name: 'health.ts',
              icon: FileCode2,
              className: 'text-amber-600 dark:text-amber-400 font-medium',
              actions: <ModifiedBadge label={copy.modified} />,
            },
            {
              id: 'src/routes/health.test.ts',
              name: 'health.test.ts',
              icon: FileCode2,
              className: 'text-amber-600 dark:text-amber-400 font-medium',
              actions: <ModifiedBadge label={copy.modified} />,
            },
            { id: 'src/routes/index.ts', name: 'index.ts', icon: FileCode2 },
          ],
        },
        {
          id: 'src/auth',
          name: 'auth',
          icon: Folder,
          openIcon: FolderOpen,
          children: [{ id: 'src/auth/session.ts', name: 'session.ts', icon: FileCode2 }],
        },
      ],
    },
    {
      id: 'docs',
      name: 'docs',
      icon: Folder,
      openIcon: FolderOpen,
      children: [{ id: 'docs/api.md', name: 'api.md', icon: FileText }],
    },
    { id: 'package.json', name: 'package.json', icon: FileCode2 },
    {
      id: 'README.md',
      name: 'README.md',
      icon: FileText,
      className: 'text-amber-600 dark:text-amber-400 font-medium',
      actions: <ModifiedBadge label={copy.modified} />,
    },
  ];

  const changedFiles = [
    { path: 'src/routes/health.ts', add: '+24', del: '-0' },
    { path: 'src/routes/health.test.ts', add: '+31', del: '-0' },
    { path: 'README.md', add: '+8', del: '-2' },
  ];

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="mx-auto w-full max-w-[340px] overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-sm"
      >
        <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border/60 px-2">
          <div className="inline-flex h-6 items-center rounded-md border border-border/60 bg-muted/40 p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setTab('files')}
              className={`flex h-5 items-center rounded px-2 transition-colors ${
                tab === 'files'
                  ? 'bg-background font-medium text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {copy.files}
            </button>
            <button
              type="button"
              onClick={() => setTab('changes')}
              className={`flex h-5 items-center rounded px-2 transition-colors ${
                tab === 'changes'
                  ? 'bg-background font-medium text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {copy.changes} ({changedFiles.length})
            </button>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="mini"
            icon
            aria-label={copy.collapseSidebar}
            onClick={() => setTab((prev) => (prev === 'files' ? 'changes' : 'files'))}
            className="ml-auto text-muted-foreground"
          >
            <PanelRight className="h-3.5 w-3.5" />
          </Button>
        </div>
        {tab === 'files' ? (
          <TreeView data={filesTree} expandAll />
        ) : (
          <div className="divide-y divide-border/50 p-2 text-xs">
            {changedFiles.map((file) => (
              <div
                key={file.path}
                className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 hover:bg-muted/50"
              >
                <span className="truncate font-mono text-[11px]">{file.path}</span>
                <span className="shrink-0 font-mono text-[11px]">
                  <span className="text-emerald-600 dark:text-emerald-400">{file.add}</span>{' '}
                  <span className="text-rose-600 dark:text-rose-400">{file.del}</span>
                </span>
              </div>
            ))}
          </div>
        )}
      </SiteViewsPreviewScope>
    </div>
  );
}

const IMAGE_INPUT_COPY: Record<
  SiteLocale,
  {
    attachmentAlt: string;
    removeItem: string;
    addAttachment: string;
    permission: string;
    prompt: string;
    sampleFile: string;
  }
> = {
  en: {
    attachmentAlt: 'Synthetic screenshot showing a mobile checkout button overlap',
    removeItem: 'Remove attachment',
    addAttachment: 'Add attachment',
    permission: 'Agent (full access)',
    prompt: 'Fix the button overlap shown in the screenshot and check the attached error log.',
    sampleFile: 'build-error.log (14 KB)',
  },
  zh: {
    attachmentAlt: '模拟移动端结账按钮重叠截图',
    removeItem: '移除附件',
    addAttachment: '添加附件',
    permission: 'Agent（完全访问）',
    prompt: '修复截图里的移动端按钮重叠问题，并顺便看一下附加的构建日志。',
    sampleFile: 'build-error.log (14 KB)',
  },
  'zh-hant': {
    attachmentAlt: '模擬行動版結帳按鈕重疊截圖',
    removeItem: '移除附件',
    addAttachment: '新增附件',
    permission: 'Agent（完全存取）',
    prompt: '修復截圖中的行動版按鈕重疊問題，並檢查附加的建置日誌。',
    sampleFile: 'build-error.log (14 KB)',
  },
  ja: {
    attachmentAlt: 'モバイル画面のボタン重なりを示すモックスクリーンショット',
    removeItem: '添付を削除',
    addAttachment: '添付ファイルを追加',
    permission: 'Agent（フルアクセス）',
    prompt: 'スクリーンショットのボタン重なりを修正し、添付ログも確認してください。',
    sampleFile: 'build-error.log (14 KB)',
  },
  ko: {
    attachmentAlt: '모바일 체크아웃 버튼 겹침 모의 스크린샷',
    removeItem: '첨부 제거',
    addAttachment: '첨부 파일 추가',
    permission: 'Agent(전체 액세스)',
    prompt: '스크린샷의 버튼 겹침을 수정하고 첨부된 빌드 로그도 확인해 주세요.',
    sampleFile: 'build-error.log (14 KB)',
  },
  es: {
    attachmentAlt: 'Captura de ejemplo mostrando botones solapados en móvil',
    removeItem: 'Quitar adjunto',
    addAttachment: 'Añadir archivo adjunto',
    permission: 'Agent (acceso total)',
    prompt: 'Corrige el solapamiento de botones de la captura y revisa el log adjunto.',
    sampleFile: 'build-error.log (14 KB)',
  },
  fr: {
    attachmentAlt: 'Capture factice montrant un chevauchement de boutons sur mobile',
    removeItem: 'Supprimer la pièce jointe',
    addAttachment: 'Ajouter une pièce jointe',
    permission: 'Agent (accès complet)',
    prompt: 'Corrigez le chevauchement des boutons et vérifiez le journal joint.',
    sampleFile: 'build-error.log (14 KB)',
  },
  ru: {
    attachmentAlt: 'Демонстрационный скриншот наложения кнопок на мобильном экране',
    removeItem: 'Удалить вложение',
    addAttachment: 'Добавить вложение',
    permission: 'Agent (полный доступ)',
    prompt: 'Исправьте наложение кнопок со скриншота и проверьте приложенный лог.',
    sampleFile: 'build-error.log (14 KB)',
  },
};

export function ImageInputPreview({ locale = 'en' }: { locale?: SiteLocale }) {
  const copy = IMAGE_INPUT_COPY[locale];
  const [draft, setDraft] = useState(copy.prompt);
  const [hasImage, setHasImage] = useState(true);
  const [hasFile, setHasFile] = useState(true);

  const handleAdd = () => {
    if (!hasImage) setHasImage(true);
    else if (!hasFile) setHasFile(true);
  };

  return (
    <div className="my-6">
      <div className="flex justify-center">
        <SiteViewsPreviewScope
          locale={locale}
          className="w-full max-w-[560px] rounded-xl border border-border bg-background p-3 text-foreground shadow-sm sm:p-4"
        >
          <ComposerShell
            value={draft}
            onChange={setDraft}
            headerSlot={
              hasImage || hasFile ? (
                <div className="input-scrollbar flex flex-wrap items-center gap-2 pb-1">
                  {hasImage ? (
                    <div className="relative h-20 w-20 shrink-0 overflow-hidden rounded-xl border border-border">
                      <img
                        src={ATTACHMENT_PREVIEW_IMAGE}
                        alt={copy.attachmentAlt}
                        className="h-full w-full object-cover"
                      />
                      <Button
                        type="button"
                        variant="secondary"
                        size="mini"
                        icon
                        onClick={() => setHasImage(false)}
                        aria-label={copy.removeItem}
                        className="absolute right-1 top-1"
                      >
                        <X className="h-3 w-3" />
                      </Button>
                    </div>
                  ) : null}
                  {hasFile ? (
                    <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-2.5 py-2 text-xs">
                      <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                      <span className="font-mono text-[11px]">{copy.sampleFile}</span>
                      <button
                        type="button"
                        onClick={() => setHasFile(false)}
                        aria-label={copy.removeItem}
                        className="text-muted-foreground hover:text-foreground"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : undefined
            }
            footerLeft={
              <>
                <span className="inline-flex rounded-md ring-2 ring-primary/70 ring-offset-1 ring-offset-background">
                  <Button
                    type="button"
                    variant="ghost"
                    size="mini"
                    icon
                    onClick={handleAdd}
                    title={copy.addAttachment}
                    aria-label={copy.addAttachment}
                  >
                    <Plus className="h-4 w-4" strokeWidth={1.5} />
                  </Button>
                </span>
                <RunConfigTriggerChip
                  icon={<OpenAIIcon className="h-3.5 w-3.5" />}
                  modelLabel="gpt-5.4"
                  thinkingLabel="High"
                  permissionLabel={copy.permission}
                />
              </>
            }
          />
        </SiteViewsPreviewScope>
      </div>
    </div>
  );
}

const IMAGE_OUTPUT_COPY: Record<
  SiteLocale,
  { alt: string; metadata: string; text: string; duration: string }
> = {
  en: {
    alt: 'Verification screenshot returned by the agent',
    metadata: 'Uploaded via agent verification',
    text: 'Verified the fix on a 375px viewport and attached a fresh screenshot:',
    duration: '18s',
  },
  zh: {
    alt: 'Agent 返回的页面验证截图',
    metadata: '由 Agent 验证后上传',
    text: '已在 375px 视口验证修复效果并回传截图：',
    duration: '18s',
  },
  'zh-hant': {
    alt: 'Agent 回傳的頁面驗證截圖',
    metadata: '由 Agent 驗證後上傳',
    text: '已在 375px 視口驗證修復結果並回傳截圖：',
    duration: '18s',
  },
  ja: {
    alt: 'エージェントが返した検証スクリーンショット',
    metadata: 'エージェントによる検証アップロード',
    text: '375px ビューポートで修正を確認し、スクリーンショットを添付しました：',
    duration: '18s',
  },
  ko: {
    alt: '에이전트가 반환한 검증 스크린샷',
    metadata: '에이전트 검증 업로드',
    text: '375px 뷰포트에서 수정 사항을 확인하고 스크린샷을 첨부했습니다:',
    duration: '18s',
  },
  es: {
    alt: 'Captura de verificación devuelta por el agente',
    metadata: 'Subida por el agente',
    text: 'Verifiqué la corrección en 375px y adjunté una captura:',
    duration: '18s',
  },
  fr: {
    alt: 'Capture de vérification renvoyée par l’agent',
    metadata: 'Envoyée par l’agent',
    text: 'Correctif vérifié sur 375px avec capture ci-dessous :',
    duration: '18s',
  },
  ru: {
    alt: 'Скриншот проверки, возвращённый агентом',
    metadata: 'Загружено агентом',
    text: 'Проверил исправление на ширине 375px и приложил скриншот:',
    duration: '18s',
  },
};

export function ImageOutputPreview({ locale = 'en' }: { locale?: SiteLocale }) {
  const copy = IMAGE_OUTPUT_COPY[locale];

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm sm:p-5"
      >
        <AssistantTurnView
          message={{
            id: 'docs-img-output',
            role: 'assistant',
            finished: true,
            leadingBadge: (
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-border bg-muted/50">
                <OpenAIIcon className="h-3.5 w-3.5" />
              </span>
            ),
            timestampLabel: copy.metadata,
            durationLabel: copy.duration,
            modelLabel: 'gpt-5.4',
            items: [
              { type: 'text', text: copy.text },
              {
                type: 'image',
                image: {
                  src: GENERATED_SHOT_IMAGE,
                  width: 440,
                  height: 240,
                  fileName: copy.alt,
                },
              },
            ],
          }}
        />
      </SiteViewsPreviewScope>
    </div>
  );
}

const BROWSER_COPY: Record<
  SiteLocale,
  {
    heading: string;
    body: string;
    getStarted: string;
    viewDocs: string;
    commentTitle: string;
    targetHeading: string;
    targetButton: string;
    commentBody: string;
    cancel: string;
    addComment: string;
    sent: string;
  }
> = {
  en: {
    heading: 'Run your agents from anywhere',
    body: 'Start work on one machine, then keep it moving from desktop, tablet, or phone.',
    getStarted: 'Get started',
    viewDocs: 'View docs',
    commentTitle: 'Preview comment',
    targetHeading: 'h2 "Run your agents from anywhere"',
    targetButton: 'button "Get started"',
    commentBody: 'Tighten the spacing above the primary action.',
    cancel: 'Cancel',
    addComment: 'Add comment',
    sent: 'Sent to chat',
  },
  zh: {
    heading: '随处运行你的 Agent',
    body: '在一台机器上开始工作，然后在桌面、平板或手机上继续推进。',
    getStarted: '开始使用',
    viewDocs: '查看文档',
    commentTitle: '预览评论',
    targetHeading: 'h2 “随处运行你的 Agent”',
    targetButton: 'button “开始使用”',
    commentBody: '收紧主操作按钮上方的间距。',
    cancel: '取消',
    addComment: '添加评论',
    sent: '已发送到对话',
  },
  'zh-hant': {
    heading: '隨時隨地執行你的 Agent',
    body: '在一台機器上開始工作，接著在桌面、平板或手機上持續推進。',
    getStarted: '開始使用',
    viewDocs: '檢視文件',
    commentTitle: '預覽註解',
    targetHeading: 'h2 「隨時隨地執行你的 Agent」',
    targetButton: 'button 「開始使用」',
    commentBody: '縮小主要操作按鈕上方的間距。',
    cancel: '取消',
    addComment: '新增註解',
    sent: '已傳送到對話',
  },
  ja: {
    heading: 'どこからでもエージェントを実行',
    body: '1 台のマシンで作業を始め、デスクトップ、タブレット、スマートフォンからそのまま続けられます。',
    getStarted: 'はじめる',
    viewDocs: 'ドキュメントを見る',
    commentTitle: 'プレビューコメント',
    targetHeading: 'h2 「どこからでもエージェントを実行」',
    targetButton: 'button 「はじめる」',
    commentBody: 'メインボタンの上の余白をもう少し詰めてください。',
    cancel: 'キャンセル',
    addComment: 'コメントを追加',
    sent: 'チャットに送信済み',
  },
  ko: {
    heading: '어디서나 에이전트 실행하기',
    body: '한 머신에서 작업을 시작하고 데스크톱, 태블릿, 휴대폰에서 이어서 진행하세요.',
    getStarted: '시작하기',
    viewDocs: '문서 보기',
    commentTitle: '미리보기 코멘트',
    targetHeading: 'h2 "어디서나 에이전트 실행하기"',
    targetButton: 'button "시작하기"',
    commentBody: '기본 동작 버튼 위쪽의 간격을 조금 줄여주세요.',
    cancel: '취소',
    addComment: '코멘트 추가',
    sent: '대화로 전송됨',
  },
  es: {
    heading: 'Ejecuta tus agentes desde cualquier lugar',
    body: 'Empieza el trabajo en una máquina y síguelo desde tu ordenador, tablet o teléfono.',
    getStarted: 'Empezar',
    viewDocs: 'Ver documentación',
    commentTitle: 'Comentario de vista previa',
    targetHeading: 'h2 «Ejecuta tus agentes desde cualquier lugar»',
    targetButton: 'button «Empezar»',
    commentBody: 'Reduce el espaciado encima de la acción principal.',
    cancel: 'Cancelar',
    addComment: 'Añadir comentario',
    sent: 'Enviado al chat',
  },
  fr: {
    heading: 'Pilotez vos agents où que vous soyez',
    body: 'Démarrez une tâche sur une machine, puis poursuivez-la depuis un ordinateur, une tablette ou un téléphone.',
    getStarted: 'Commencer',
    viewDocs: 'Voir la documentation',
    commentTitle: 'Commentaire d’aperçu',
    targetHeading: 'h2 « Pilotez vos agents où que vous soyez »',
    targetButton: 'button « Commencer »',
    commentBody: 'Réduire l’espacement au-dessus du bouton principal.',
    cancel: 'Annuler',
    addComment: 'Ajouter un commentaire',
    sent: 'Envoyé au chat',
  },
  ru: {
    heading: 'Запускайте агентов откуда угодно',
    body: 'Начните работу на одной машине и продолжайте с компьютера, планшета или телефона.',
    getStarted: 'Начать',
    viewDocs: 'Документация',
    commentTitle: 'Комментарий к предпросмотру',
    targetHeading: 'h2 «Запускайте агентов откуда угодно»',
    targetButton: 'button «Начать»',
    commentBody: 'Уменьшить отступ над основной кнопкой действия.',
    cancel: 'Отмена',
    addComment: 'Добавить комментарий',
    sent: 'Отправлено в чат',
  },
};

export function BrowserPreview({ locale = 'en' }: { locale?: SiteLocale }) {
  const copy = BROWSER_COPY[locale];
  const [annotating, setAnnotating] = useState(true);
  const [target, setTarget] = useState<'heading' | 'button'>('heading');
  const [commentText, setCommentText] = useState(copy.commentBody);
  const [submitted, setSubmitted] = useState(false);

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-sm"
      >
        <BrowserPreviewToolbar
          url="http://127.0.0.1:5173/dashboard"
          annotating={annotating}
          onToggleAnnotate={() => {
            setAnnotating((prev) => !prev);
            setSubmitted(false);
          }}
          onReload={() => setSubmitted(false)}
          onOpenExternal={() => {}}
        />
        <div className="relative min-h-[310px] overflow-hidden bg-[linear-gradient(160deg,#071a2c_0%,#03090f_78%,#02060b_100%)] px-5 py-5 text-slate-100 sm:px-8">
          <div className="flex items-center justify-between text-xs">
            <span className="flex items-center gap-2 font-semibold tracking-wide">
              <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-sky-400 text-sm text-slate-950">
                L
              </span>
              Lody
            </span>
            <span className="hidden items-center gap-3 text-slate-300/90 sm:flex">
              <span>{copy.viewDocs}</span>
              <span>{copy.getStarted}</span>
            </span>
          </div>
          <div className="mx-auto mt-10 max-w-[360px] text-center">
            <button
              type="button"
              onClick={() => {
                if (annotating) {
                  setTarget('heading');
                  setSubmitted(false);
                }
              }}
              className="relative inline-block text-center"
            >
              <h2 className="text-balance text-2xl font-bold leading-tight tracking-tight text-white sm:text-3xl">
                {copy.heading}
              </h2>
              {annotating && target === 'heading' ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute -inset-2 rounded-md border-2 border-[rgba(37,99,235,0.9)] bg-[rgba(37,99,235,0.08)]"
                />
              ) : null}
            </button>
            <p className="mt-4 text-sm leading-6 text-slate-300">{copy.body}</p>
            <div className="mt-5 flex justify-center gap-2">
              <button
                type="button"
                onClick={() => {
                  if (annotating) {
                    setTarget('button');
                    setSubmitted(false);
                  }
                }}
                className="relative rounded-lg bg-sky-400 px-3.5 py-2 text-xs font-semibold text-slate-950"
              >
                {copy.getStarted}
                {annotating && target === 'button' ? (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute -inset-1.5 rounded-lg border-2 border-[rgba(37,99,235,0.95)] bg-[rgba(37,99,235,0.12)]"
                  />
                ) : null}
              </button>
              <span className="rounded-lg border border-slate-500/60 px-3.5 py-2 text-xs font-medium text-slate-200">
                {copy.viewDocs}
              </span>
            </div>
          </div>
          {annotating ? (
            <div className="absolute bottom-4 right-4 z-10 w-[min(256px,calc(100%-2rem))] rounded-xl border border-border bg-popover p-3 text-left text-popover-foreground shadow-2xl">
              <div className="mb-2 flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-semibold">{copy.commentTitle}</div>
                  <div className="truncate font-mono text-[10px] text-muted-foreground">
                    {target === 'heading' ? copy.targetHeading : copy.targetButton}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setAnnotating(false)}
                  aria-label={copy.cancel}
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-hover-foreground"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <input
                type="text"
                value={commentText}
                onChange={(e) => {
                  setCommentText(e.target.value);
                  setSubmitted(false);
                }}
                className="w-full rounded-md border border-input-border bg-background px-2.5 py-1.5 text-xs text-foreground outline-none"
              />
              <div className="mt-2 flex justify-end gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="small"
                  onClick={() => setAnnotating(false)}
                >
                  {copy.cancel}
                </Button>
                <span
                  className={
                    submitted
                      ? 'inline-flex rounded-md'
                      : 'inline-flex rounded-md ring-2 ring-primary/60 ring-offset-2 ring-offset-popover'
                  }
                >
                  <Button
                    type="button"
                    variant={submitted ? 'secondary' : 'primary'}
                    size="small"
                    onClick={() => setSubmitted(true)}
                  >
                    {submitted ? copy.sent : copy.addComment}
                  </Button>
                </span>
              </div>
            </div>
          ) : null}
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}

type GenUiCopy = {
  userLabel: string;
  userPrompt: string;
  assistantIntro: string;
  cardTitle: string;
  tierStandard: string;
  tierHighMem: string;
  shardsLabel: string;
  replicasLabel: string;
  replicasOn: string;
  replicasOff: string;
  nodesLabel: string;
  ramLabel: string;
  costLabel: string;
  latencyLabel: string;
  draftBtn: string;
  draftedPrefix: string;
  draftedTemplate: (shards: number, replicas: boolean, tier: string, cost: number) => string;
};

const GENUI_COPY: Record<SiteLocale, GenUiCopy> = {
  en: {
    userLabel: 'You',
    userPrompt:
      'Build an interactive capacity & monthly cost estimator for our cache cluster so I can adjust shards and replicas live, then draft the rollout plan.',
    assistantIntro: 'Here is an interactive estimator based on your current traffic profile:',
    cardTitle: 'Cache Cluster Capacity & Cost',
    tierStandard: 'Standard (16 GB)',
    tierHighMem: 'High-Mem (32 GB)',
    shardsLabel: 'Shards',
    replicasLabel: 'Multi-AZ Replicas',
    replicasOn: 'High availability (2× nodes)',
    replicasOff: 'Single primary per shard',
    nodesLabel: 'Total nodes',
    ramLabel: 'Usable RAM',
    costLabel: 'Est. monthly',
    latencyLabel: 'Projected P95 latency',
    draftBtn: 'Draft rollout prompt with this config',
    draftedPrefix: 'Drafted in composer:',
    draftedTemplate: (shards, replicas, tier, cost) =>
      `Generate a rollout plan for ${shards} ${tier} shards (${replicas ? 'Multi-AZ replicas enabled' : 'no replicas'}, ~$${cost}/mo).`,
  },
  zh: {
    userLabel: '你',
    userPrompt:
      '帮我做一个缓存集群的容量和月成本估算器，我想自己调分片数和副本开关看实时变化，调完再生成部署方案。',
    assistantIntro: '已根据当前流量模型生成可交互估算面板，可直接拖动滑块或切换规格查看变化：',
    cardTitle: '缓存集群容量与月成本估算',
    tierStandard: '标准型 (16 GB)',
    tierHighMem: '高内存型 (32 GB)',
    shardsLabel: '分片数',
    replicasLabel: '多可用区副本',
    replicasOn: '高可用主从（节点数 ×2）',
    replicasOff: '单分片无副本',
    nodesLabel: '总节点数',
    ramLabel: '可用内存',
    costLabel: '预估月成本',
    latencyLabel: '预计 P95 延迟',
    draftBtn: '按当前参数填入部署提示词',
    draftedPrefix: '已填入输入框：',
    draftedTemplate: (shards, replicas, tier, cost) =>
      `按 ${shards} 分片、${tier}、${replicas ? '开启多可用区副本' : '关闭副本'}（约 $${cost}/月）生成缓存集群部署与灰度方案。`,
  },
  'zh-hant': {
    userLabel: '你',
    userPrompt:
      '幫我做一個快取叢集的容量與月成本估算器，我想自己調整分片數和副本開關看即時變化，調完再生成部署方案。',
    assistantIntro: '已依目前流量模型產生可互動估算面板，可直接調整參數查看即時結果：',
    cardTitle: '快取叢集容量與月成本估算',
    tierStandard: '標準型 (16 GB)',
    tierHighMem: '高記憶體型 (32 GB)',
    shardsLabel: '分片數',
    replicasLabel: '多可用區副本',
    replicasOn: '高可用主從（節點數 ×2）',
    replicasOff: '單分片無副本',
    nodesLabel: '總節點數',
    ramLabel: '可用記憶體',
    costLabel: '預估月成本',
    latencyLabel: '預計 P95 延遲',
    draftBtn: '依目前參數填入部署提示詞',
    draftedPrefix: '已填入輸入框：',
    draftedTemplate: (shards, replicas, tier, cost) =>
      `依 ${shards} 分片、${tier}、${replicas ? '啟用多可用區副本' : '停用副本'}（約 $${cost}/月）產生快取叢集部署方案。`,
  },
  ja: {
    userLabel: 'あなた',
    userPrompt:
      'キャッシュクラスターの容量と月額コスト試算ツールを作ってください。シャード数やレプリカを切り替えて確認し、決まった構成で導入計画を作りたいです。',
    assistantIntro: '現在のトラフィック前提でインタラクティブな試算パネルを用意しました：',
    cardTitle: 'キャッシュクラスター容量・月額試算',
    tierStandard: '標準 (16 GB)',
    tierHighMem: '大容量メモリ (32 GB)',
    shardsLabel: 'シャード数',
    replicasLabel: 'マルチ AZ レプリカ',
    replicasOn: '高可用性構成（ノード数 ×2）',
    replicasOff: '単一プライマリ',
    nodesLabel: '合計ノード',
    ramLabel: '利用可能メモリ',
    costLabel: '推定月額',
    latencyLabel: '予測 P95 レイテンシ',
    draftBtn: 'この構成で導入プロンプトを作成',
    draftedPrefix: '入力欄に下書き作成:',
    draftedTemplate: (shards, replicas, tier, cost) =>
      `${shards} シャード・${tier}・${replicas ? 'マルチ AZ あり' : 'レプリカなし'}（約 $${cost}/月）のロールアウト計画を作成してください。`,
  },
  ko: {
    userLabel: '나',
    userPrompt:
      '캐시 클러스터 용량과 월 비용 계산기를 인터랙티브하게 만들어 주세요. 샤드 수와 복제본 옵션을 직접 바꿔 보고 확정된 구성으로 배포 계획을 만들고 싶어요.',
    assistantIntro: '현재 트래픽 기준으로 실시간 계산 패널을 구성했습니다:',
    cardTitle: '캐시 클러스터 용량 및 월 비용 추정',
    tierStandard: '표준형 (16 GB)',
    tierHighMem: '고메모리 (32 GB)',
    shardsLabel: '샤드 수',
    replicasLabel: '다중 AZ 복제본',
    replicasOn: '고가용성 구성 (노드 ×2)',
    replicasOff: '단일 프라이머리',
    nodesLabel: '총 노드',
    ramLabel: '가용 메모리',
    costLabel: '예상 월 비용',
    latencyLabel: '예상 P95 지연',
    draftBtn: '이 구성으로 배포 프롬프트 채우기',
    draftedPrefix: '입력창에 채워짐:',
    draftedTemplate: (shards, replicas, tier, cost) =>
      `${shards}개 샤드, ${tier}, ${replicas ? '다중 AZ 복제본 활성' : '복제본 없음'}(월 약 $${cost}) 기준으로 배포 계획을 작성해 주세요.`,
  },
  es: {
    userLabel: 'Tú',
    userPrompt:
      'Crea un estimador interactivo de capacidad y coste mensual para nuestro clúster de caché para ajustar shards y réplicas en vivo y redactar el plan de despliegue.',
    assistantIntro: 'Aquí tienes un estimador interactivo según tu tráfico actual:',
    cardTitle: 'Capacidad y coste del clúster de caché',
    tierStandard: 'Estándar (16 GB)',
    tierHighMem: 'Alta memoria (32 GB)',
    shardsLabel: 'Shards',
    replicasLabel: 'Réplicas Multi-AZ',
    replicasOn: 'Alta disponibilidad (nodos ×2)',
    replicasOff: 'Primario único por shard',
    nodesLabel: 'Nodos totales',
    ramLabel: 'RAM utilizable',
    costLabel: 'Coste mensual',
    latencyLabel: 'Latencia P95 estimada',
    draftBtn: 'Preparar prompt de despliegue',
    draftedPrefix: 'Borrador en el compositor:',
    draftedTemplate: (shards, replicas, tier, cost) =>
      `Genera un plan de despliegue para ${shards} shards ${tier} (${replicas ? 'con réplicas Multi-AZ' : 'sin réplicas'}, ~$${cost}/mes).`,
  },
  fr: {
    userLabel: 'Vous',
    userPrompt:
      'Crée un estimateur interactif de capacité et de coût mensuel pour notre cluster de cache afin d’ajuster shards et réplicas en direct, puis préparer le plan de déploiement.',
    assistantIntro: 'Voici un estimateur interactif basé sur votre trafic actuel :',
    cardTitle: 'Capacité et coût du cluster de cache',
    tierStandard: 'Standard (16 Go)',
    tierHighMem: 'Haute mémoire (32 Go)',
    shardsLabel: 'Shards',
    replicasLabel: 'Réplicas Multi-AZ',
    replicasOn: 'Haute disponibilité (nœuds ×2)',
    replicasOff: 'Primaire unique par shard',
    nodesLabel: 'Nœuds totaux',
    ramLabel: 'RAM utilisable',
    costLabel: 'Coût mensuel est.',
    latencyLabel: 'Latence P95 prévue',
    draftBtn: 'Préparer le prompt de déploiement',
    draftedPrefix: 'Brouillon inséré :',
    draftedTemplate: (shards, replicas, tier, cost) =>
      `Rédige un plan de déploiement pour ${shards} shards ${tier} (${replicas ? 'réplicas Multi-AZ activés' : 'sans réplicas'}, ~${cost} $/mois).`,
  },
  ru: {
    userLabel: 'Вы',
    userPrompt:
      'Сделай интерактивный калькулятор ёмкости и стоимости кластера кеша, чтобы я мог менять число шардов и реплик в реальном времени, а затем подготовить план выкатки.',
    assistantIntro: 'Вот интерактивный калькулятор на основе вашей текущей нагрузки:',
    cardTitle: 'Ёмкость и стоимость кластера кеша',
    tierStandard: 'Стандарт (16 ГБ)',
    tierHighMem: 'Большая память (32 ГБ)',
    shardsLabel: 'Шарды',
    replicasLabel: 'Реплики Multi-AZ',
    replicasOn: 'Высокая доступность (узлы ×2)',
    replicasOff: 'Один primary на шард',
    nodesLabel: 'Всего узлов',
    ramLabel: 'Доступная RAM',
    costLabel: 'Оценка в месяц',
    latencyLabel: 'Прогноз P95 задержки',
    draftBtn: 'Подготовить промпт выкатки',
    draftedPrefix: 'Черновик в поле ввода:',
    draftedTemplate: (shards, replicas, tier, cost) =>
      `Подготовь план развёртывания для ${shards} шардов ${tier} (${replicas ? 'с репликами Multi-AZ' : 'без реплик'}, ~$${cost}/мес).`,
  },
};

export function GenUiPreview({ locale = 'en' }: { locale?: SiteLocale }) {
  const copy = GENUI_COPY[locale];
  const [tier, setTier] = useState<'standard' | 'highmem'>('standard');
  const [shards, setShards] = useState(4);
  const [replicas, setReplicas] = useState(true);
  const [drafted, setDrafted] = useState(false);

  const ramPerShard = tier === 'standard' ? 16 : 32;
  const costPerNode = tier === 'standard' ? 95 : 175;
  const nodes = replicas ? shards * 2 : shards;
  const usableRam = shards * ramPerShard;
  const monthlyCost = nodes * costPerNode;
  const p95Ms = Math.max(4, Math.round(28 - shards * 1.8 - (tier === 'highmem' ? 3 : 0)));
  const latencyPct = Math.min(100, Math.round((p95Ms / 30) * 100));
  const tierLabel = tier === 'standard' ? copy.tierStandard : copy.tierHighMem;

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm sm:p-5"
      >
        <div className="space-y-4">
          {/* User message */}
          <div className="flex justify-end">
            <div className="max-w-[85%] rounded-2xl rounded-tr-sm border border-border bg-card px-3.5 py-2.5 text-xs leading-relaxed text-foreground">
              {copy.userPrompt}
            </div>
          </div>

          {/* Agent reply with live GenUI surface */}
          <div className="space-y-3">
            <div className="flex items-start gap-2.5">
              <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-border bg-muted/50">
                <OpenAIIcon className="h-3.5 w-3.5" />
              </span>
              <div className="min-w-0 flex-1 space-y-3">
                <p className="m-0 text-xs leading-relaxed text-foreground">{copy.assistantIntro}</p>

                <div className="rounded-xl border border-border bg-card p-3.5 sm:p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                      <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                      <span>{copy.cardTitle}</span>
                    </div>
                    <div className="inline-flex rounded-lg border border-border bg-background/70 p-0.5 text-[11px]">
                      {(
                        [
                          ['standard', copy.tierStandard],
                          ['highmem', copy.tierHighMem],
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() => {
                            setTier(id);
                            setDrafted(false);
                          }}
                          className={`rounded-md px-2 py-0.5 transition-colors ${
                            tier === id
                              ? 'bg-primary text-primary-foreground font-medium'
                              : 'text-muted-foreground hover:text-foreground'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Interactive controls */}
                  <div className="mt-3.5 grid gap-3 sm:grid-cols-2">
                    <div className="rounded-lg border border-border/70 bg-background/60 p-2.5 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-foreground">{copy.shardsLabel}</span>
                        <span className="font-mono font-semibold text-primary">{shards}</span>
                      </div>
                      <input
                        type="range"
                        min={2}
                        max={12}
                        step={1}
                        value={shards}
                        onChange={(e) => {
                          setShards(Number(e.target.value));
                          setDrafted(false);
                        }}
                        className="mt-2 w-full accent-primary"
                      />
                    </div>

                    <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/60 p-2.5 text-xs">
                      <div className="min-w-0">
                        <div className="font-medium text-foreground">{copy.replicasLabel}</div>
                        <div className="truncate text-[11px] text-muted-foreground">
                          {replicas ? copy.replicasOn : copy.replicasOff}
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={replicas}
                        onClick={() => {
                          setReplicas((v) => !v);
                          setDrafted(false);
                        }}
                        className={`inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors ${
                          replicas ? 'bg-primary' : 'bg-muted'
                        }`}
                      >
                        <span
                          className={`h-4 w-4 rounded-full bg-background shadow-sm transition-transform ${
                            replicas ? 'translate-x-4' : 'translate-x-0'
                          }`}
                        />
                      </button>
                    </div>
                  </div>

                  {/* Live KPI stat cards */}
                  <div className="mt-3 grid grid-cols-3 gap-2">
                    <div className="rounded-lg border border-border/70 bg-background/60 p-2.5">
                      <div className="text-[11px] text-muted-foreground">{copy.nodesLabel}</div>
                      <div className="mt-0.5 font-mono text-base font-semibold text-foreground">
                        {nodes}
                      </div>
                    </div>
                    <div className="rounded-lg border border-border/70 bg-background/60 p-2.5">
                      <div className="text-[11px] text-muted-foreground">{copy.ramLabel}</div>
                      <div className="mt-0.5 font-mono text-base font-semibold text-foreground">
                        {usableRam} GB
                      </div>
                    </div>
                    <div className="rounded-lg border border-border/70 bg-background/60 p-2.5">
                      <div className="text-[11px] text-muted-foreground">{copy.costLabel}</div>
                      <div className="mt-0.5 font-mono text-base font-semibold text-foreground">
                        ${monthlyCost}
                      </div>
                    </div>
                  </div>

                  {/* Projected latency bar */}
                  <div className="mt-3 space-y-1 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">{copy.latencyLabel}</span>
                      <span className="font-mono font-medium text-emerald-600 dark:text-emerald-400">
                        {p95Ms} ms
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className="h-full rounded-full bg-emerald-500 transition-all duration-200"
                        style={{ width: `${latencyPct}%` }}
                      />
                    </div>
                  </div>

                  {/* Host action button */}
                  <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
                    <Button
                      type="button"
                      variant={drafted ? 'secondary' : 'primary'}
                      size="small"
                      onClick={() => setDrafted(true)}
                    >
                      <Send className="h-3 w-3 shrink-0" />
                      {copy.draftBtn}
                    </Button>
                  </div>

                  {drafted ? (
                    <div className="mt-2.5 rounded-lg border border-border bg-background px-3 py-2 text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">{copy.draftedPrefix}</span>{' '}
                      {copy.draftedTemplate(shards, replicas, tierLabel, monthlyCost)}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          </div>
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}
