import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Meta, StoryObj } from '@storybook/react';
import { createStore, Provider as JotaiProvider, useAtomValue } from 'jotai';
import {
  AGENT_ROLE_VERSION,
  applyTextRewrites,
  getLodySessionPresenceKey,
  getSessionRoomId,
  parseTodayPasteText,
  workspaceFlockKeys,
  type AgentRole,
  type LodyPresenceInstanceId,
  type MachineId,
  type SessionHistoryParsed,
  type SessionId,
  type SessionMeta,
  type TodayDate,
} from '@lody/shared';
import { userAtom } from '@/atoms';
import { sessionMetaCacheAtom } from '@/atoms/doc-meta';
import { lodyPresenceNowMsAtom, lodyPresenceStatesAtom } from '@/atoms/presence';
import { runtimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { PrTabView } from '@/components/sessions/pr-tab-view';
import { SessionInfoBar } from '@/components/sessions/session-info-bar';
import { SessionSidePanelTabBar } from '@/components/sessions/session-side-panel-tab-bar';
import { TerminalDock } from '@/components/terminal/terminal-dock';
import {
  terminalControllerAtom,
  terminalDockOpenAtom,
} from '@/components/terminal/terminal-controller';
import { TodayColumnSash, TodayPinnedCard } from '@/components/today/today-pinned-column';
import type { SessionListRow } from '@/components/session-list';
import { StatusModeOwnerFilter, StoryLayout, buildOpenedDemoRow } from './LoroSidebar.stories';
import {
  SessionConversationStoryHarness,
  type SessionShowcaseFixture,
} from './SessionConversationPage.stories';
import { baseData, storyCallbacks } from './PrTabView.stories';
import { useStoryPullRequestLinks } from './SessionPullRequestLinks.stories';
import { StoryTerminalChannel } from './TerminalDock.stories';
import { PinnedTodayToolbar } from './TodayDayStream.stories';
import { TodayConversationsPane, todayLine } from './TodayConversations.stories';

/**
 * Marketing screenshots of the desktop workspace, assembled from production
 * components with localized synthetic content. `Workspace` is the Status + team
 * sidebar, Today pinned beside it with member and conversation mentions, and the
 * parent conversation that hands work to two Agent Roles. `Review` is the same
 * conversation with the PR panel and the terminal dock.
 */

type Copy = {
  parent: string;
  engineerTask: string;
  reviewerTask: string;
  flaky: string;
  e2ee: string;
  clipping: string;
  ios: string;
  notes: string;
  electron: string;
  cliFlag: string;
  benchmark: string;
  engineer: string;
  reviewer: string;
  zixuan: string;
  machine: string;
  ask: (engineer: string, reviewer: string) => string;
  split: string;
  done: string;
  teammate: (reviewer: string) => string;
  composer: string;
  today: {
    clipping: [string, string];
    parent: [string, string, string];
    ios: [string, string, string];
    e2ee: string;
    notes: string;
    tasks: string;
  };
};

const COPY: Record<string, Copy> = {
  en: {
    parent: 'Ship share-with-team v2',
    engineerTask: 'Implement the share sheet',
    reviewerTask: 'Review the share sheet changes',
    flaky: 'Fix the flaky popover selection test',
    e2ee: 'Document the E2EE recovery flow',
    clipping: 'Fix sidebar highlight clipping',
    ios: 'Native iOS migration',
    notes: 'Draft the 0.118 release notes',
    electron: 'Upgrade Electron to 44',
    cliFlag: 'Rename the CLI flag',
    benchmark: 'Benchmark the new store',
    engineer: 'Engineer',
    reviewer: 'Reviewer',
    zixuan: 'Zixuan',
    machine: "Leon's MacBook Pro",
    ask: (e, r) =>
      `Ship share-with-team v2. Have ${e} implement it, then ${r} review the changes before we open the PRs.`,
    split: 'I split this into two child sessions, each run by its own Agent Role.',
    done: 'The Engineer is done; the Reviewer asked for one change and the Engineer fixed it. Both PRs are linked to this session.',
    teammate: (r) => `${r} can you also check the share sheet in a narrow window?`,
    composer: 'Merge both PRs once CI passes.',
    today: {
      clipping: ['Merge ', ' before standup, CI is green'],
      parent: ['', ' is split between the Engineer and the Reviewer; waiting on ', ''],
      ios: ['Sync with ', ' on ', ''],
      e2ee: ' needs a permission answer',
      notes: 'Afternoon: ',
      tasks: '- [ ] Reply to the plugin author\n- [x] Book the 0.118 release review',
    },
  },
  zh_CN: {
    parent: '上线团队共享 v2',
    engineerTask: '实现共享面板',
    reviewerTask: '审查共享面板改动',
    flaky: '修复不稳定的弹层选择测试',
    e2ee: '梳理 E2EE 恢复流程',
    clipping: '修复侧边栏高亮被裁切',
    ios: '原生 iOS 迁移',
    notes: '起草 0.118 发布说明',
    electron: '升级 Electron 到 44',
    cliFlag: '重命名 CLI 参数',
    benchmark: '评估新存储的性能',
    engineer: '工程师',
    reviewer: '审查员',
    zixuan: '子轩',
    machine: 'Leon 的 MacBook Pro',
    ask: (e, r) => `上线团队共享 v2。让 ${e} 先实现，再让 ${r} 检查改动，然后再开 PR。`,
    split: '我把它拆成了两个子会话，分别由不同的 Agent Role 执行。',
    done: '工程师已经完成；审查员要求改一处，工程师已修复。两个 PR 都已关联到这个会话。',
    teammate: (r) => `${r} 也帮忙看下窄窗口下的共享面板？`,
    composer: 'CI 通过后合并这两个 PR。',
    today: {
      clipping: ['站会前合掉', '，CI 已经绿了'],
      parent: ['', '拆给了工程师和审查员，等', '看完窄窗口'],
      ios: ['和', '对一下', '的进度'],
      e2ee: '在等权限确认',
      notes: '下午：',
      tasks: '- [ ] 回复插件作者的问题\n- [x] 约好 0.118 发布评审',
    },
  },
  zh_Hant: {
    parent: '上線團隊共享 v2',
    engineerTask: '實作共享面板',
    reviewerTask: '審查共享面板變更',
    flaky: '修復不穩定的彈出層選取測試',
    e2ee: '整理 E2EE 復原流程',
    clipping: '修復側邊欄醒目提示被裁切',
    ios: '原生 iOS 遷移',
    notes: '起草 0.118 發行說明',
    electron: '升級 Electron 到 44',
    cliFlag: '重新命名 CLI 參數',
    benchmark: '評估新儲存層的效能',
    engineer: '工程師',
    reviewer: '審查員',
    zixuan: '子軒',
    machine: 'Leon 的 MacBook Pro',
    ask: (e, r) => `上線團隊共享 v2。讓 ${e} 先實作，再讓 ${r} 檢查變更，然後再開 PR。`,
    split: '我把它拆成了兩個子對話，分別由不同的 Agent Role 執行。',
    done: '工程師已經完成；審查員要求改一處，工程師已修正。兩個 PR 都已關聯到這個對話。',
    teammate: (r) => `${r} 也幫忙看一下窄視窗下的共享面板？`,
    composer: 'CI 通過後合併這兩個 PR。',
    today: {
      clipping: ['站會前合併', '，CI 已經綠了'],
      parent: ['', '拆給了工程師和審查員，等', '看完窄視窗'],
      ios: ['和', '對一下', '的進度'],
      e2ee: '在等權限確認',
      notes: '下午：',
      tasks: '- [ ] 回覆外掛作者的問題\n- [x] 約好 0.118 發行審查',
    },
  },
  ja: {
    parent: 'チーム共有 v2 をリリース',
    engineerTask: '共有パネルを実装',
    reviewerTask: '共有パネルの変更をレビュー',
    flaky: '不安定なポップオーバー選択テストを修正',
    e2ee: 'E2EE 復旧フローを整理',
    clipping: 'サイドバーのハイライト切れを修正',
    ios: 'ネイティブ iOS への移行',
    notes: '0.118 のリリースノートを下書き',
    electron: 'Electron 44 へアップグレード',
    cliFlag: 'CLI フラグの名前を変更',
    benchmark: '新しいストアのベンチマーク',
    engineer: 'エンジニア',
    reviewer: 'レビュアー',
    zixuan: 'Zixuan',
    machine: 'Leon の MacBook Pro',
    ask: (e, r) =>
      `チーム共有 v2 をリリースしたい。まず ${e} が実装して、${r} が変更を確認してから PR を出して。`,
    split: '2 つの子会話に分けて、それぞれ別の Agent Role に任せました。',
    done: 'エンジニアの作業は完了。レビュアーの指摘 1 件もエンジニアが修正済みです。2 つの PR をこの会話に関連付けました。',
    teammate: (r) => `${r} 狭いウィンドウでの共有パネルも見てもらえる？`,
    composer: 'CI が通ったら 2 つの PR をマージして。',
    today: {
      clipping: ['朝会前に', 'をマージ、CI は通過済み'],
      parent: ['', 'はエンジニアとレビュアーに分担済み、', 'の狭幅チェック待ち'],
      ios: ['', 'と', 'の進捗をすり合わせ'],
      e2ee: 'は権限の確認待ち',
      notes: '午後：',
      tasks: '- [ ] プラグイン作者に返信\n- [x] 0.118 のリリースレビューを予約',
    },
  },
  ko: {
    parent: '팀 공유 v2 출시',
    engineerTask: '공유 패널 구현',
    reviewerTask: '공유 패널 변경 사항 리뷰',
    flaky: '불안정한 팝오버 선택 테스트 수정',
    e2ee: 'E2EE 복구 흐름 정리',
    clipping: '사이드바 하이라이트 잘림 수정',
    ios: '네이티브 iOS 마이그레이션',
    notes: '0.118 릴리스 노트 초안',
    electron: 'Electron 44로 업그레이드',
    cliFlag: 'CLI 플래그 이름 변경',
    benchmark: '새 스토어 벤치마크',
    engineer: '엔지니어',
    reviewer: '리뷰어',
    zixuan: 'Zixuan',
    machine: 'Leon의 MacBook Pro',
    ask: (e, r) =>
      `팀 공유 v2를 출시하자. 먼저 ${e}가 구현하고, ${r}가 변경 사항을 확인한 뒤에 PR을 열어 줘.`,
    split: '두 개의 하위 대화로 나누고, 각각 다른 Agent Role이 맡도록 했습니다.',
    done: '엔지니어 작업이 끝났고, 리뷰어가 요청한 한 가지도 엔지니어가 고쳤습니다. 두 PR 모두 이 대화에 연결했습니다.',
    teammate: (r) => `${r} 좁은 창에서 공유 패널도 확인해 줄래요?`,
    composer: 'CI가 통과하면 두 PR을 병합해 줘.',
    today: {
      clipping: ['스탠드업 전에 ', ' 병합, CI 통과'],
      parent: ['', ' 엔지니어와 리뷰어에게 분담, ', ' 좁은 창 확인 대기'],
      ios: ['', '와 ', ' 진행 상황 맞추기'],
      e2ee: ' 권한 응답 대기 중',
      notes: '오후: ',
      tasks: '- [ ] 플러그인 작성자에게 답장\n- [x] 0.118 릴리스 리뷰 일정 잡기',
    },
  },
  es: {
    parent: 'Lanzar compartir con el equipo v2',
    engineerTask: 'Implementar el panel de compartir',
    reviewerTask: 'Revisar los cambios del panel de compartir',
    flaky: 'Arreglar el test inestable de selección del popover',
    e2ee: 'Documentar el flujo de recuperación E2EE',
    clipping: 'Arreglar el resaltado recortado de la barra lateral',
    ios: 'Migración a iOS nativo',
    notes: 'Redactar las notas de la versión 0.118',
    electron: 'Actualizar Electron a 44',
    cliFlag: 'Renombrar la opción de la CLI',
    benchmark: 'Medir el rendimiento del nuevo almacén',
    engineer: 'Ingeniero',
    reviewer: 'Revisor',
    zixuan: 'Zixuan',
    machine: 'MacBook Pro de Leon',
    ask: (e, r) =>
      `Lancemos compartir con el equipo v2. Que ${e} lo implemente y que ${r} revise los cambios antes de abrir los PR.`,
    split: 'Lo dividí en dos conversaciones hijas, cada una a cargo de su propio Agent Role.',
    done: 'El Ingeniero terminó; el Revisor pidió un cambio y el Ingeniero lo corrigió. Los dos PR están vinculados a esta conversación.',
    teammate: (r) => `${r} ¿puedes revisar también el panel de compartir en una ventana estrecha?`,
    composer: 'Fusiona los dos PR cuando pase la CI.',
    today: {
      clipping: ['Fusionar ', ' antes del standup, la CI está en verde'],
      parent: ['', ' está repartido entre el Ingeniero y el Revisor; falta que ', ' revise la ventana estrecha'],
      ios: ['Repasar con ', ' el avance de ', ''],
      e2ee: ' espera una respuesta de permisos',
      notes: 'Por la tarde: ',
      tasks: '- [ ] Responder al autor del plugin\n- [x] Agendar la revisión de la 0.118',
    },
  },
  fr: {
    parent: 'Livrer le partage en équipe v2',
    engineerTask: 'Implémenter le panneau de partage',
    reviewerTask: 'Relire les changements du panneau de partage',
    flaky: 'Corriger le test instable de sélection du popover',
    e2ee: 'Documenter le parcours de récupération E2EE',
    clipping: 'Corriger la surbrillance rognée de la barre latérale',
    ios: 'Migration vers iOS natif',
    notes: 'Rédiger les notes de version 0.118',
    electron: 'Passer à Electron 44',
    cliFlag: "Renommer l'option de la CLI",
    benchmark: 'Mesurer les performances du nouveau store',
    engineer: 'Ingénieur',
    reviewer: 'Relecteur',
    zixuan: 'Zixuan',
    machine: 'MacBook Pro de Leon',
    ask: (e, r) =>
      `Livrons le partage en équipe v2. ${e} l'implémente d'abord, puis ${r} relit les changements avant d'ouvrir les PR.`,
    split: "Je l'ai découpé en deux conversations enfants, chacune confiée à son propre Agent Role.",
    done: "L'Ingénieur a terminé ; le Relecteur a demandé une modification, que l'Ingénieur a corrigée. Les deux PR sont liées à cette conversation.",
    teammate: (r) => `${r} tu peux aussi vérifier le panneau de partage dans une fenêtre étroite ?`,
    composer: 'Fusionne les deux PR une fois la CI au vert.',
    today: {
      clipping: ['Fusionner ', ' avant le stand-up, la CI est au vert'],
      parent: ['', " est réparti entre l'Ingénieur et le Relecteur ; on attend que ", ' vérifie la fenêtre étroite'],
      ios: ['Faire le point avec ', ' sur ', ''],
      e2ee: ' attend une réponse de permission',
      notes: 'Cet après-midi : ',
      tasks: "- [ ] Répondre à l'auteur du plugin\n- [x] Caler la revue de la 0.118",
    },
  },
  ru: {
    parent: 'Выпустить общий доступ для команды v2',
    engineerTask: 'Реализовать панель общего доступа',
    reviewerTask: 'Проверить изменения панели общего доступа',
    flaky: 'Починить нестабильный тест выбора во всплывающем окне',
    e2ee: 'Описать процесс восстановления E2EE',
    clipping: 'Исправить обрезанную подсветку в боковой панели',
    ios: 'Переход на нативный iOS',
    notes: 'Набросать заметки к релизу 0.118',
    electron: 'Обновить Electron до 44',
    cliFlag: 'Переименовать флаг CLI',
    benchmark: 'Замерить производительность нового хранилища',
    engineer: 'Инженер',
    reviewer: 'Ревьюер',
    zixuan: 'Zixuan',
    machine: 'MacBook Pro Леона',
    ask: (e, r) =>
      `Выпускаем общий доступ для команды v2. Пусть ${e} реализует, а ${r} проверит изменения, потом откроем PR.`,
    split: 'Я разбил задачу на два дочерних разговора, у каждого своя Agent Role.',
    done: 'Инженер закончил; Ревьюер попросил одну правку, и Инженер её внёс. Оба PR привязаны к этому разговору.',
    teammate: (r) => `${r} посмотришь ещё панель общего доступа в узком окне?`,
    composer: 'Влей оба PR, когда пройдёт CI.',
    today: {
      clipping: ['Влить ', ' до стендапа, CI зелёный'],
      parent: ['', ' разделён между Инженером и Ревьюером; ждём, пока ', ' проверит узкое окно'],
      ios: ['Сверить с ', ' прогресс по задаче ', ''],
      e2ee: ' ждёт ответа на запрос разрешения',
      notes: 'После обеда: ',
      tasks: '- [ ] Ответить автору плагина\n- [x] Назначить ревью релиза 0.118',
    },
  },
};

const copyFor = (locale: string): Copy => COPY[locale] ?? COPY.en!;

const NOW = Date.now();
const MINUTE = 60_000;
const TODAY = new Date(NOW).toISOString().slice(0, 10) as TodayDate;
const LEON = 'user-storybook-session-page';
const ZIXUAN = 'showcase-zixuan';
const WIBUS = 'showcase-wibus';
const REPO = 'LodyAI/Lody';
const AVATARS = {
  [LEON]: new URL('./fixtures/avatars/Leeeon233.jpg', import.meta.url).href,
  [ZIXUAN]: new URL('./fixtures/avatars/zxch3n.jpg', import.meta.url).href,
  [WIBUS]: new URL('./fixtures/avatars/wibus-wee.jpg', import.meta.url).href,
};
const IDS = {
  parent: 'showcase-parent',
  engineer: 'showcase-engineer',
  reviewer: 'showcase-reviewer',
  flaky: 'showcase-flaky',
  e2ee: 'showcase-e2ee',
  clipping: 'showcase-clipping',
  ios: 'showcase-ios',
  notes: 'showcase-notes',
  electron: 'showcase-electron',
  cliFlag: 'showcase-cli-flag',
  benchmark: 'showcase-benchmark',
} as const;

const role = (id: string, name: string, emoji: string): AgentRole => ({
  v: AGENT_ROLE_VERSION,
  id: id as AgentRole['id'],
  ownerUserId: LEON,
  visibility: 'workspace',
  name,
  emoji,
  machineId: 'showcase-machine' as AgentRole['machineId'],
  agentConfigId: 'showcase-config' as AgentRole['agentConfigId'],
  runConfig: {},
  promptPrefix: '',
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
});

const roles = (copy: Copy) => [
  role('role-engineer', copy.engineer, '🛠️'),
  role('role-reviewer', copy.reviewer, '🔍'),
];

/** Session metadata the Today mentions and the child-session card read. */
function sessionMetas(copy: Copy): Array<{ id: string; title: string; meta: Partial<SessionMeta> }> {
  const read = { lastMessageAt: NOW - 30 * MINUTE, lastReadAt: NOW };
  return [
    { id: IDS.parent, title: copy.parent, meta: read },
    {
      id: IDS.engineer,
      title: copy.engineerTask,
      meta: { ...read, cliType: 'builtin', agentType: 'claude', agentRoleId: 'role-engineer' },
    },
    {
      id: IDS.reviewer,
      title: copy.reviewerTask,
      meta: { ...read, cliType: 'builtin', agentType: 'codex', agentRoleId: 'role-reviewer' },
    },
    { id: IDS.flaky, title: copy.flaky, meta: read },
    { id: IDS.e2ee, title: copy.e2ee, meta: read },
    { id: IDS.clipping, title: copy.clipping, meta: { ...read, lastReadAt: NOW - 60 * MINUTE } },
    { id: IDS.ios, title: copy.ios, meta: read },
    { id: IDS.notes, title: copy.notes, meta: read },
  ].map((entry) => ({
    ...entry,
    meta: { ...entry.meta, createdAt: NOW - 600 * MINUTE } as unknown as Partial<SessionMeta>,
  }));
}

function seedShowcase(store: ReturnType<typeof createStore>, copy: Copy) {
  store.set(sessionMetaCacheAtom, (previous) => {
    const next = { ...previous };
    for (const entry of sessionMetas(copy)) {
      next[getSessionRoomId(entry.id as SessionId)] = {
        id: entry.id,
        title: entry.title,
        machineId: 'showcase-machine',
        userId: LEON,
        ...entry.meta,
      } as unknown as SessionMeta;
    }
    return next;
  });
  const presence = (sessionId: string, type: 'running' | 'requestPermission') => ({
    kind: 'session' as const,
    sessionId: sessionId as SessionId,
    machineId: 'showcase-machine' as MachineId,
    instanceId: `showcase-${sessionId}` as LodyPresenceInstanceId,
    status: { type },
    updatedAt: NOW,
  });
  store.set(lodyPresenceStatesAtom, (previous) => ({
    ...previous,
    [getLodySessionPresenceKey(IDS.parent as SessionId, `showcase-${IDS.parent}` as LodyPresenceInstanceId)]:
      presence(IDS.parent, 'running'),
    [getLodySessionPresenceKey(IDS.flaky as SessionId, `showcase-${IDS.flaky}` as LodyPresenceInstanceId)]:
      presence(IDS.flaky, 'running'),
    [getLodySessionPresenceKey(IDS.e2ee as SessionId, `showcase-${IDS.e2ee}` as LodyPresenceInstanceId)]:
      presence(IDS.e2ee, 'requestPermission'),
  }));
  store.set(lodyPresenceNowMsAtom, NOW);
  store.set(userAtom, { id: LEON, name: 'Leon', email: 'leon@lody.ai', image: AVATARS[LEON] });
  const runtime = store.get(runtimeAtom);
  if (runtime) {
    const catalog = roles(copy);
    store.set(runtimeAtom, {
      ...runtime,
      repo: {
        ...(runtime as { repo?: object }).repo,
        // A read-only catalog: the workspace's Agent Roles, nothing else.
        openFlockDoc: async () => ({
          flock: {
            scan: (options?: { prefix?: readonly unknown[] }) =>
              options?.prefix?.[0] === 'agentRole'
                ? catalog.map((entry) => ({
                    key: workspaceFlockKeys.agentRole(entry.id),
                    value: entry,
                  }))
                : [],
            subscribe: () => () => {},
          },
          joinRoom: async () => ({
            unsubscribe: () => {},
            firstSyncedWithRemote: Promise.resolve(),
          }),
        }),
      },
    } as unknown as WorkspaceRuntime);
  }
}

/** Text with each `@Role` token rewritten into the Agent Role span the composer sends. */
function withRoleMentions(text: string, mentions: Array<{ token: string; role: AgentRole }>) {
  return applyTextRewrites(
    text,
    mentions.map(({ token, role: entry }) => {
      const start = text.indexOf(token);
      return {
        start,
        end: start + token.length,
        replacement: `[Agent Role: ${entry.name} (agentRoleId: ${entry.id})]`,
        span: {
          kind: 'agent_role' as const,
          label: entry.name,
          target: entry.id,
          mark: entry.emoji,
        },
      };
    })
  );
}

function buildHistory(copy: Copy): SessionHistoryParsed[] {
  const [engineer, reviewer] = roles(copy) as [AgentRole, AgentRole];
  const engineerToken = `@${engineer.name}`;
  const reviewerToken = `@${reviewer.name}`;
  const ask = withRoleMentions(copy.ask(engineerToken, reviewerToken), [
    { token: engineerToken, role: engineer },
    { token: reviewerToken, role: reviewer },
  ]);
  const followUp = withRoleMentions(copy.teammate(reviewerToken), [
    { token: reviewerToken, role: reviewer },
  ]);
  const at = (minutes: number) => new Date(NOW - minutes * MINUTE).toISOString();
  return [
    {
      id: 'showcase-user-1',
      role: 'user',
      userId: LEON,
      timestamp: at(40),
      read: true,
      items: [{ type: 'text', ...ask }],
    },
    {
      id: 'showcase-agent-1',
      role: 'assistant',
      timestamp: at(39),
      read: true,
      finished: true,
      endedAt: at(38),
      items: [{ type: 'text', text: copy.split }],
    },
    {
      id: 'showcase-operation',
      role: 'system',
      timestamp: at(38),
      read: true,
      items: [
        {
          type: 'operation_progress',
          operationId: 'showcase-children',
          operationKind: 'session_create_many',
          items: [
            {
              status: 'succeeded',
              label: copy.engineerTask,
              target: { sessionId: IDS.engineer, userTurnId: 'turn-engineer' },
            },
            {
              status: 'succeeded',
              label: copy.reviewerTask,
              target: { sessionId: IDS.reviewer, userTurnId: 'turn-reviewer' },
            },
          ],
        },
      ],
    },
    {
      id: 'showcase-agent-2',
      role: 'assistant',
      timestamp: at(12),
      read: true,
      finished: true,
      endedAt: at(10),
      fileDiff: [
        {
          filePath: 'packages/components/src/components/sharing/session-share-sheet.tsx',
          add: 86,
          del: 21,
        },
        { filePath: 'packages/components/src/components/sharing/share-toast.ts', add: 18, del: 6 },
        { filePath: 'packages/shared/src/session-sharing.ts', add: 17, del: 5 },
      ],
      items: [{ type: 'text', text: copy.done }],
    },
    {
      id: 'showcase-teammate',
      role: 'user',
      userId: ZIXUAN,
      timestamp: at(3),
      read: true,
      items: [{ type: 'text', ...followUp }],
    },
  ] as unknown as SessionHistoryParsed[];
}

const PULL_REQUESTS = {
  project: { kind: 'github', repoFullName: REPO },
  pullRequests: [
    { url: 'https://github.com/LodyAI/lody-docs/pull/212', status: 'open' },
    { url: 'https://github.com/LodyAI/Lody/pull/3601', status: 'open' },
  ],
  pullRequestState: { 'https://github.com/LodyAI/Lody/pull/3601': { s: 'p', t: 1 } },
  'prLink:https://github.com/lodyai/lody/pull/3601': { k: 'l', o: 's', t: 1 },
  'prLink:https://github.com/lodyai/lody-docs/pull/212': { k: 'l', o: 's', t: 2 },
} as unknown as SessionMeta;

function ShowcaseInfoBar({ copy }: { copy: Copy }) {
  const links = useStoryPullRequestLinks(PULL_REQUESTS);
  return (
    <SessionInfoBar
      status={null}
      machine={{
        machineId: 'showcase-machine' as MachineId,
        name: copy.machine,
        isOwn: true,
        isCurrent: true,
        onlineStatus: 'online',
      }}
      projectName={REPO}
      branch="feat/share-v2"
      pr={{ url: 'https://github.com/LodyAI/Lody/pull/3601', status: 'open' }}
      prCiState="p"
      prLinks={links}
      diffStat={{ add: 121, del: 32 }}
      onOpenAllChanges={() => {}}
    />
  );
}

function sidebarRows(copy: Copy): SessionListRow[] {
  const leon = { name: 'Leon', image: AVATARS[LEON] };
  const zixuan = { name: copy.zixuan, image: AVATARS[ZIXUAN] };
  const wibus = { name: 'Wibus', image: AVATARS[WIBUS] };
  const row = (
    id: string,
    title: string,
    parent: string | undefined,
    minutes: number,
    overrides: Partial<SessionListRow>
  ) => buildOpenedDemoRow(id, title, parent, minutes, { repoFullName: REPO, ...overrides });
  return [
    row(IDS.parent, copy.parent, undefined, 2, {
      isWorking: true,
      owner: leon,
      branchName: 'feat/share-v2',
    }),
    row(IDS.engineer, copy.engineerTask, IDS.parent, 12, { owner: leon }),
    row(IDS.reviewer, copy.reviewerTask, IDS.parent, 6, { hasUnreadMessages: true, owner: leon }),
    row(IDS.flaky, copy.flaky, undefined, 4, { isWorking: true, owner: zixuan }),
    row(IDS.e2ee, copy.e2ee, undefined, 20, {
      repoFullName: 'LodyAI/lody-docs',
      isWaitingPermission: true,
      owner: wibus,
    }),
    row(IDS.clipping, copy.clipping, undefined, 40, {
      prUrl: 'https://github.com/LodyAI/Lody/pull/3594',
      prStatus: 'open',
      hasUnreadMessages: true,
      owner: leon,
    }),
    row(IDS.ios, copy.ios, undefined, 90, {
      prUrl: 'https://github.com/LodyAI/Lody/pull/3588',
      prStatus: 'open',
      owner: wibus,
    }),
    row(IDS.notes, copy.notes, undefined, 120, { isPinned: true, owner: zixuan }),
    row(IDS.benchmark, copy.benchmark, undefined, 300, { owner: leon }),
    row(IDS.electron, copy.electron, undefined, 400, { owner: wibus }),
    row(IDS.cliFlag, copy.cliFlag, undefined, 500, { owner: leon }),
  ];
}

const STATUS_PLACEMENT = {
  [IDS.benchmark]: { snoozedUntil: NOW + 24 * 60 * MINUTE },
  [IDS.electron]: { settledAt: NOW - 200 * MINUTE },
  [IDS.cliFlag]: { settledAt: NOW - 300 * MINUTE },
};

function todayPage(copy: Copy) {
  const t = copy.today;
  return [
    todayLine(t.clipping[0], { m: IDS.clipping }, t.clipping[1]),
    todayLine(t.parent[0], { m: IDS.parent }, t.parent[1], { u: ZIXUAN }, t.parent[2]),
    todayLine(t.ios[0], { u: WIBUS }, t.ios[1], { m: IDS.ios }, t.ios[2]),
    todayLine({ m: IDS.e2ee }, t.e2ee),
    todayLine(t.notes, { m: IDS.notes }),
    ...parseTodayPasteText(t.tasks),
  ];
}

function TerminalPanel() {
  const channel = useMemo(() => new StoryTerminalChannel('~/lody'), []);
  const controller = useAtomValue(terminalControllerAtom);
  const open = useAtomValue(terminalDockOpenAtom);
  useEffect(() => {
    if (controller && !open) controller.openNewTerminal();
  }, [controller, open]);
  return <TerminalDock channel={channel} />;
}

function ReviewPanel() {
  return (
    <div style={{ display: 'flex', height: '100%', minHeight: 0, flexDirection: 'column' }}>
      <SessionSidePanelTabBar
        tabs={[{ id: 'pr', label: 'PR #3601', kind: 'pr', closeable: true }]}
        activeTabId="pr"
        onTabSelect={() => {}}
        onTabClose={() => {}}
        closeTabLabel={(label) => label}
      />
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
        <PrTabView {...storyCallbacks} repoFullName={REPO} prNumber={3601} state="ready" data={baseData} />
      </div>
    </div>
  );
}

function Showcase({ locale, variant }: { locale: string; variant: 'workspace' | 'review' }) {
  const copy = copyFor(locale);
  const [store] = useState(() => {
    const next = createStore();
    seedShowcase(next, copy);
    return next;
  });
  const members = useMemo(
    () => [
      { userId: LEON, name: 'Leon', image: AVATARS[LEON] },
      { userId: ZIXUAN, name: copy.zixuan, image: AVATARS[ZIXUAN] },
      { userId: WIBUS, name: 'Wibus', image: AVATARS[WIBUS] },
    ],
    [copy]
  );
  const fixture = useMemo<SessionShowcaseFixture>(
    () => ({
      seedStore: (harnessStore) => seedShowcase(harnessStore, copy),
      users: Object.fromEntries(
        members.map((member) => [member.userId, { name: member.name, image: member.image }])
      ),
      childSessions: [
        { id: IDS.engineer, title: copy.engineerTask },
        { id: IDS.reviewer, title: copy.reviewerTask },
      ],
      infoBar: <ShowcaseInfoBar copy={copy} />,
      agentType: 'claude',
      effort: 'medium',
      sharing: {
        visibility: 'team',
        access: 'edit',
        ownerUserId: LEON,
        memberUserIds: [ZIXUAN, WIBUS],
        availableMembers: members,
        canManage: true,
        machineId: 'showcase-machine' as MachineId,
        localProjectId: null,
        machineName: copy.machine,
        projectName: 'lody',
      },
    }),
    [copy, members]
  );
  const history = useMemo(() => buildHistory(copy), [copy]);
  const page = useMemo(() => todayPage(copy), [copy]);
  const sessions = useMemo(() => sessionMetas(copy), [copy]);
  const baseArgs = StatusModeOwnerFilter.args!;
  const { t } = useTranslation();
  const labels = useMemo(
    () => ({
      schedules: t('schedules.title', 'Schedules'),
      home: t('sidebar.home', 'Home'),
      pinned: t('sidebar.pinned', 'Pinned'),
      myChats: t('sessions.sidebar.my', 'My Tasks'),
      teamChats: t('sessions.sidebar.team', 'All Tasks'),
    }),
    [t]
  );
  return (
    <JotaiProvider store={store}>
      <StoryLayout
        {...(baseArgs as Parameters<typeof StoryLayout>[0])}
        desktopFilterBar={undefined}
        labels={labels}
        workspaceName="Lody"
        workspaces={[{ id: 'ws-1', name: 'Lody', planTier: 'plus', memberCount: 3 }]}
        fullApp
        onTodayClicked={() => {}}
        statusPlacement={STATUS_PLACEMENT}
        sessionListProps={{
          ...baseArgs.sessionListProps!,
          sessions: sidebarRows(copy),
          selectedSessionId: IDS.parent,
        }}
        besideSidebar={
          variant === 'workspace' ? (
            <TodayPinnedCard
              width={400}
              anchored
              label="Today"
              sash={<TodayColumnSash width={400} onWidthChange={() => {}} label="Resize Today" />}
            >
              <PinnedTodayToolbar />
              <TodayConversationsPane
                userId={LEON}
                date={TODAY}
                page={page}
                sessions={sessions}
                members={members}
                placement="pinned"
              />
            </TodayPinnedCard>
          ) : undefined
        }
        storyContent={
          <SessionConversationStoryHarness
            state="idle"
            frame="desktop"
            embedded
            sessionTitle={copy.parent}
            repoFullName={REPO}
            branchName="feat/share-v2"
            composerText={copy.composer}
            composerModelLabel="Fable 5.2"
            historyOverride={history}
            showcase={fixture}
            desktopSidePanel={variant === 'review' ? <ReviewPanel /> : undefined}
            desktopTerminalDock={variant === 'review' ? <TerminalPanel /> : undefined}
          />
        }
      />
    </JotaiProvider>
  );
}

const meta = {
  title: 'Product/Landing Showcase',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Workspace: Story = {
  render: (_args, context) => (
    <Showcase locale={String(context.globals.locale ?? 'en')} variant="workspace" />
  ),
};

export const Review: Story = {
  render: (_args, context) => (
    <Showcase locale={String(context.globals.locale ?? 'en')} variant="review" />
  ),
};
