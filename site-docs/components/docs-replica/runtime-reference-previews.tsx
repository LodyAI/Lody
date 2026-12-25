import { useState } from 'react';
import { Button } from '@lody/ui/button';
import {
  AskUserQuestionCard,
  type AskUserQuestionPermissionMeta,
} from '@lody/views/ask-user-question-card';
import { FastModeToggleView, RunConfigTriggerChip, type FastModeTier } from '@lody/views/composer';
import { OpenAIIcon } from '@lody/views/icons';
import { MarkdownView } from '@lody/views/markdown';
import { SessionGoalBanner } from '@lody/views/session-goal-banner';
import type { SessionGoalCommand, SessionGoalView } from '@lody/views/session-goal-status';
import type { SiteLocale } from '@site/src/site-pages/shared';
import { Check, ChevronDown, RotateCcw, Search, Zap } from 'lucide-react';
import { cn } from '@lody/views/lib/cn';
import { SiteViewsPreviewScope } from '../views-preview-scope';
import {
  DOCS_BUILTIN_PROVIDERS,
  DOCS_PRESET_PROVIDERS,
  DOCS_REGISTRY_PROVIDERS,
  type DocsProviderBadgeKey,
  type DocsProviderEntry,
} from './docs-providers.generated';

const PREVIEW_SHELL =
  'lody-app-preview overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-sm';

type PreviewProps = { locale?: SiteLocale };

function ProviderGlyph({ svg }: { svg: string }) {
  return (
    <span
      aria-hidden="true"
      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-muted text-foreground [&>svg]:h-4 [&>svg]:w-4"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

// ─── Agent config type selector ─────────────────────────────────────────────

const AGENT_CONFIG_TITLE: Record<SiteLocale, string> = {
  en: 'Configuration Type',
  zh: '配置类型',
  'zh-hant': '設定類型',
  ja: '構成タイプ',
  ko: '구성 유형',
  es: 'Tipo de configuración',
  fr: 'Type de configuration',
  ru: 'Тип конфигурации',
};

export function AgentConfigPreview({ locale = 'en' }: PreviewProps) {
  const [selected, setSelected] = useState<'claude' | 'codex'>('claude');
  return (
    <div className="my-6">
      <div className={cn(PREVIEW_SHELL, 'p-4 sm:p-6')}>
        <div className="mx-auto w-full max-w-[320px]">
          <div className="mb-2 text-base font-semibold tracking-tight sm:text-lg">
            {AGENT_CONFIG_TITLE[locale]}
          </div>
          <div className="relative">
            <div className="flex h-11 items-center justify-between rounded-lg border border-input-border bg-card px-3 text-base font-medium shadow-xs">
              <span>{selected === 'claude' ? 'Claude' : 'Codex'}</span>
              <ChevronDown className="h-4 w-4 text-muted-foreground" />
            </div>
            <div className="mt-1.5 overflow-hidden rounded-lg border border-border bg-popover shadow-lg">
              {(['claude', 'codex'] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setSelected(key)}
                  className={cn(
                    'flex w-full items-center justify-between px-3 py-2.5 text-left text-base transition-colors',
                    selected === key ? 'bg-selection' : 'hover:bg-muted/50'
                  )}
                >
                  <span>{key === 'claude' ? 'Claude' : 'Codex'}</span>
                  {selected === key ? <Check className="h-4 w-4" strokeWidth={2.5} /> : null}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── AI Provider / Full ACP Registry browser (real SVG logos) ───────────────

type CliRuntimeCopy = {
  title: string;
  searchPlaceholder: string;
  tabs: { builtin: string; presets: string; registry: string };
  badges: Record<DocsProviderBadgeKey, string>;
};

const CLI_RUNTIME_COPY: Record<SiteLocale, CliRuntimeCopy> = {
  en: {
    title: 'AI Providers',
    searchPlaceholder: 'Filter ACP Registry agents…',
    tabs: {
      builtin: `Built-in (${DOCS_BUILTIN_PROVIDERS.length})`,
      presets: `Presets (${DOCS_PRESET_PROVIDERS.length})`,
      registry: `ACP Registry (${DOCS_REGISTRY_PROVIDERS.length})`,
    },
    badges: {
      managed: 'Managed',
      localCli: 'Local CLI',
      preset: 'Preset',
      registry: 'ACP',
    },
  },
  zh: {
    title: 'AI Providers',
    searchPlaceholder: '搜索全部 ACP Registry Agent…',
    tabs: {
      builtin: `内置 (${DOCS_BUILTIN_PROVIDERS.length})`,
      presets: `预设 (${DOCS_PRESET_PROVIDERS.length})`,
      registry: `ACP Registry (${DOCS_REGISTRY_PROVIDERS.length})`,
    },
    badges: {
      managed: 'Lody 托管',
      localCli: '本机 CLI',
      preset: '一键预设',
      registry: 'ACP',
    },
  },
  'zh-hant': {
    title: 'AI Providers',
    searchPlaceholder: '搜尋全部 ACP Registry Agent…',
    tabs: {
      builtin: `內建 (${DOCS_BUILTIN_PROVIDERS.length})`,
      presets: `預設 (${DOCS_PRESET_PROVIDERS.length})`,
      registry: `ACP Registry (${DOCS_REGISTRY_PROVIDERS.length})`,
    },
    badges: {
      managed: 'Lody 託管',
      localCli: '本機 CLI',
      preset: '一鍵預設',
      registry: 'ACP',
    },
  },
  ja: {
    title: 'AI Providers',
    searchPlaceholder: 'ACP Registry エージェントを検索…',
    tabs: {
      builtin: `内蔵 (${DOCS_BUILTIN_PROVIDERS.length})`,
      presets: `プリセット (${DOCS_PRESET_PROVIDERS.length})`,
      registry: `ACP Registry (${DOCS_REGISTRY_PROVIDERS.length})`,
    },
    badges: {
      managed: '自動管理',
      localCli: 'ローカル CLI',
      preset: 'プリセット',
      registry: 'ACP',
    },
  },
  ko: {
    title: 'AI Providers',
    searchPlaceholder: 'ACP Registry 에이전트 검색…',
    tabs: {
      builtin: `내장 (${DOCS_BUILTIN_PROVIDERS.length})`,
      presets: `프리셋 (${DOCS_PRESET_PROVIDERS.length})`,
      registry: `ACP Registry (${DOCS_REGISTRY_PROVIDERS.length})`,
    },
    badges: {
      managed: 'Lody 관리',
      localCli: '로컬 CLI',
      preset: '프리셋',
      registry: 'ACP',
    },
  },
  es: {
    title: 'AI Providers',
    searchPlaceholder: 'Filtrar agentes de ACP Registry…',
    tabs: {
      builtin: `Integrados (${DOCS_BUILTIN_PROVIDERS.length})`,
      presets: `Preajustes (${DOCS_PRESET_PROVIDERS.length})`,
      registry: `ACP Registry (${DOCS_REGISTRY_PROVIDERS.length})`,
    },
    badges: {
      managed: 'Gestionado',
      localCli: 'CLI local',
      preset: 'Preajuste',
      registry: 'ACP',
    },
  },
  fr: {
    title: 'AI Providers',
    searchPlaceholder: 'Filtrer les agents ACP Registry…',
    tabs: {
      builtin: `Intégrés (${DOCS_BUILTIN_PROVIDERS.length})`,
      presets: `Préréglages (${DOCS_PRESET_PROVIDERS.length})`,
      registry: `ACP Registry (${DOCS_REGISTRY_PROVIDERS.length})`,
    },
    badges: {
      managed: 'Géré',
      localCli: 'CLI local',
      preset: 'Préréglage',
      registry: 'ACP',
    },
  },
  ru: {
    title: 'AI Providers',
    searchPlaceholder: 'Поиск агентов ACP Registry…',
    tabs: {
      builtin: `Встроенные (${DOCS_BUILTIN_PROVIDERS.length})`,
      presets: `Пресеты (${DOCS_PRESET_PROVIDERS.length})`,
      registry: `ACP Registry (${DOCS_REGISTRY_PROVIDERS.length})`,
    },
    badges: {
      managed: 'Управляемый',
      localCli: 'Локальный CLI',
      preset: 'Пресет',
      registry: 'ACP',
    },
  },
};

export function CliRuntimePreview({ locale = 'en' }: PreviewProps) {
  const copy = CLI_RUNTIME_COPY[locale];
  const [tab, setTab] = useState<'builtin' | 'presets' | 'registry'>('builtin');
  const [query, setQuery] = useState('');

  const q = query.trim().toLowerCase();
  const rawItems: readonly DocsProviderEntry[] =
    tab === 'builtin'
      ? DOCS_BUILTIN_PROVIDERS
      : tab === 'presets'
        ? DOCS_PRESET_PROVIDERS
        : DOCS_REGISTRY_PROVIDERS;

  const items =
    tab === 'registry' && q
      ? rawItems.filter((item) =>
          `${item.name} ${item.id} ${item.description ?? ''}`.toLowerCase().includes(q)
        )
      : rawItems;

  return (
    <div className="my-6">
      <div className={cn(PREVIEW_SHELL, 'p-4 sm:p-5')}>
        <div className="mx-auto w-full max-w-3xl">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-semibold">{copy.title}</div>
            <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5 text-xs">
              {(['builtin', 'presets', 'registry'] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setTab(key)}
                  className={cn(
                    'rounded-md px-2.5 py-1 transition-colors',
                    tab === key
                      ? 'bg-background font-medium text-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  {copy.tabs[key]}
                </button>
              ))}
            </div>
          </div>

          {tab === 'registry' ? (
            <div className="mb-3 flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-2.5 py-1.5 text-xs">
              <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={copy.searchPlaceholder}
                className="w-full bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
              />
            </div>
          ) : null}

          <div
            className={cn(
              'grid gap-2 sm:grid-cols-2',
              tab === 'registry' && 'max-h-[360px] overflow-y-auto pr-1'
            )}
          >
            {items.map((item) => (
              <div
                key={item.id}
                className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-border/70 bg-card px-3 py-2.5"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <ProviderGlyph svg={item.svg} />
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium">{item.name}</div>
                    {item.description ? (
                      <div className="truncate text-[11px] text-muted-foreground">
                        {item.description}
                      </div>
                    ) : null}
                  </div>
                </div>
                <span
                  className={cn(
                    'shrink-0 rounded-md px-2 py-1 text-[10px] font-semibold uppercase tracking-wide',
                    item.badgeKey === 'managed'
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
                      : 'bg-muted text-muted-foreground'
                  )}
                >
                  {copy.badges[item.badgeKey]}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Fast / Ultrafast run-config controls ───────────────────────────────────

type FastModeCopy = {
  model: string;
  thinking: string;
  fast: string;
  on: string;
  note: string;
};

const FAST_MODE_COPY: Record<SiteLocale, FastModeCopy> = {
  en: {
    model: 'gpt-5.4',
    thinking: 'High',
    fast: 'Fast',
    on: 'Fast',
    note: 'Off → Fast → Ultrafast (2.5×)',
  },
  zh: {
    model: 'gpt-5.4',
    thinking: 'High',
    fast: 'Fast',
    on: 'Fast',
    note: '关闭 → Fast → Ultrafast（2.5×）',
  },
  'zh-hant': {
    model: 'gpt-5.4',
    thinking: 'High',
    fast: 'Fast',
    on: 'Fast',
    note: '關閉 → Fast → Ultrafast（2.5×）',
  },
  ja: {
    model: 'gpt-5.4',
    thinking: 'High',
    fast: 'Fast',
    on: 'Fast',
    note: 'Off → Fast → Ultrafast (2.5×)',
  },
  ko: {
    model: 'gpt-5.4',
    thinking: 'High',
    fast: 'Fast',
    on: 'Fast',
    note: 'Off → Fast → Ultrafast (2.5×)',
  },
  es: {
    model: 'gpt-5.4',
    thinking: 'High',
    fast: 'Fast',
    on: 'Fast',
    note: 'Off → Fast → Ultrafast (2,5×)',
  },
  fr: {
    model: 'gpt-5.4',
    thinking: 'High',
    fast: 'Fast',
    on: 'Fast',
    note: 'Off → Fast → Ultrafast (2,5×)',
  },
  ru: {
    model: 'gpt-5.4',
    thinking: 'High',
    fast: 'Fast',
    on: 'Fast',
    note: 'Off → Fast → Ultrafast (2.5×)',
  },
};

export function FastModePreview({ locale = 'en' }: PreviewProps) {
  const copy = FAST_MODE_COPY[locale];
  const [tier, setTier] = useState<FastModeTier>('fast');

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm sm:p-5"
      >
        <div className="mx-auto flex w-full max-w-2xl flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card p-2 shadow-sm">
          <div className="flex flex-wrap items-center gap-2">
            <RunConfigTriggerChip
              icon={<OpenAIIcon className="h-3.5 w-3.5" />}
              modelLabel={copy.model}
              thinkingLabel={copy.thinking}
            />
            <span aria-hidden="true" className="h-4 w-px bg-border" />
            <div className="relative rounded-md ring-2 ring-primary ring-offset-2 ring-offset-card">
              <FastModeToggleView
                tier={tier}
                onTierChange={setTier}
                label={copy.fast}
                activeLabel={tier === 'ultrafast' ? '2.5×' : copy.on}
              />
            </div>
          </div>
          <span className="inline-flex items-center gap-1 px-2 text-xs text-muted-foreground">
            <Zap className="h-3.5 w-3.5 text-status-success" aria-hidden="true" />
            {copy.note}
          </span>
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}

// ─── AskUserQuestion card ───────────────────────────────────────────────────

type AskOptionCopy = {
  label: string;
  description: string;
  selected?: boolean;
};

type AskQuestionCopy = {
  badge: string;
  question: string;
  options: AskOptionCopy[];
  customPlaceholder?: string;
};

type AskQuestionPreviewCopy = {
  single: AskQuestionCopy;
  multi: AskQuestionCopy;
  reset: string;
};

const ASK_QUESTION_COPY: Record<SiteLocale, AskQuestionPreviewCopy> = {
  en: {
    single: {
      badge: 'Single select',
      question: 'Where should we store the session refresh token?',
      options: [
        {
          label: 'HttpOnly cookie (Recommended)',
          description: 'Protected from XSS and sent automatically by the browser',
          selected: true,
        },
        {
          label: 'In-memory only',
          description: 'Cleared on refresh; safest for short-lived admin sessions',
        },
        {
          label: 'Encrypted local storage',
          description: 'Persists across reloads for offline-first clients',
        },
      ],
      customPlaceholder: 'Or describe another strategy…',
    },
    multi: {
      badge: 'Multi-select',
      question: 'Which constraints must the refactor preserve?',
      options: [
        {
          label: 'Offline support',
          description: 'Keep reading cached records without network',
          selected: true,
        },
        { label: 'Backward compatibility', description: 'Do not break existing REST callers' },
        { label: 'Low latency', description: 'Avoid extra round trips on startup', selected: true },
      ],
    },
    reset: 'Reset',
  },
  zh: {
    single: {
      badge: '单选',
      question: '会话刷新令牌（Refresh Token）应该存在哪里？',
      options: [
        {
          label: 'HttpOnly Cookie（推荐）',
          description: '防止脚本读取，由浏览器自动随同源请求携带',
          selected: true,
        },
        {
          label: '仅内存保存',
          description: '刷新页面即清除，适合高敏感管理会话',
        },
        {
          label: '加密本地存储',
          description: '支持离线优先场景下跨刷新保持登录',
        },
      ],
      customPlaceholder: '或输入其他方案……',
    },
    multi: {
      badge: '多选',
      question: '这次重构必须保留哪些约束？',
      options: [
        { label: '离线可用', description: '断网时仍可阅读已缓存记录', selected: true },
        { label: '向后兼容', description: '不破坏现有公开 API 调用方' },
        { label: '低延迟启动', description: '避免首屏增加额外网络往返', selected: true },
      ],
    },
    reset: '重置',
  },
  'zh-hant': {
    single: {
      badge: '單選',
      question: '工作階段重新整理權杖應儲存在哪裡？',
      options: [
        {
          label: 'HttpOnly Cookie（推薦）',
          description: '避免 XSS 讀取，由瀏覽器自動攜帶',
          selected: true,
        },
        { label: '僅記憶體', description: '重新整理即清除，適合高敏感工作階段' },
        { label: '加密本機儲存', description: '支援離線優先跨重新整理保存' },
      ],
      customPlaceholder: '或輸入其他方案……',
    },
    multi: {
      badge: '多選',
      question: '本次重構必須保留哪些限制？',
      options: [
        { label: '離線可用', description: '離線時仍可讀取快取紀錄', selected: true },
        { label: '向下相容', description: '保留既有的公開 API' },
        { label: '低延遲', description: '避免啟動時增加多餘往返', selected: true },
      ],
    },
    reset: '重設',
  },
  ja: {
    single: {
      badge: '単一選択',
      question: 'リフレッシュトークンはどこに保存しますか？',
      options: [
        {
          label: 'HttpOnly Cookie（推奨）',
          description: 'XSS から保護されブラウザーが自動送信',
          selected: true,
        },
        { label: 'メモリのみ', description: 'リロードで消去。短期管理セッション向け' },
        { label: '暗号化ローカル保存', description: 'オフライン優先で再読み込み後も保持' },
      ],
      customPlaceholder: '別の方針を入力…',
    },
    multi: {
      badge: '複数選択',
      question: 'リファクタリングで守るべき制約は？',
      options: [
        { label: 'オフライン対応', description: 'ネットワークなしでも閲覧可能', selected: true },
        { label: '後方互換性', description: '既存の公開 API を維持する' },
        { label: '低遅延', description: '起動時の往復通信を増やさない', selected: true },
      ],
    },
    reset: 'リセット',
  },
  ko: {
    single: {
      badge: '단일 선택',
      question: '리프레시 토큰을 어디에 저장할까요?',
      options: [
        {
          label: 'HttpOnly 쿠키(권장)',
          description: 'XSS로부터 보호되고 브라우저가 자동 전송',
          selected: true,
        },
        { label: '메모리 전용', description: '새로고침 시 삭제되어 보안 우선 세션에 적합' },
        { label: '암호화 로컬 저장소', description: '오프라인 우선 환경에서 유지' },
      ],
      customPlaceholder: '다른 방식을 입력하세요…',
    },
    multi: {
      badge: '다중 선택',
      question: '리팩터링 시 유지할 제약 조건은?',
      options: [
        { label: '오프라인 지원', description: '네트워크 없이도 캐시 조회 가능', selected: true },
        { label: '하위 호환성', description: '기존 공개 API 유지' },
        { label: '낮은 지연', description: '시작 시 추가 왕복 요청 방지', selected: true },
      ],
    },
    reset: '초기화',
  },
  es: {
    single: {
      badge: 'Selección única',
      question: '¿Dónde guardamos el token de actualización?',
      options: [
        {
          label: 'Cookie HttpOnly (Recomendado)',
          description: 'Protegida frente a XSS y enviada automáticamente',
          selected: true,
        },
        {
          label: 'Solo en memoria',
          description: 'Se borra al recargar; ideal para sesiones breves',
        },
        {
          label: 'Almacenamiento local cifrado',
          description: 'Persiste para clientes offline-first',
        },
      ],
      customPlaceholder: 'O escribe otra estrategia…',
    },
    multi: {
      badge: 'Selección múltiple',
      question: '¿Qué restricciones debe mantener el refactor?',
      options: [
        {
          label: 'Modo sin conexión',
          description: 'Seguir leyendo datos en caché sin red',
          selected: true,
        },
        { label: 'Compatibilidad', description: 'Mantener la API pública existente' },
        {
          label: 'Baja latencia',
          description: 'Evitar peticiones extra al iniciar',
          selected: true,
        },
      ],
    },
    reset: 'Reiniciar',
  },
  fr: {
    single: {
      badge: 'Choix unique',
      question: 'Où stocker le jeton de rafraîchissement ?',
      options: [
        {
          label: 'Cookie HttpOnly (Recommandé)',
          description: 'Protégé contre XSS et envoyé automatiquement',
          selected: true,
        },
        {
          label: 'En mémoire uniquement',
          description: 'Effacé au rechargement ; idéal pour sessions courtes',
        },
        { label: 'Stockage local chiffré', description: 'Persiste pour les usages hors ligne' },
      ],
      customPlaceholder: 'Ou proposez une autre stratégie…',
    },
    multi: {
      badge: 'Choix multiple',
      question: 'Quelles contraintes préserver ?',
      options: [
        { label: 'Hors ligne', description: 'Lire le cache sans réseau', selected: true },
        { label: 'Compatibilité', description: 'Ne pas casser l’API publique existante' },
        {
          label: 'Faible latence',
          description: 'Éviter les allers-retours au démarrage',
          selected: true,
        },
      ],
    },
    reset: 'Réinitialiser',
  },
  ru: {
    single: {
      badge: 'Один вариант',
      question: 'Где хранить refresh-токен сессии?',
      options: [
        {
          label: 'HttpOnly cookie (Рекомендуется)',
          description: 'Защищён от XSS и отправляется браузером автоматически',
          selected: true,
        },
        { label: 'Только в памяти', description: 'Очищается при перезагрузке страницы' },
        {
          label: 'Шифрованное локальное хранилище',
          description: 'Сохраняется для офлайн-сценариев',
        },
      ],
      customPlaceholder: 'Или опишите другой вариант…',
    },
    multi: {
      badge: 'Несколько вариантов',
      question: 'Какие ограничения сохранить при рефакторинге?',
      options: [
        { label: 'Офлайн-режим', description: 'Чтение кеша без сети', selected: true },
        { label: 'Обратная совместимость', description: 'Не ломать публичный API' },
        { label: 'Низкая задержка', description: 'Без лишних запросов при старте', selected: true },
      ],
    },
    reset: 'Сбросить',
  },
};

function AskQuestionDemoCard({
  question,
  multiSelect,
  resetLabel,
}: {
  question: AskQuestionCopy;
  multiSelect: boolean;
  resetLabel: string;
}) {
  const meta: AskUserQuestionPermissionMeta = {
    source: 'lody',
    version: 1,
    allowCustomAnswer: Boolean(question.customPlaceholder),
    questions: [
      {
        id: multiSelect ? 'multi' : 'single',
        header: question.badge,
        question: question.question,
        multiSelect,
        allowCustomAnswer: Boolean(question.customPlaceholder),
        options: question.options.map((option) => ({
          label: option.label,
          description: option.description,
        })),
      },
    ],
  };

  const [submittedAnswers, setSubmittedAnswers] = useState<Record<
    string,
    string | string[]
  > | null>(null);

  return (
    <div className="space-y-2">
      <AskUserQuestionCard
        meta={meta}
        renderQuestionMarkdown={(text, className) => (
          <MarkdownView text={text} size="sm" className={className} />
        )}
        mode={
          submittedAnswers
            ? { kind: 'readonly', answers: submittedAnswers }
            : {
                kind: 'interactive',
                isReady: true,
                isPendingSubmit: false,
                isPendingCancel: false,
                disabled: false,
                onSubmit: (answers) => setSubmittedAnswers(answers),
                onCancel: () => {},
              }
        }
      />
      {submittedAnswers ? (
        <div className="flex justify-end">
          <Button
            type="button"
            variant="ghost"
            size="small"
            onClick={() => setSubmittedAnswers(null)}
          >
            <RotateCcw className="mr-1 h-3 w-3" />
            {resetLabel}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function AskQuestionPreview({ locale = 'en' }: PreviewProps) {
  const copy = ASK_QUESTION_COPY[locale];
  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-muted/20 p-4 text-foreground shadow-sm sm:p-6"
      >
        <div className="mx-auto grid w-full max-w-3xl gap-4 md:grid-cols-2">
          <AskQuestionDemoCard question={copy.single} multiSelect={false} resetLabel={copy.reset} />
          <AskQuestionDemoCard question={copy.multi} multiSelect resetLabel={copy.reset} />
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}

// ─── Goal status banner ─────────────────────────────────────────────────────

const GOAL_OBJECTIVE: Record<SiteLocale, string> = {
  en: 'Refactor OAuth token refresh and make all integration tests pass',
  zh: '重构 OAuth 令牌刷新逻辑，并让全部集成测试通过',
  'zh-hant': '重構 OAuth 權杖重新整理邏輯，並通過全部整合測試',
  ja: 'OAuth トークン更新をリファクタリングし、統合テストをすべて通す',
  ko: 'OAuth 토큰 갱신 로직을 리팩터링하고 모든 통합 테스트 통과시키기',
  es: 'Refactorizar la renovación de tokens OAuth y pasar todas las pruebas',
  fr: 'Refactoriser le rafraîchissement OAuth et faire passer tous les tests',
  ru: 'Рефакторинг обновления OAuth-токенов и прохождение всех интеграционных тестов',
};

export function GoalPreview({ locale = 'en' }: PreviewProps) {
  const [status, setStatus] = useState<SessionGoalView['status']>('active');

  const goal: SessionGoalView = {
    type: 'goal',
    threadId: 'docs-goal-demo',
    objective: GOAL_OBJECTIVE[locale],
    status,
    tokensUsed: 12_400,
    tokenBudget: 50_000,
    timeUsedSeconds: 16,
  };

  const handleCommand = (command: SessionGoalCommand) => {
    if (command === 'pause') setStatus('paused');
    else if (command === 'resume') setStatus('active');
    else if (command === 'clear') setStatus('cleared');
  };

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-sm"
      >
        <SessionGoalBanner
          goal={goal}
          commands={['pause', 'resume', 'clear']}
          onGoalCommand={handleCommand}
          onDismiss={() => setStatus('active')}
          dimAtRest={false}
        />
      </SiteViewsPreviewScope>
    </div>
  );
}
