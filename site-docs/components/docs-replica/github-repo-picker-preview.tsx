import { useState } from 'react';
import { ComposerShell, RepoBranchPickerBar, RunConfigTriggerChip } from '@lody/views/composer';
import { OpenAIIcon } from '@lody/views/icons';
import { cn } from '@lody/views/lib/cn';
import { WorktreeCheckboxPill } from '@lody/views/shared/workdir-mode-selector';
import type { SiteLocale } from '@site/src/site-pages/shared';
import { SiteViewsPreviewScope } from '../views-preview-scope';

type Copy = {
  branch: string;
  permission: string;
  placeholder: string;
  repo: string;
  steps: { repo: string; worktree: string; runConfig: string };
};

const COPY: Record<SiteLocale, Copy> = {
  en: {
    branch: 'main',
    permission: 'Agent (full access)',
    placeholder: 'Tell the agent what you need.',
    repo: 'acme/web-app',
    steps: { repo: 'Repo & branch', worktree: 'Worktree', runConfig: 'Model & permissions' },
  },
  zh: {
    branch: 'main',
    permission: 'Agent（完全访问）',
    placeholder: '告诉 Agent 你需要什么。',
    repo: 'acme/web-app',
    steps: { repo: '仓库与分支', worktree: 'Worktree', runConfig: '模型与权限' },
  },
  'zh-hant': {
    branch: 'main',
    permission: 'Agent（完全存取）',
    placeholder: '告訴 Agent 你需要什麼。',
    repo: 'acme/web-app',
    steps: { repo: '儲存庫與分支', worktree: 'Worktree', runConfig: '模型與權限' },
  },
  ja: {
    branch: 'main',
    permission: 'Agent（フルアクセス）',
    placeholder: 'エージェントにやりたいことを伝えてください。',
    repo: 'acme/web-app',
    steps: { repo: 'リポジトリ・ブランチ', worktree: 'Worktree', runConfig: 'モデルと権限' },
  },
  ko: {
    branch: 'main',
    permission: 'Agent(전체 액세스)',
    placeholder: '에이전트에게 필요한 작업을 알려주세요.',
    repo: 'acme/web-app',
    steps: { repo: '저장소·브랜치', worktree: 'Worktree', runConfig: '모델·권한' },
  },
  es: {
    branch: 'main',
    permission: 'Agent (acceso total)',
    placeholder: 'Indica al agente qué necesitas.',
    repo: 'acme/web-app',
    steps: { repo: 'Repo y rama', worktree: 'Worktree', runConfig: 'Modelo y permisos' },
  },
  fr: {
    branch: 'main',
    permission: 'Agent (accès complet)',
    placeholder: 'Indiquez à l’agent ce dont vous avez besoin.',
    repo: 'acme/web-app',
    steps: { repo: 'Dépôt et branche', worktree: 'Worktree', runConfig: 'Modèle et droits' },
  },
  ru: {
    branch: 'main',
    permission: 'Agent (полный доступ)',
    placeholder: 'Расскажите агенту, что нужно сделать.',
    repo: 'acme/web-app',
    steps: { repo: 'Репо и ветка', worktree: 'Worktree', runConfig: 'Модель и права' },
  },
};

const DEMO_REPOS = [
  { value: 'acme/web-app', label: 'acme/web-app' },
  { value: 'acme/api-server', label: 'acme/api-server' },
  { value: 'acme/shared-sdk', label: 'acme/shared-sdk' },
];

const DEMO_BRANCHES = [
  { value: 'main', label: 'main' },
  { value: 'feat/health-check', label: 'feat/health-check' },
  { value: 'fix/token-refresh', label: 'fix/token-refresh' },
];

type FocusTarget = 'repo' | 'worktree' | 'runConfig';

const SPOTLIGHT =
  'rounded-lg ring-2 ring-primary ring-offset-2 ring-offset-background transition-shadow';

export function GithubRepoPickerPreview({
  locale = 'en',
  initialDraft = '',
}: {
  locale?: SiteLocale;
  initialDraft?: string;
}) {
  const copy = COPY[locale];
  const [repo, setRepo] = useState(copy.repo);
  const [branch, setBranch] = useState(copy.branch);
  const [worktree, setWorktree] = useState(true);
  const [draft, setDraft] = useState(initialDraft);
  const [focus, setFocus] = useState<FocusTarget>('repo');

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm sm:p-6"
      >
        <div className="mx-auto w-full max-w-2xl space-y-3">
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            {(
              [
                ['repo', 1, copy.steps.repo],
                ['worktree', 2, copy.steps.worktree],
                ['runConfig', 3, copy.steps.runConfig],
              ] as const
            ).map(([id, num, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setFocus(id)}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-medium transition-colors',
                  focus === id
                    ? 'border-primary bg-primary/10 text-foreground'
                    : 'border-border bg-card text-muted-foreground hover:text-foreground'
                )}
              >
                <span className="flex h-4 w-4 items-center justify-center rounded-full bg-primary text-[10px] font-bold text-primary-foreground">
                  {num}
                </span>
                {label}
              </button>
            ))}
          </div>

          <ComposerShell
            value={draft}
            onChange={setDraft}
            placeholder={copy.placeholder}
            headerSlot={
              <div className={cn(focus === 'repo' && SPOTLIGHT)}>
                <RepoBranchPickerBar
                  repositories={DEMO_REPOS}
                  selectedRepo={repo}
                  onSelectRepo={setRepo}
                  branches={DEMO_BRANCHES}
                  selectedBranch={branch}
                  onSelectBranch={setBranch}
                  trailingSlot={
                    <div className={cn(focus === 'worktree' && SPOTLIGHT)}>
                      <WorktreeCheckboxPill checked={worktree} onCheckedChange={setWorktree} />
                    </div>
                  }
                />
              </div>
            }
            footerLeft={
              <div className={cn(focus === 'runConfig' && SPOTLIGHT)}>
                <RunConfigTriggerChip
                  icon={<OpenAIIcon className="h-3.5 w-3.5" />}
                  modelLabel="gpt-5.4"
                  thinkingLabel="High"
                  permissionLabel={copy.permission}
                />
              </div>
            }
          />
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}
