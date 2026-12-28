/**
 * Docs previews for the Settings reference pages:
 *
 * - Subscription quota → `QuotaPreview` (`@lody/views/quota-card`)
 * - Token usage and estimated cost → `UsagePreview` (`@lody/views/usage-calendar`)
 * - Browser permission prompt / mobile OS notification banner → `NotificationPreview`
 *
 * All data is synthetic and renders completely in prerendered HTML; see
 * `site-docs/AGENTS.md` → "Product replica boundary".
 */

import { QuotaCard } from '@lody/views/quota-card';
import { UsageCalendarView, type UsageCalendarDayItem } from '@lody/views/usage-calendar';
import { localeCode, type SiteLocale } from '@site/src/site-pages/shared';
import { Bell, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { SiteViewsPreviewScope } from '../views-preview-scope';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

type PreviewProps = { locale?: SiteLocale };

function PreviewFrame({ children, label }: { children: ReactNode; label: string }) {
  return (
    <div
      aria-hidden="true"
      aria-label={label}
      className="lody-app-preview overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-sm"
    >
      {children}
    </div>
  );
}

// ---------------------------------------------------------------------------
// QuotaPreview — Settings → Agent Config → Machines (rate-limit.png)
// ---------------------------------------------------------------------------

type QuotaWindowCopy = {
  label: string;
  percent: number;
  reset: string;
};

type QuotaProviderCopy = {
  name: string;
  windows: [QuotaWindowCopy, QuotaWindowCopy];
};

type QuotaCopy = {
  machines: string;
  myMachines: string;
  otherMachines: string;
  machineName: string;
  machineMeta: string;
  otherMachineName: string;
  otherMachineMeta: string;
  owner: string;
  claude: QuotaProviderCopy;
  codex: QuotaProviderCopy;
};

const QUOTA_COPY: Record<SiteLocale, QuotaCopy> = {
  en: {
    machines: 'Machines',
    myMachines: 'My Machines',
    otherMachines: 'Team Machines',
    machineName: 'workstation',
    machineMeta: 'macOS · v0.123.0',
    otherMachineName: 'build-box',
    otherMachineMeta: 'linux · v0.123.0',
    owner: 'Owner: Alex Rivera',
    claude: {
      name: 'Claude',
      windows: [
        { label: '5h', percent: 62, reset: 'Resets in 2h 15m' },
        { label: '7d', percent: 44, reset: 'Resets in 4d' },
      ],
    },
    codex: {
      name: 'Codex',
      windows: [
        { label: '5h', percent: 85, reset: 'Resets in 1h 10m' },
        { label: '7d', percent: 71, reset: 'Resets in 5d' },
      ],
    },
  },
  zh: {
    machines: '机器',
    myMachines: '我的机器',
    otherMachines: '团队机器',
    machineName: 'workstation',
    machineMeta: 'macOS · v0.123.0',
    otherMachineName: 'build-box',
    otherMachineMeta: 'linux · v0.123.0',
    owner: '所有者：Alex Rivera',
    claude: {
      name: 'Claude',
      windows: [
        { label: '5h', percent: 62, reset: '2 小时 15 分后重置' },
        { label: '7d', percent: 44, reset: '4 天后重置' },
      ],
    },
    codex: {
      name: 'Codex',
      windows: [
        { label: '5h', percent: 85, reset: '1 小时 10 分后重置' },
        { label: '7d', percent: 71, reset: '5 天后重置' },
      ],
    },
  },
  'zh-hant': {
    machines: '機器',
    myMachines: '我的機器',
    otherMachines: '團隊機器',
    machineName: 'workstation',
    machineMeta: 'macOS · v0.123.0',
    otherMachineName: 'build-box',
    otherMachineMeta: 'linux · v0.123.0',
    owner: '擁有者：Alex Rivera',
    claude: {
      name: 'Claude',
      windows: [
        { label: '5h', percent: 62, reset: '2 小時 15 分後重設' },
        { label: '7d', percent: 44, reset: '4 天後重設' },
      ],
    },
    codex: {
      name: 'Codex',
      windows: [
        { label: '5h', percent: 85, reset: '1 小時 10 分後重設' },
        { label: '7d', percent: 71, reset: '5 天後重設' },
      ],
    },
  },
  ja: {
    machines: 'マシン',
    myMachines: '自分のマシン',
    otherMachines: 'チームマシン',
    machineName: 'workstation',
    machineMeta: 'macOS · v0.123.0',
    otherMachineName: 'build-box',
    otherMachineMeta: 'linux · v0.123.0',
    owner: '所有者：Alex Rivera',
    claude: {
      name: 'Claude',
      windows: [
        { label: '5h', percent: 62, reset: '2 時間 15 分後にリセット' },
        { label: '7d', percent: 44, reset: '4 日後にリセット' },
      ],
    },
    codex: {
      name: 'Codex',
      windows: [
        { label: '5h', percent: 85, reset: '1 時間 10 分後にリセット' },
        { label: '7d', percent: 71, reset: '5 日後にリセット' },
      ],
    },
  },
  ko: {
    machines: '머신',
    myMachines: '내 머신',
    otherMachines: '팀 머신',
    machineName: 'workstation',
    machineMeta: 'macOS · v0.123.0',
    otherMachineName: 'build-box',
    otherMachineMeta: 'linux · v0.123.0',
    owner: '소유자: Alex Rivera',
    claude: {
      name: 'Claude',
      windows: [
        { label: '5h', percent: 62, reset: '2시간 15분 후 초기화' },
        { label: '7d', percent: 44, reset: '4일 후 초기화' },
      ],
    },
    codex: {
      name: 'Codex',
      windows: [
        { label: '5h', percent: 85, reset: '1시간 10분 후 초기화' },
        { label: '7d', percent: 71, reset: '5일 후 초기화' },
      ],
    },
  },
  es: {
    machines: 'Máquinas',
    myMachines: 'Mis máquinas',
    otherMachines: 'Máquinas del equipo',
    machineName: 'workstation',
    machineMeta: 'macOS · v0.123.0',
    otherMachineName: 'build-box',
    otherMachineMeta: 'linux · v0.123.0',
    owner: 'Propietario: Alex Rivera',
    claude: {
      name: 'Claude',
      windows: [
        { label: '5h', percent: 62, reset: 'Se restablece en 2 h 15 min' },
        { label: '7d', percent: 44, reset: 'Se restablece en 4 d' },
      ],
    },
    codex: {
      name: 'Codex',
      windows: [
        { label: '5h', percent: 85, reset: 'Se restablece en 1 h 10 min' },
        { label: '7d', percent: 71, reset: 'Se restablece en 5 d' },
      ],
    },
  },
  fr: {
    machines: 'Machines',
    myMachines: 'Mes machines',
    otherMachines: 'Machines de l’équipe',
    machineName: 'workstation',
    machineMeta: 'macOS · v0.123.0',
    otherMachineName: 'build-box',
    otherMachineMeta: 'linux · v0.123.0',
    owner: 'Propriétaire : Alex Rivera',
    claude: {
      name: 'Claude',
      windows: [
        { label: '5h', percent: 62, reset: 'Réinitialisation dans 2 h 15' },
        { label: '7d', percent: 44, reset: 'Réinitialisation dans 4 j' },
      ],
    },
    codex: {
      name: 'Codex',
      windows: [
        { label: '5h', percent: 85, reset: 'Réinitialisation dans 1 h 10' },
        { label: '7d', percent: 71, reset: 'Réinitialisation dans 5 j' },
      ],
    },
  },
  ru: {
    machines: 'Машины',
    myMachines: 'Мои машины',
    otherMachines: 'Машины команды',
    machineName: 'workstation',
    machineMeta: 'macOS · v0.123.0',
    otherMachineName: 'build-box',
    otherMachineMeta: 'linux · v0.123.0',
    owner: 'Владелец: Alex Rivera',
    claude: {
      name: 'Claude',
      windows: [
        { label: '5h', percent: 62, reset: 'Сброс через 2 ч 15 мин' },
        { label: '7d', percent: 44, reset: 'Сброс через 4 дн.' },
      ],
    },
    codex: {
      name: 'Codex',
      windows: [
        { label: '5h', percent: 85, reset: 'Сброс через 1 ч 10 мин' },
        { label: '7d', percent: 71, reset: 'Сброс через 5 дн.' },
      ],
    },
  },
};

/** Subscription quota preview rendered directly with @lody/views/quota-card. */
export function QuotaPreview({ locale = 'en' }: PreviewProps) {
  const copy = QUOTA_COPY[locale];

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm"
      >
        <div className="flex flex-col gap-3">
          <QuotaCard
            machine={{
              id: 'my-machine',
              name: copy.machineName,
              meta: copy.machineMeta,
              online: true,
              providers: [
                {
                  provider: 'claude',
                  name: copy.claude.name,
                  windows: copy.claude.windows.map((w) => ({
                    label: w.label,
                    usedPercent: w.percent,
                    resetLabel: w.reset,
                  })),
                },
                {
                  provider: 'codex',
                  name: copy.codex.name,
                  windows: copy.codex.windows.map((w) => ({
                    label: w.label,
                    usedPercent: w.percent,
                    resetLabel: w.reset,
                  })),
                },
              ],
            }}
          />
          <QuotaCard
            machine={{
              id: 'other-machine',
              name: copy.otherMachineName,
              meta: copy.otherMachineMeta,
              ownerLabel: copy.owner,
              online: true,
              providers: [],
            }}
          />
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}

// ---------------------------------------------------------------------------
// UsagePreview — Settings → Stats (0304-token-usage.png)
// ---------------------------------------------------------------------------

type UsageCopy = {
  workspace: string;
  rangeLabels: Record<'day' | 'week' | 'month' | 'total', string>;
  tokens: string;
  cost: string;
  byModel: string;
  otherModel: string;
};

const USAGE_COPY: Record<SiteLocale, UsageCopy> = {
  en: {
    workspace: 'acme',
    rangeLabels: { day: 'Day', week: 'Week', month: 'Month', total: 'Total' },
    tokens: 'Tokens',
    cost: 'Cost (USD)',
    byModel: 'By model',
    otherModel: 'Other',
  },
  zh: {
    workspace: 'acme',
    rangeLabels: { day: '日', week: '周', month: '月', total: '全部' },
    tokens: 'Token',
    cost: '费用 (USD)',
    byModel: '按模型',
    otherModel: '其他',
  },
  'zh-hant': {
    workspace: 'acme',
    rangeLabels: { day: '日', week: '週', month: '月', total: '全部' },
    tokens: 'Token',
    cost: '費用 (USD)',
    byModel: '依模型',
    otherModel: '其他',
  },
  ja: {
    workspace: 'acme',
    rangeLabels: { day: '日', week: '週', month: '月', total: '全期間' },
    tokens: 'トークン',
    cost: 'コスト (USD)',
    byModel: 'モデル別',
    otherModel: 'その他',
  },
  ko: {
    workspace: 'acme',
    rangeLabels: { day: '일', week: '주', month: '월', total: '전체' },
    tokens: '토큰',
    cost: '비용 (USD)',
    byModel: '모델별',
    otherModel: '기타',
  },
  es: {
    workspace: 'acme',
    rangeLabels: { day: 'Día', week: 'Semana', month: 'Mes', total: 'Total' },
    tokens: 'Tokens',
    cost: 'Coste (USD)',
    byModel: 'Por modelo',
    otherModel: 'Otros',
  },
  fr: {
    workspace: 'acme',
    rangeLabels: { day: 'Jour', week: 'Semaine', month: 'Mois', total: 'Total' },
    tokens: 'Jetons',
    cost: 'Coût (USD)',
    byModel: 'Par modèle',
    otherModel: 'Autres',
  },
  ru: {
    workspace: 'acme',
    rangeLabels: { day: 'День', week: 'Неделя', month: 'Месяц', total: 'Всего' },
    tokens: 'Токены',
    cost: 'Расходы (USD)',
    byModel: 'По моделям',
    otherModel: 'Другие',
  },
};

const USAGE_MODELS = [
  { id: 'gpt-5.3-codex', label: 'gpt-5.3-codex/xhigh', color: '#2563eb', weight: 0.52 },
  { id: 'claude-opus-4-6', label: 'claude-opus-4-6', color: '#0ea5e9', weight: 0.15 },
  { id: 'gpt-5.2-xhigh', label: 'gpt-5.2/xhigh', color: '#06b6d4', weight: 0.12 },
  { id: 'gpt-5.2-high', label: 'gpt-5.2/high', color: '#10b981', weight: 0.08 },
  { id: 'claude-haiku-4-5', label: 'claude-haiku-4-5', color: '#f59e0b', weight: 0.08 },
  { id: 'other', label: 'Other', color: '#6b7280', weight: 0.05 },
] as const;

const USAGE_BUCKET_LABELS = ['2/25', '2/26', '2/27', '2/28', '3/1', '3/2', '3/3', '3/4'] as const;

/** Deterministic "mostly flat, one peak" shape, mirroring the reference image. */
const USAGE_BUCKET_SHAPE = [0.31, 0.3, 0.23, 1, 0.74, 0.33, 0.13, 0.05] as const;
const USAGE_PEAK_TOKENS = 1_000_000_000;

const USAGE_BUCKETS = USAGE_BUCKET_LABELS.map((label, bucketIndex) => {
  const values = USAGE_MODELS.map((model) =>
    Math.round(USAGE_PEAK_TOKENS * USAGE_BUCKET_SHAPE[bucketIndex] * model.weight)
  );
  return { label, values, total: values.reduce((sum, value) => sum + value, 0) };
});

const USAGE_MODEL_TOTALS = USAGE_MODELS.map((model, modelIndex) => ({
  ...model,
  total: USAGE_BUCKETS.reduce((sum, bucket) => sum + bucket.values[modelIndex], 0),
}));

const USAGE_TOTAL_TOKENS = USAGE_MODEL_TOTALS.reduce((sum, model) => sum + model.total, 0);
/** At the reference blend, one million tokens costs roughly one dollar. */
const USAGE_TOTAL_COST = USAGE_TOTAL_TOKENS / 1_000_000;

const DEMO_USAGE_DAYS: UsageCalendarDayItem[] = Array.from({ length: 140 }, (_, index) => {
  const wave = Math.abs(Math.sin(index * 0.37) + Math.cos(index * 0.19));
  const tokens = index % 7 === 0 ? 0 : Math.round(wave * 1_650_000);
  const costUSD = Number(((tokens / 1_000_000) * 4.2).toFixed(2));
  return {
    date: `Day ${index + 1}`,
    tokens,
    costUSD,
  };
});

/** Interactive usage calendar & breakdown powered by @lody/views/usage-calendar. */
export function UsagePreview({ locale = 'en' }: PreviewProps) {
  const copy = USAGE_COPY[locale];

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-3 text-foreground shadow-sm sm:p-4"
      >
        <UsageCalendarView
          days={DEMO_USAGE_DAYS}
          totalTokens={USAGE_TOTAL_TOKENS}
          totalCostUSD={USAGE_TOTAL_COST}
          locale={localeCode(locale)}
          topModels={USAGE_MODEL_TOTALS.map((model) => ({
            modelId: model.id,
            label: model.id === 'other' ? copy.otherModel : model.label,
            tokens: model.total,
            costUSD: Number(((model.total / USAGE_TOTAL_TOKENS) * USAGE_TOTAL_COST).toFixed(2)),
          }))}
        />
      </SiteViewsPreviewScope>
    </div>
  );
}

// ---------------------------------------------------------------------------
// NotificationPreview — General → Push Notifications
// ---------------------------------------------------------------------------

type BrowserNotificationCopy = {
  title: string;
  prompt: string;
  block: string;
  allow: string;
};

type MobileNotificationCopy = {
  app: string;
  title: string;
  body: string;
  now: string;
};

type NotificationCopy = {
  browser: BrowserNotificationCopy;
  mobile: MobileNotificationCopy;
};

const NOTIFICATION_COPY: Record<SiteLocale, NotificationCopy> = {
  en: {
    browser: {
      title: 'lody.ai wants to',
      prompt: 'Show notifications',
      block: 'Block',
      allow: 'Allow',
    },
    mobile: {
      app: 'from Lody',
      title: 'Reduce title font size',
      body: 'Pull Request #215 is ready to review',
      now: 'now',
    },
  },
  zh: {
    browser: {
      title: 'lody.ai 想要',
      prompt: '显示通知',
      block: '屏蔽',
      allow: '允许',
    },
    mobile: {
      app: '来自 Lody',
      title: '缩小标题字号',
      body: 'Pull Request #215 已可审查',
      now: '现在',
    },
  },
  'zh-hant': {
    browser: {
      title: 'lody.ai 想要',
      prompt: '顯示通知',
      block: '封鎖',
      allow: '允許',
    },
    mobile: {
      app: '來自 Lody',
      title: '縮小標題字型大小',
      body: 'Pull Request #215 已準備好供審查',
      now: '現在',
    },
  },
  ja: {
    browser: {
      title: 'lody.ai が次の許可を求めています',
      prompt: '通知を表示',
      block: 'ブロック',
      allow: '許可',
    },
    mobile: {
      app: 'Lody から',
      title: 'タイトルの文字サイズを小さくする',
      body: 'Pull Request #215 のレビュー準備が整いました',
      now: 'たった今',
    },
  },
  ko: {
    browser: {
      title: 'lody.ai에서 다음 권한을 요청합니다',
      prompt: '알림 표시',
      block: '차단',
      allow: '허용',
    },
    mobile: {
      app: 'Lody에서 보냄',
      title: '제목 글꼴 크기 줄이기',
      body: 'Pull Request #215 검토 준비 완료',
      now: '지금',
    },
  },
  es: {
    browser: {
      title: 'lody.ai quiere',
      prompt: 'Mostrar notificaciones',
      block: 'Bloquear',
      allow: 'Permitir',
    },
    mobile: {
      app: 'de Lody',
      title: 'Reducir el tamaño de fuente del título',
      body: 'El Pull Request #215 está listo para revisar',
      now: 'ahora',
    },
  },
  fr: {
    browser: {
      title: 'lody.ai souhaite',
      prompt: 'Afficher les notifications',
      block: 'Bloquer',
      allow: 'Autoriser',
    },
    mobile: {
      app: 'de Lody',
      title: 'Réduire la taille de police du titre',
      body: 'La Pull Request #215 est prête à être relue',
      now: 'maintenant',
    },
  },
  ru: {
    browser: {
      title: 'lody.ai запрашивает разрешение на',
      prompt: 'Показ уведомлений',
      block: 'Блокировать',
      allow: 'Разрешить',
    },
    mobile: {
      app: 'от Lody',
      title: 'Уменьшить размер шрифта заголовка',
      body: 'Pull Request #215 готов к ревью',
      now: 'сейчас',
    },
  },
};

function BrowserNotificationPreview({ locale }: { locale: SiteLocale }) {
  const copy = NOTIFICATION_COPY[locale].browser;
  return (
    <div className="inline-block w-full max-w-sm overflow-hidden rounded-xl border border-border bg-card p-3 text-card-foreground shadow-lg">
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 truncate text-sm font-semibold">{copy.title}</p>
        <X aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
      </div>
      <div className="mt-3 flex items-center gap-2">
        <Bell aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="text-sm">{copy.prompt}</span>
      </div>
      <div className="mt-4 flex items-center justify-end gap-2">
        <span className="rounded-full border border-border px-4 py-1.5 text-sm text-foreground">
          {copy.block}
        </span>
        <span className="rounded-full bg-primary px-4 py-1.5 text-sm text-primary-foreground">
          {copy.allow}
        </span>
      </div>
    </div>
  );
}

function MobileNotificationPreview({ locale }: { locale: SiteLocale }) {
  const copy = NOTIFICATION_COPY[locale].mobile;
  return (
    <div className="mx-auto flex w-full max-w-md items-center gap-3 rounded-[20px] border border-border/70 bg-card/95 p-3 text-card-foreground shadow-lg backdrop-blur">
      <img
        src="/_docs-assets/logo-96.png"
        alt=""
        width={44}
        height={44}
        className="h-11 w-11 shrink-0 rounded-[10px] bg-[#07131f] object-contain p-1"
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <p className="truncate text-sm font-semibold">{copy.title}</p>
          <span className="shrink-0 text-[11px] text-muted-foreground">{copy.now}</span>
        </div>
        <p className="mt-0.5 truncate text-xs text-muted-foreground">{copy.app}</p>
        <p className="mt-0.5 line-clamp-2 text-xs text-card-foreground">{copy.body}</p>
      </div>
    </div>
  );
}

/**
 * Display-only mock of the two OS/browser notification surfaces used by the
 * Notifications guide. Neither variant is an app component: the browser prompt
 * is browser chrome and the mobile variant is an iOS/Android system banner.
 * Copy and the app mark are synthetic; the Lody mark is the tracked
 * `/_docs-assets/logo-96.png` asset.
 */
export function NotificationPreview({
  locale = 'en',
  variant = 'browser',
}: PreviewProps & { variant?: 'browser' | 'mobile' }) {
  const copy = NOTIFICATION_COPY[locale][variant];
  return (
    <div className="my-6">
      <PreviewFrame label={copy.title}>
        <div className="px-4 py-5 sm:px-6">
          {variant === 'browser' ? (
            <BrowserNotificationPreview locale={locale} />
          ) : (
            <MobileNotificationPreview locale={locale} />
          )}
        </div>
      </PreviewFrame>
    </div>
  );
}
