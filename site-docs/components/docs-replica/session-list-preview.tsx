import { useState } from 'react';
import { SessionInfoCard, type SessionInfoCardData } from '@lody/views/session-info-card';
import { SessionListRow, type SessionListRowData } from '@lody/views/session-row';
import type { SiteLocale } from '@site/src/site-pages/shared';
import { Folder } from 'lucide-react';
import { GithubMark } from '../github-mark';
import { cn } from '@lody/views/lib/cn';
import { SiteViewsPreviewScope } from '../views-preview-scope';

type DocsSessionRow = {
  id: string;
  title: string;
  kind: 'local' | 'chat' | 'github';
  statusGroup: 'focus' | 'later' | 'settled';
  branch?: string;
  prNumber?: number;
  prStatus?: 'open' | 'merged' | 'closed' | 'draft';
  ciState?: 'success' | 'failure' | 'pending';
  addedLines?: number;
  deletedLines?: number;
  ageLabel: string;
  unread?: boolean;
  working?: boolean;
  selected?: boolean;
};

type DocsPreviewCopy = {
  byProject: string;
  byStatus: string;
  focus: string;
  later: string;
  settled: string;
  localProjects: string;
  chats: string;
  githubWorktrees: string;
  repo: string;
  folder: string;
  machine: string;
  checksPassed: string;
  rows: {
    local: string;
    chat: string;
    firstGithub: string;
    secondGithub: string;
  };
};

const REPO = 'acme/web-app';
const MACHINE = 'Mac Studio';

const COPY: Record<SiteLocale, DocsPreviewCopy> = {
  en: {
    byProject: 'By project',
    byStatus: 'By status',
    focus: 'Focus',
    later: 'Later',
    settled: 'Settled',
    localProjects: 'Local Projects',
    chats: 'Chats',
    githubWorktrees: 'GitHub Worktrees',
    repo: REPO,
    folder: 'notes-app',
    machine: MACHINE,
    checksPassed: 'CI passed',
    rows: {
      local: 'Fix roadmap issue timestamps',
      chat: 'Explain the auth token flow',
      firstGithub: 'Add health endpoint and version test',
      secondGithub: 'Plan keyboard shortcuts settings',
    },
  },
  zh: {
    byProject: '按项目',
    byStatus: '按状态',
    focus: '进行中（Focus）',
    later: '稍后（Later）',
    settled: '已完成（Settled）',
    localProjects: '本地项目',
    chats: '对话',
    githubWorktrees: 'GitHub Worktrees',
    repo: REPO,
    folder: 'notes-app',
    machine: MACHINE,
    checksPassed: 'CI 已通过',
    rows: {
      local: '修复路线图时间戳问题',
      chat: '解释登录令牌流程',
      firstGithub: '新增健康检查接口与版本测试',
      secondGithub: '规划键盘快捷键设置',
    },
  },
  'zh-hant': {
    byProject: '依專案',
    byStatus: '依狀態',
    focus: 'Focus',
    later: 'Later',
    settled: 'Settled',
    localProjects: '本機專案',
    chats: '對話',
    githubWorktrees: 'GitHub Worktrees',
    repo: REPO,
    folder: 'notes-app',
    machine: MACHINE,
    checksPassed: 'CI 已通過',
    rows: {
      local: '修復路線圖時間戳記問題',
      chat: '說明驗證權杖流程',
      firstGithub: '新增健康檢查端點與版本測試',
      secondGithub: '規劃鍵盤快捷鍵設定',
    },
  },
  ja: {
    byProject: 'プロジェクト別',
    byStatus: 'ステータス別',
    focus: 'Focus',
    later: 'Later',
    settled: 'Settled',
    localProjects: 'ローカルプロジェクト',
    chats: 'チャット',
    githubWorktrees: 'GitHub Worktrees',
    repo: REPO,
    folder: 'notes-app',
    machine: MACHINE,
    checksPassed: 'CI 合格',
    rows: {
      local: 'ロードマップのタイムスタンプ不具合を修正',
      chat: '認証トークンの流れを説明',
      firstGithub: 'ヘルスチェック API とバージョンテストを追加',
      secondGithub: 'キーボードショートカット設定を計画',
    },
  },
  ko: {
    byProject: '프로젝트별',
    byStatus: '상태별',
    focus: 'Focus',
    later: 'Later',
    settled: 'Settled',
    localProjects: '로컬 프로젝트',
    chats: '채팅',
    githubWorktrees: 'GitHub Worktrees',
    repo: REPO,
    folder: 'notes-app',
    machine: MACHINE,
    checksPassed: 'CI 통과',
    rows: {
      local: '로드맵 이슈 타임스탬프 수정',
      chat: '인증 토큰 흐름 설명',
      firstGithub: '헬스 엔드포인트 및 버전 테스트 추가',
      secondGithub: '키보드 단축키 설정 계획',
    },
  },
  es: {
    byProject: 'Por proyecto',
    byStatus: 'Por estado',
    focus: 'Focus',
    later: 'Later',
    settled: 'Settled',
    localProjects: 'Proyectos locales',
    chats: 'Chats',
    githubWorktrees: 'Worktrees de GitHub',
    repo: REPO,
    folder: 'notes-app',
    machine: MACHINE,
    checksPassed: 'CI superado',
    rows: {
      local: 'Corregir marcas de tiempo en el roadmap',
      chat: 'Explicar el flujo de tokens de autenticación',
      firstGithub: 'Añadir endpoint de estado y prueba de versión',
      secondGithub: 'Planificar la configuración de atajos de teclado',
    },
  },
  fr: {
    byProject: 'Par projet',
    byStatus: 'Par statut',
    focus: 'Focus',
    later: 'Later',
    settled: 'Settled',
    localProjects: 'Projets locaux',
    chats: 'Discussions',
    githubWorktrees: 'Worktrees GitHub',
    repo: REPO,
    folder: 'notes-app',
    machine: MACHINE,
    checksPassed: 'CI réussie',
    rows: {
      local: 'Corriger les horodatages de la feuille de route',
      chat: 'Expliquer le flux des jetons d’authentification',
      firstGithub: 'Ajouter un point de terminaison de santé et un test de version',
      secondGithub: 'Planifier les paramètres des raccourcis clavier',
    },
  },
  ru: {
    byProject: 'По проектам',
    byStatus: 'По статусу',
    focus: 'Focus',
    later: 'Later',
    settled: 'Settled',
    localProjects: 'Локальные проекты',
    chats: 'Чаты',
    githubWorktrees: 'GitHub Worktrees',
    repo: REPO,
    folder: 'notes-app',
    machine: MACHINE,
    checksPassed: 'CI пройден',
    rows: {
      local: 'Исправить метки времени в дорожной карте',
      chat: 'Объяснить процесс работы токенов авторизации',
      firstGithub: 'Добавить эндпоинт проверки состояния и тест версии',
      secondGithub: 'Спланировать настройки горячих клавиш',
    },
  },
};

function buildRows(locale: SiteLocale): DocsSessionRow[] {
  const { rows } = COPY[locale];
  return [
    {
      id: 'docs-github-1',
      title: rows.firstGithub,
      kind: 'github',
      statusGroup: 'focus',
      branch: 'feat/health-endpoint',
      prNumber: 2564,
      prStatus: 'open',
      ciState: 'success',
      addedLines: 18,
      deletedLines: 3,
      ageLabel: '2h',
      selected: true,
    },
    {
      id: 'docs-github-2',
      title: rows.secondGithub,
      kind: 'github',
      statusGroup: 'focus',
      branch: 'plan/keyboard-shortcuts',
      ageLabel: '1d',
      working: true,
    },
    {
      id: 'docs-chat-1',
      title: rows.chat,
      kind: 'chat',
      statusGroup: 'later',
      ageLabel: '3h',
      unread: true,
    },
    {
      id: 'docs-local-1',
      title: rows.local,
      kind: 'local',
      statusGroup: 'settled',
      branch: 'codex/fix-roadmap-updated-at',
      ageLabel: '1h',
    },
  ];
}

function SectionLabel({ children }: { children: string }) {
  return (
    <div className="px-2 pb-1 pt-2 text-xs font-semibold text-sidebar-foreground-muted/65">
      {children}
    </div>
  );
}

function GroupHeader({
  icon,
  label,
  repo,
}: {
  icon: 'folder' | 'github';
  label: string;
  repo?: boolean;
}) {
  return (
    <div
      className={cn(
        'flex h-7 min-w-0 items-center gap-1 rounded-md px-2',
        repo
          ? 'text-[0.9em] font-normal text-sidebar-foreground/75'
          : 'text-[0.9em] font-semibold text-sidebar-foreground-muted/65'
      )}
    >
      <span className="relative flex h-5 w-5 shrink-0 items-center justify-center">
        {icon === 'github' ? (
          <GithubMark className="h-3.5 w-3.5 opacity-80" />
        ) : (
          <Folder className="h-3.5 w-3.5 opacity-80" />
        )}
      </span>
      <span className="min-w-0 truncate">{label}</span>
    </div>
  );
}

function toRowData(row: DocsSessionRow, copy: DocsPreviewCopy): SessionListRowData {
  return {
    id: row.id,
    title: row.title,
    status: row.working ? 'working' : 'idle',
    unread: row.unread,
    projectLabel:
      row.kind === 'github' ? copy.repo : row.kind === 'local' ? copy.folder : undefined,
    branch: row.branch,
    updatedLabel: row.ageLabel,
    pr: row.prNumber
      ? {
          url: `https://github.com/${copy.repo}/pull/${row.prNumber}`,
          number: row.prNumber,
          status: row.prStatus ?? 'open',
        }
      : undefined,
  };
}

function toInfoCardData(row: DocsSessionRow, copy: DocsPreviewCopy): SessionInfoCardData {
  return {
    title: row.title,
    repository: row.kind === 'github' ? copy.repo : row.kind === 'local' ? copy.folder : undefined,
    branch: row.branch,
    isWorktree: row.kind === 'github',
    machineName: copy.machine,
    machineOnline: true,
    pr: row.prNumber
      ? {
          url: `https://github.com/${copy.repo}/pull/${row.prNumber}`,
          number: row.prNumber,
          status: row.prStatus ?? 'open',
        }
      : undefined,
    ciLabel: row.ciState === 'success' ? copy.checksPassed : undefined,
    additions: row.addedLines,
    deletions: row.deletedLines,
    updatedLabel: row.ageLabel,
  };
}

export function SessionListPreview({ locale = 'en' }: { locale?: SiteLocale }) {
  const copy = COPY[locale];
  const rows = buildRows(locale);
  const local = rows.filter((row) => row.kind === 'local');
  const chats = rows.filter((row) => row.kind === 'chat');
  const github = rows.filter((row) => row.kind === 'github');
  const defaultSelected = github.find((row) => row.selected) ?? rows[0]!;
  const [selectedId, setSelectedId] = useState(defaultSelected.id);
  const [organize, setOrganize] = useState<'project' | 'status'>('project');
  const selected = rows.find((row) => row.id === selectedId) ?? defaultSelected;

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-sm"
      >
        <div className="flex flex-col lg:flex-row">
          <div className="w-full shrink-0 border-b border-border bg-sidebar-background p-2 lg:w-[272px] lg:border-b-0 lg:border-r">
            <div className="mb-1.5 flex items-center gap-1 px-1">
              <div className="inline-flex rounded-md border border-border/70 bg-background/60 p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setOrganize('project')}
                  className={cn(
                    'rounded px-2 py-0.5 transition-colors',
                    organize === 'project'
                      ? 'bg-background font-medium text-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  {copy.byProject}
                </button>
                <button
                  type="button"
                  onClick={() => setOrganize('status')}
                  className={cn(
                    'rounded px-2 py-0.5 transition-colors',
                    organize === 'status'
                      ? 'bg-background font-medium text-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  {copy.byStatus}
                </button>
              </div>
            </div>

            {organize === 'project' ? (
              <>
                <SectionLabel>{copy.localProjects}</SectionLabel>
                <GroupHeader icon="folder" label={copy.folder} />
                <div className="flex flex-col gap-px">
                  {local.map((row) => (
                    <SessionListRow
                      key={row.id}
                      session={toRowData(row, copy)}
                      selected={row.id === selected.id}
                      onSelect={setSelectedId}
                    />
                  ))}
                </div>
                <SectionLabel>{copy.chats}</SectionLabel>
                <div className="flex flex-col gap-px">
                  {chats.map((row) => (
                    <SessionListRow
                      key={row.id}
                      session={toRowData(row, copy)}
                      selected={row.id === selected.id}
                      onSelect={setSelectedId}
                    />
                  ))}
                </div>
                <SectionLabel>{copy.githubWorktrees}</SectionLabel>
                <GroupHeader icon="github" label={copy.repo} repo />
                <div className="flex flex-col gap-px">
                  {github.map((row) => (
                    <SessionListRow
                      key={row.id}
                      session={toRowData(row, copy)}
                      selected={row.id === selected.id}
                      onSelect={setSelectedId}
                    />
                  ))}
                </div>
              </>
            ) : (
              <>
                {(['focus', 'later', 'settled'] as const).map((group) => (
                  <div key={group}>
                    <SectionLabel>{copy[group]}</SectionLabel>
                    <div className="flex flex-col gap-px">
                      {rows
                        .filter((row) => row.statusGroup === group)
                        .map((row) => (
                          <SessionListRow
                            key={row.id}
                            session={toRowData(row, copy)}
                            selected={row.id === selected.id}
                            onSelect={setSelectedId}
                          />
                        ))}
                    </div>
                  </div>
                ))}
              </>
            )}
          </div>
          <div className="min-w-0 flex-1 bg-background p-3 sm:p-4">
            <div className="mx-auto w-full max-w-sm">
              <SessionInfoCard info={toInfoCardData(selected, copy)} />
            </div>
          </div>
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}
