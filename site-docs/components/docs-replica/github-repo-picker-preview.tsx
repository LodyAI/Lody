import { useState } from 'react';
import { ComposerShell, RepoBranchPickerBar, RunConfigTriggerChip } from '@lody/views/composer';
import { OpenAIIcon } from '@lody/views/icons';
import { WorktreeCheckboxPill } from '@lody/views/shared/workdir-mode-selector';
import type { SiteLocale } from '@site/src/site-pages/shared';
import { SiteViewsPreviewScope } from '../views-preview-scope';

type Copy = {
  branch: string;
  caption: string;
  permission: string;
  placeholder: string;
  repo: string;
};

const COPY: Record<SiteLocale, Copy> = {
  en: {
    branch: 'main',
    caption:
      'Interactive composer preview powered by @lody/views. Pick a repository, branch, and worktree option.',
    permission: 'Agent (full access)',
    placeholder: 'Tell the agent what you need.',
    repo: 'loro-dev/lody',
  },
  zh: {
    branch: 'main',
    caption: '由 @lody/views 驱动的真实输入框组件。可直接切换仓库、分支与 worktree 选项。',
    permission: 'Agent（完全访问）',
    placeholder: '告诉 Agent 你需要什么。',
    repo: 'loro-dev/lody',
  },
  'zh-hant': {
    branch: 'main',
    caption: '由 @lody/views 驅動的真實輸入框元件。可直接切換儲存庫、分支與 worktree 選項。',
    permission: 'Agent（完全存取）',
    placeholder: '告訴 Agent 你需要什麼。',
    repo: 'loro-dev/lody',
  },
  ja: {
    branch: 'main',
    caption:
      '@lody/views で描画される入力欄プレビューです。リポジトリ・ブランチ・worktree を切り替えられます。',
    permission: 'Agent（フルアクセス）',
    placeholder: 'エージェントにやりたいことを伝えてください。',
    repo: 'loro-dev/lody',
  },
  ko: {
    branch: 'main',
    caption:
      '@lody/views 기반 입력창 미리보기입니다. 저장소, 브랜치, worktree 옵션을 직접 전환해 보세요.',
    permission: 'Agent(전체 액세스)',
    placeholder: '에이전트에게 필요한 작업을 알려주세요.',
    repo: 'loro-dev/lody',
  },
  es: {
    branch: 'main',
    caption:
      'Compositor interactivo de @lody/views. Selecciona un repositorio, su rama y la opción de worktree.',
    permission: 'Agent (acceso total)',
    placeholder: 'Indica al agente qué necesitas.',
    repo: 'loro-dev/lody',
  },
  fr: {
    branch: 'main',
    caption:
      'Zone de saisie interactive @lody/views. Choisissez un dépôt, sa branche et l’option worktree.',
    permission: 'Agent (accès complet)',
    placeholder: 'Indiquez à l’agent ce dont vous avez besoin.',
    repo: 'loro-dev/lody',
  },
  ru: {
    branch: 'main',
    caption:
      'Интерактивный компонент ввода из @lody/views. Выберите репозиторий, ветку и режим worktree.',
    permission: 'Agent (полный доступ)',
    placeholder: 'Расскажите агенту, что нужно сделать.',
    repo: 'loro-dev/lody',
  },
};

const DEMO_REPOS = [
  { value: 'loro-dev/lody', label: 'loro-dev/lody' },
  { value: 'loro-dev/loro', label: 'loro-dev/loro' },
  { value: 'loro-dev/loro-mirror', label: 'loro-dev/loro-mirror' },
];

const DEMO_BRANCHES = [
  { value: 'main', label: 'main' },
  { value: 'feat/pure-views', label: 'feat/pure-views' },
  { value: 'fix/docs-theme', label: 'fix/docs-theme' },
];

export function GithubRepoPickerPreview({ locale = 'en' }: { locale?: SiteLocale }) {
  const copy = COPY[locale];
  const [repo, setRepo] = useState(copy.repo);
  const [branch, setBranch] = useState(copy.branch);
  const [worktree, setWorktree] = useState(true);
  const [draft, setDraft] = useState('');

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm sm:p-6"
      >
        <div className="mx-auto w-full max-w-2xl">
          <ComposerShell
            value={draft}
            onChange={setDraft}
            placeholder={copy.placeholder}
            headerSlot={
              <RepoBranchPickerBar
                repositories={DEMO_REPOS}
                selectedRepo={repo}
                onSelectRepo={setRepo}
                branches={DEMO_BRANCHES}
                selectedBranch={branch}
                onSelectBranch={setBranch}
                trailingSlot={
                  <WorktreeCheckboxPill checked={worktree} onCheckedChange={setWorktree} />
                }
              />
            }
            footerLeft={
              <RunConfigTriggerChip
                icon={<OpenAIIcon className="h-3.5 w-3.5" />}
                modelLabel="5.3-codex"
                thinkingLabel="xhigh"
                permissionLabel={copy.permission}
              />
            }
          />
        </div>
      </SiteViewsPreviewScope>
      <div className="mt-2 text-center text-xs text-muted-foreground">{copy.caption}</div>
    </div>
  );
}
