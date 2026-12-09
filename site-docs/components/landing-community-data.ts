import type { ShowcaseLocale } from '@site/lib/landing-showcase';

export type CommunitySource = 'x' | 'discord' | 'github';

export type CommunityPost = {
  id: string;
  author: string;
  /** X handle (e.g. `@kaito_dev`) or community member tag. */
  handle: string;
  source: CommunitySource;
  /** Path prefix under `/landing/` without extension (loads `.avif` with `.webp` fallback). */
  avatarBase: string;
  /** Optional real post URL. When set, clicking the card opens the original post. */
  href?: string;
  /** Post text. `@lody_ai` mentions are styled inline by LandingCommunitySection. */
  quote: string;
  /** Short feature/topic label at bottom-left. */
  tag: string;
  /** Short display date at bottom-right. */
  date: string;
};

/**
 * Preview placeholder testimonials ready to swap 1:1 with curated real X,
 * Discord, and GitHub posts (add `href` and drop local author avatars under
 * `public/landing/community/` when publishing real links).
 *
 * Portrait bases use the `ja`/`ko`/`es`/`fr` sets so none repeat the `zh` or
 * `en` teammate portraits shown further down the page.
 */
const ZH_POSTS: readonly CommunityPost[] = [
  {
    id: 'zh-1',
    author: '陆泽明',
    handle: '@zeming_builds',
    source: 'x',
    avatarBase: '/landing/avatars/ja-2',
    quote:
      '下楼买杯咖啡的功夫，锁屏灵动岛弹出权限确认，点一下批准回去代码已经跑完测试了。用过 @lody_ai 之后真回不去纯终端了。',
    tag: '灵动岛审批',
    date: '11月18日',
  },
  {
    id: 'zh-2',
    author: '许知微',
    handle: '@zhiwei_pm',
    source: 'x',
    avatarBase: '/landing/avatars/ko-1',
    quote:
      '最戳我的是 @lody_ai 没有把原生能力阉割成通用壳子，Claude Code 的 Plan / Fast 和 Codex 多账号额度预测全都原汁原味保留下来。',
    tag: '原生能力',
    date: '11月14日',
  },
  {
    id: 'zh-3',
    author: '顾承宇',
    handle: '@chengyu_rs',
    source: 'discord',
    avatarBase: '/landing/avatars/es-2',
    quote:
      '公司 Mac Studio 跑了一行 npx lody daemon start，地铁里切 5G 照样丝滑看输出、随时插话纠偏，完全没断流过。',
    tag: '稳定远程控制',
    date: '11月09日',
  },
  {
    id: 'zh-4',
    author: 'Maya Lin',
    handle: '@mayalin_ux',
    source: 'x',
    avatarBase: '/landing/avatars/fr-1',
    quote:
      'Remote external browser preview with click-to-annotate inside @lody_ai saved me from taking twenty screenshots every afternoon. Point at a misaligned button, send straight to the agent.',
    tag: '远程浏览器批注',
    date: '11月05日',
  },
  {
    id: 'zh-5',
    author: '沈亦舟',
    handle: '@yizhou_eng',
    source: 'x',
    avatarBase: '/landing/avatars/ko-2',
    quote:
      '早上开四个并行会话：Claude Code 拆方案、Codex 跑重构、Kimi Code 补文档、Antigravity 做验证，全都挂在同一个工作区里互不打架。',
    tag: '多 Agent 并行',
    date: '11月21日',
  },
  {
    id: 'zh-6',
    author: '程书宁',
    handle: '@shuning_ios',
    source: 'x',
    avatarBase: '/landing/avatars/ja-1',
    quote:
      '居然真能在 Lody 里直接流式看远端 Mac 上的 iOS Simulator 画面，躺在沙发上也能验收原生动画，细节打磨得太用心了。',
    tag: '手机模拟器预览',
    date: '11月16日',
  },
  {
    id: 'zh-7',
    author: '韩景川',
    handle: '@jingchuan_ops',
    source: 'github',
    avatarBase: '/landing/avatars/fr-2',
    quote:
      '直接沿用已有订阅和本地 Magpie 网关、零加价这一点太克制了。开源透明度高，团队评估完安全边界当天就全员切过来了。',
    tag: '沿用已有订阅',
    date: '11月11日',
  },
  {
    id: 'zh-8',
    author: '叶清禾',
    handle: '@qinghe_notes',
    source: 'discord',
    avatarBase: '/landing/avatars/ja-3',
    quote:
      '每天打开 ⌘⇧D 每日笔记，把正在跑的 @会话 和待办挂在同一页大纲里，晚上下班看一眼就知道今天推进了什么，比外部笔记软件顺手太多。',
    tag: '每日笔记',
    date: '11月04日',
  },
  {
    id: 'zh-9',
    author: 'Kenji Sato',
    handle: '@kenji_ships',
    source: 'x',
    avatarBase: '/landing/avatars/es-1',
    quote:
      'Set up three @Roles in @lody_ai for research, drafting, and release checks. One mention fans out the subtasks and reports back cleanly without babysitting tabs.',
    tag: 'Agent Role',
    date: '11月20日',
  },
  {
    id: 'zh-10',
    author: '方致远',
    handle: '@zhiyuan_ai',
    source: 'x',
    avatarBase: '/landing/avatars/ko-3',
    quote:
      '之前用桌面端和 CLI 来回切老丢上下文，现在 @lody_ai 双向同步本地会话历史，在终端开的任务回桌面和手机无缝接着聊。',
    tag: 'CLI 双向同步',
    date: '11月15日',
  },
  {
    id: 'zh-11',
    author: '宋明朗',
    handle: '@minglang_dev',
    source: 'x',
    avatarBase: '/landing/avatars/es-3',
    quote:
      '很喜欢默认私有的设计。平时当个人工作台用完全零打扰，偶尔卡壳了把单条对话共享给同事，对方点进来就能接着接力。',
    tag: '按需共享对话',
    date: '11月08日',
  },
  {
    id: 'zh-12',
    author: '唐嘉言',
    handle: '@jiayan_craft',
    source: 'discord',
    avatarBase: '/landing/avatars/fr-3',
    quote:
      '原生 SwiftUI 的 iOS 客户端手感真的惊艳，滑起来完全不是套壳 WebView，连离线重连和推送都稳得像系统自带应用。',
    tag: '原生双端体验',
    date: '11月02日',
  },
];

const EN_POSTS: readonly CommunityPost[] = [
  {
    id: 'en-1',
    author: 'Kieran Hale',
    handle: '@kieran_ships',
    source: 'x',
    avatarBase: '/landing/avatars/es-2',
    quote:
      'Approved a tool call from my iPhone Dynamic Island while grabbing coffee and walked back to green checks. Hard to go back to plain terminals after @lody_ai.',
    tag: 'Live Activity',
    date: 'Nov 18',
  },
  {
    id: 'en-2',
    author: 'Nadia Okafor',
    handle: '@nadia_eng',
    source: 'x',
    avatarBase: '/landing/avatars/fr-1',
    quote:
      'Love that @lody_ai never flattens native modes into a lowest-common-denominator wrapper. Claude Code Plan/Fast and Codex multi-account quota forecasts work out of the box.',
    tag: 'Native Harnesses',
    date: 'Nov 14',
  },
  {
    id: 'en-3',
    author: 'Tomas Lind',
    handle: '@tomas_rs',
    source: 'discord',
    avatarBase: '/landing/avatars/fr-2',
    quote:
      'One npx lody daemon start on my studio Mac and I can steer sessions from the train across flaky LTE without ever dropping a turn.',
    tag: 'Remote Daemon',
    date: 'Nov 9',
  },
  {
    id: 'en-4',
    author: 'Sora Takahashi',
    handle: '@sora_design',
    source: 'x',
    avatarBase: '/landing/avatars/ja-1',
    quote:
      'Pointing at a layout glitch in the remote external browser preview and sending the annotated element straight back to the agent beats pasting twenty screenshots.',
    tag: 'Browser Annotate',
    date: 'Nov 5',
  },
  {
    id: 'en-5',
    author: 'Devon Mercer',
    handle: '@devon_builds',
    source: 'x',
    avatarBase: '/landing/avatars/es-3',
    quote:
      'Running Claude Code, Codex, Antigravity, and Kimi Code side by side in isolated worktrees with zero tab chaos is my favorite daily setup right now.',
    tag: 'Multi-Agent',
    date: 'Nov 21',
  },
  {
    id: 'en-6',
    author: 'Mina Park',
    handle: '@minapark_ios',
    source: 'x',
    avatarBase: '/landing/avatars/ko-1',
    quote:
      'Streaming the remote iOS Simulator right inside @lody_ai while reviewing a PR from the couch feels almost unfair. Native SwiftUI app feels rock solid too.',
    tag: 'Mobile Simulators',
    date: 'Nov 16',
  },
  {
    id: 'en-7',
    author: 'Henrik Solberg',
    handle: '@henrik_infra',
    source: 'github',
    avatarBase: '/landing/avatars/ja-2',
    quote:
      'Bring your own subscriptions, API keys, or local Magpie gateway with zero token markup. Clean open-source boundaries made security sign-off painless.',
    tag: 'BYO Subscriptions',
    date: 'Nov 11',
  },
  {
    id: 'en-8',
    author: 'Elena Costa',
    handle: '@elena_notes',
    source: 'discord',
    avatarBase: '/landing/avatars/es-1',
    quote:
      '⌘⇧D Today notes wired directly to live @sessions replaced two separate planning apps for me. Every bullet stays attached to the actual work.',
    tag: 'Daily Notes',
    date: 'Nov 4',
  },
  {
    id: 'en-9',
    author: 'Julian Vance',
    handle: '@jvance_ai',
    source: 'x',
    avatarBase: '/landing/avatars/ko-2',
    quote:
      'Pinned three @Roles in @lody_ai for research, drafting, and release prep. One mention fans out subtasks and brings back a tidy summary.',
    tag: 'Agent Roles',
    date: 'Nov 20',
  },
  {
    id: 'en-10',
    author: 'Mei-Ling Zhou',
    handle: '@meiling_dev',
    source: 'x',
    avatarBase: '/landing/avatars/ja-3',
    quote:
      'Bidirectional local CLI session sync is such an underrated detail. Start something in the terminal, pick it right up on desktop or iOS with full history intact.',
    tag: 'CLI Sync',
    date: 'Nov 15',
  },
  {
    id: 'en-11',
    author: 'Gabe Morales',
    handle: '@gabe_ops',
    source: 'x',
    avatarBase: '/landing/avatars/fr-3',
    quote:
      'Private by default for solo work, then flip one switch to share a live session when you want a teammate to jump in and steer alongside you.',
    tag: 'Live Sharing',
    date: 'Nov 8',
  },
  {
    id: 'en-12',
    author: 'Jihoon Seo',
    handle: '@jihoon_craft',
    source: 'discord',
    avatarBase: '/landing/avatars/ko-3',
    quote:
      'Finally a mobile companion that feels genuinely native on iOS and Android instead of a squeezed web wrapper. Instant reconnect and clean push approvals.',
    tag: 'Native Mobile',
    date: 'Nov 2',
  },
];

const ZH_HANT_POSTS: readonly CommunityPost[] = [
  {
    id: 'zh-hant-1',
    author: '陸澤明',
    handle: '@zeming_builds',
    source: 'x',
    avatarBase: '/landing/avatars/ja-2',
    quote:
      '下樓買咖啡時鎖定畫面動態島跳出權限確認，點一下核准回到座位測試已經跑完。用過 @lody_ai 真的回不去純終端了。',
    tag: '動態島審批',
    date: '11月18日',
  },
  {
    id: 'zh-hant-2',
    author: '許知微',
    handle: '@zhiwei_pm',
    source: 'x',
    avatarBase: '/landing/avatars/ko-1',
    quote:
      '最喜歡 @lody_ai 完整保留各家原生能力，Claude Code 的 Plan / Fast 和 Codex 多帳號額度預測完全沒被閹割。',
    tag: '原生能力',
    date: '11月14日',
  },
  {
    id: 'zh-hant-3',
    author: '顧承宇',
    handle: '@chengyu_rs',
    source: 'discord',
    avatarBase: '/landing/avatars/es-2',
    quote:
      '在公司 Mac Studio 跑一行 npx lody daemon start，搭捷運切 5G 照樣即時看進度並插話引導，全程沒斷線。',
    tag: '穩定遠端控制',
    date: '11月09日',
  },
  {
    id: 'zh-hant-4',
    author: 'Maya Lin',
    handle: '@mayalin_ux',
    source: 'x',
    avatarBase: '/landing/avatars/fr-1',
    quote:
      '遠端瀏覽器預覽直接點選元素標註回饋，省下每天截幾十張圖的功夫，直接把修改點交給 Agent 處理。',
    tag: '瀏覽器標註',
    date: '11月05日',
  },
  {
    id: 'zh-hant-5',
    author: '沈亦舟',
    handle: '@yizhou_eng',
    source: 'x',
    avatarBase: '/landing/avatars/ko-2',
    quote:
      '同時開 Claude Code、Codex、Antigravity 和 Kimi Code 在各自 worktree 並行推進，整個工作區井井有條。',
    tag: '多 Agent 並行',
    date: '11月21日',
  },
  {
    id: 'zh-hant-6',
    author: '程書寧',
    handle: '@shuning_ios',
    source: 'x',
    avatarBase: '/landing/avatars/ja-1',
    quote: '在 Lody 裡就能直接串流看遠端 Mac 的 iOS Simulator 畫面，細節打磨得太順手了。',
    tag: '模擬器預覽',
    date: '11月16日',
  },
  {
    id: 'zh-hant-7',
    author: '韓景川',
    handle: '@jingchuan_ops',
    source: 'github',
    avatarBase: '/landing/avatars/fr-2',
    quote:
      '直接沿用既有訂閱與本機 Magpie 閘道、零加價這點非常加分，開源邊界清楚，團隊很快就放心導入了。',
    tag: '沿用既有訂閱',
    date: '11月11日',
  },
  {
    id: 'zh-hant-8',
    author: '葉清禾',
    handle: '@qinghe_notes',
    source: 'discord',
    avatarBase: '/landing/avatars/ja-3',
    quote: '⌘⇧D 每日筆記直接掛上即時 @對話 與待辦，整天推進的脈絡都在同一頁大綱裡。',
    tag: '每日筆記',
    date: '11月04日',
  },
  {
    id: 'zh-hant-9',
    author: 'Kenji Sato',
    handle: '@kenji_ships',
    source: 'x',
    avatarBase: '/landing/avatars/es-1',
    quote: '在 @lody_ai 配好三個 @Role 負責調研、撰寫與發布檢查，一次呼叫就能自動分工並彙整結果。',
    tag: 'Agent Role',
    date: '11月20日',
  },
  {
    id: 'zh-hant-10',
    author: '方致遠',
    handle: '@zhiyuan_ai',
    source: 'x',
    avatarBase: '/landing/avatars/ko-3',
    quote: '本機 CLI 對話歷史雙向同步超實用，終端開到一半切回桌面或手機也能無縫續接。',
    tag: 'CLI 雙向同步',
    date: '11月15日',
  },
  {
    id: 'zh-hant-11',
    author: '宋明朗',
    handle: '@minglang_dev',
    source: 'x',
    avatarBase: '/landing/avatars/es-3',
    quote: '預設私有、需要協作時再把單條對話開給同事接力，個人與團隊切換毫無負擔。',
    tag: '按需共享對話',
    date: '11月08日',
  },
  {
    id: 'zh-hant-12',
    author: '唐嘉言',
    handle: '@jiayan_craft',
    source: 'discord',
    avatarBase: '/landing/avatars/fr-3',
    quote: '原生 iOS 與 Android 客戶端手感完全不像套殼網頁，推播與斷線重連都像系統內建一樣穩。',
    tag: '原生雙端體驗',
    date: '11月02日',
  },
];

const JA_POSTS: readonly CommunityPost[] = [
  {
    id: 'ja-1',
    author: '伊藤 蓮',
    handle: '@ren_builds',
    source: 'x',
    avatarBase: '/landing/avatars/ko-2',
    quote:
      'コーヒーを買いに行く途中で Dynamic Island から権限承認したら、席に戻る頃にはテストまで完了していた。@lody_ai の体験は別格。',
    tag: 'Live Activity',
    date: '11月18日',
  },
  {
    id: 'ja-2',
    author: '渡辺 葵',
    handle: '@aoi_dev',
    source: 'x',
    avatarBase: '/landing/avatars/zh-1',
    quote:
      '汎用ラッパーに丸めず、Claude Code の Plan / Fast や Codex 複数アカウント予測をそのまま使えるのが @lody_ai の一番の強み。',
    tag: 'ネイティブ機能',
    date: '11月14日',
  },
  {
    id: 'ja-3',
    author: '小林 陸',
    handle: '@riku_rs',
    source: 'discord',
    avatarBase: '/landing/avatars/es-2',
    quote:
      '職場の Mac Studio で npx lody daemon start を動かしておけば、電車内でも途切れず進捗確認と Steer ができる。',
    tag: '安定リモート制御',
    date: '11月09日',
  },
  {
    id: 'ja-4',
    author: 'Maya Lin',
    handle: '@mayalin_ux',
    source: 'x',
    avatarBase: '/landing/avatars/fr-1',
    quote:
      '遠隔ブラウザプレビューでズレた箇所をクリック注釈してそのままエージェントへ渡せるので、スクショ地獄から解放された。',
    tag: 'ブラウザ注釈',
    date: '11月05日',
  },
  {
    id: 'ja-5',
    author: '山本 拓真',
    handle: '@takuma_ai',
    source: 'x',
    avatarBase: '/landing/avatars/en-2',
    quote:
      'Claude Code、Codex、Antigravity、Kimi Code を独立した worktree で並列稼働。タブ管理のストレスが消えた。',
    tag: 'マルチ Agent',
    date: '11月21日',
  },
  {
    id: 'ja-6',
    author: '森本 結衣',
    handle: '@yui_ios',
    source: 'x',
    avatarBase: '/landing/avatars/ko-1',
    quote:
      'リモート Mac 上の iOS Simulator を Lody の中からそのまま見られるのが便利すぎる。ネイティブアプリの手触りも最高。',
    tag: 'シミュレーター',
    date: '11月16日',
  },
  {
    id: 'ja-7',
    author: 'Henrik Solberg',
    handle: '@henrik_infra',
    source: 'github',
    avatarBase: '/landing/avatars/fr-2',
    quote:
      '既存サブスクや Magpie ローカルゲートウェイを上乗せなしでそのまま利用可能。オープンソース構成も明快で導入しやすい。',
    tag: '既存サブスク利用',
    date: '11月11日',
  },
  {
    id: 'ja-8',
    author: '加藤 芽衣',
    handle: '@mei_notes',
    source: 'discord',
    avatarBase: '/landing/avatars/es-1',
    quote:
      '⌘⇧D のデイリーノートに進行中の @セッション を直接貼れるので、メモと実作業がズレなくなった。',
    tag: 'デイリーノート',
    date: '11月04日',
  },
  {
    id: 'ja-9',
    author: 'Julian Vance',
    handle: '@jvance_ai',
    source: 'x',
    avatarBase: '/landing/avatars/en-1',
    quote:
      '@lody_ai で調査、執筆、リリース確認の @Role を用意。ひとこと振るだけで並列に結果が返ってくる。',
    tag: 'Agent Role',
    date: '11月20日',
  },
  {
    id: 'ja-10',
    author: '中島 悠斗',
    handle: '@yuto_cli',
    source: 'x',
    avatarBase: '/landing/avatars/ko-3',
    quote:
      'ローカル CLI との双方向セッション同期が本当に気が利いている。端末で始めた作業をそのままモバイルで続行できる。',
    tag: 'CLI 双方向同期',
    date: '11月15日',
  },
  {
    id: 'ja-11',
    author: 'Gabe Morales',
    handle: '@gabe_ops',
    source: 'x',
    avatarBase: '/landing/avatars/es-3',
    quote:
      '普段は完全プライベートで使い、相談したい会話だけワンクリックで同僚に共有できる設計がちょうどいい。',
    tag: 'ライブ共有',
    date: '11月08日',
  },
  {
    id: 'ja-12',
    author: '清水 詩織',
    handle: '@shiori_craft',
    source: 'discord',
    avatarBase: '/landing/avatars/fr-3',
    quote:
      'iOS も Android も WebView ではなく本物のネイティブ実装。復帰も通知も速くて毎日開きたくなる。',
    tag: 'ネイティブ双端',
    date: '11月02日',
  },
];

const KO_POSTS: readonly CommunityPost[] = [
  {
    id: 'ko-1',
    author: '정민호',
    handle: '@minho_ships',
    source: 'x',
    avatarBase: '/landing/avatars/ja-2',
    quote:
      '커피 사러 나간 사이에 아이폰 다이내믹 아일랜드로 권한 승인했더니 자리 돌아오니 테스트까지 끝나 있네요. @lody_ai 쓰고 터미널로 못 돌아갑니다.',
    tag: 'Live Activity',
    date: '11월 18일',
  },
  {
    id: 'ko-2',
    author: '윤하은',
    handle: '@haeun_dev',
    source: 'x',
    avatarBase: '/landing/avatars/zh-1',
    quote:
      '단순 래퍼로 기능을 줄이지 않고 Claude Code Plan/Fast, Codex 멀티 계정 쿼터 예측까지 그대로 살려둔 점이 @lody_ai 의 진짜 강점.',
    tag: '네이티브 기능',
    date: '11월 14일',
  },
  {
    id: 'ko-3',
    author: '한도윤',
    handle: '@doyun_rs',
    source: 'discord',
    avatarBase: '/landing/avatars/es-2',
    quote:
      '사무실 Mac Studio에 npx lody daemon start 한 줄 띄워두니 지하철에서도 끊김 없이 진행 보고 Steer 합니다.',
    tag: '원격 제어',
    date: '11월 9일',
  },
  {
    id: 'ko-4',
    author: 'Maya Lin',
    handle: '@mayalin_ux',
    source: 'x',
    avatarBase: '/landing/avatars/fr-1',
    quote:
      '원격 브라우저 프리뷰에서 어긋난 UI를 바로 클릭 주석으로 에이전트에 넘기니까 스크린샷 찍을 일이 사라졌어요.',
    tag: '브라우저 주석',
    date: '11월 5일',
  },
  {
    id: 'ko-5',
    author: '최유진',
    handle: '@yujin_ai',
    source: 'x',
    avatarBase: '/landing/avatars/en-2',
    quote:
      'Claude Code, Codex, Antigravity, Kimi Code를 독립 worktree로 한 화면에서 병렬 실행하니 작업 속도가 완전히 달라졌습니다.',
    tag: '멀티 에이전트',
    date: '11월 21일',
  },
  {
    id: 'ko-6',
    author: '오서준',
    handle: '@seojun_ios',
    source: 'x',
    avatarBase: '/landing/avatars/ja-1',
    quote:
      '원격 Mac의 iOS 시뮬레이터 화면을 @lody_ai 안에서 바로 보며 검수할 수 있다니 디테일이 대단합니다.',
    tag: '시뮬레이터 프리뷰',
    date: '11월 16일',
  },
  {
    id: 'ko-7',
    author: 'Henrik Solberg',
    handle: '@henrik_infra',
    source: 'github',
    avatarBase: '/landing/avatars/fr-2',
    quote:
      '기존 구독과 로컬 Magpie 게이트웨이를 추가 비용 없이 그대로 연결. 오픈소스 경계도 깔끔해 팀 도입이 빨랐습니다.',
    tag: '기존 구독 연동',
    date: '11월 11일',
  },
  {
    id: 'ko-8',
    author: '강지민',
    handle: '@jimin_notes',
    source: 'discord',
    avatarBase: '/landing/avatars/es-1',
    quote:
      '⌘⇧D 데일리 노트에 실시간 @세션 을 바로 걸어두니 따로 쓰던 메모 앱 두 개를 정리했습니다.',
    tag: '데일리 노트',
    date: '11월 4일',
  },
  {
    id: 'ko-9',
    author: 'Julian Vance',
    handle: '@jvance_ai',
    source: 'x',
    avatarBase: '/landing/avatars/en-1',
    quote:
      '리서치, 초안, 릴리스 점검 @Role 세 개를 묶어두니 한 번의 지시로 깔끔하게 분업하고 결과를 모아줍니다.',
    tag: 'Agent Role',
    date: '11월 20일',
  },
  {
    id: 'ko-10',
    author: '배현우',
    handle: '@hyunwoo_cli',
    source: 'x',
    avatarBase: '/landing/avatars/ja-3',
    quote:
      '로컬 CLI 세션 양방향 동기화가 정말 유용합니다. 터미널에서 시작한 작업을 모바일에서 그대로 이어갑니다.',
    tag: 'CLI 양방향 동기화',
    date: '11월 15일',
  },
  {
    id: 'ko-11',
    author: 'Gabe Morales',
    handle: '@gabe_ops',
    source: 'x',
    avatarBase: '/landing/avatars/es-3',
    quote:
      '혼자 쓸 땐 기본 비공개로 깔끔하고, 막힐 때만 대화 하나를 팀원에게 공유해 함께 이어받는 흐름이 자연스럽습니다.',
    tag: '실시간 공유',
    date: '11월 8일',
  },
  {
    id: 'ko-12',
    author: '송채원',
    handle: '@chaewon_craft',
    source: 'discord',
    avatarBase: '/landing/avatars/fr-3',
    quote:
      '웹뷰 껍데기가 아니라 진짜 네이티브 iOS/Android 앱이라 반응 속도와 알림 완성도가 차원이 다릅니다.',
    tag: '네이티브 모바일',
    date: '11월 2일',
  },
];

const ES_POSTS: readonly CommunityPost[] = [
  {
    id: 'es-1',
    author: 'Kieran Hale',
    handle: '@kieran_ships',
    source: 'x',
    avatarBase: '/landing/avatars/ja-2',
    quote:
      'Aprobé un permiso desde la Dynamic Island mientras iba por café y al volver ya habían pasado todas las pruebas. Difícil volver a la terminal tras @lody_ai.',
    tag: 'Live Activity',
    date: '18 nov',
  },
  {
    id: 'es-2',
    author: 'Valeria Mendoza',
    handle: '@valeria_eng',
    source: 'x',
    avatarBase: '/landing/avatars/fr-1',
    quote:
      'Me encanta que @lody_ai no recorte las funciones nativas: Plan y Fast en Claude Code y las cuotas multicuenta de Codex siguen intactas.',
    tag: 'Capacidad nativa',
    date: '14 nov',
  },
  {
    id: 'es-3',
    author: 'Tomas Lind',
    handle: '@tomas_rs',
    source: 'discord',
    avatarBase: '/landing/avatars/fr-2',
    quote:
      'Con un solo npx lody daemon start en mi Mac Studio puedo seguir y redirigir sesiones desde el tren sin perder el hilo.',
    tag: 'Control remoto',
    date: '9 nov',
  },
  {
    id: 'es-4',
    author: 'Sora Takahashi',
    handle: '@sora_design',
    source: 'x',
    avatarBase: '/landing/avatars/ja-1',
    quote:
      'Señalar un fallo visual en el navegador remoto con anotación directa al agente ahorra decenas de capturas cada tarde.',
    tag: 'Navegador remoto',
    date: '5 nov',
  },
  {
    id: 'es-5',
    author: 'Diego Navarro',
    handle: '@diego_builds',
    source: 'x',
    avatarBase: '/landing/avatars/ko-2',
    quote:
      'Claude Code, Codex, Antigravity y Kimi Code en paralelo dentro de worktrees aislados y cero caos de pestañas.',
    tag: 'Multi-agente',
    date: '21 nov',
  },
  {
    id: 'es-6',
    author: 'Mina Park',
    handle: '@minapark_ios',
    source: 'x',
    avatarBase: '/landing/avatars/ko-1',
    quote:
      'Ver en streaming el simulador remoto de iOS dentro de @lody_ai mientras reviso cambios es una maravilla.',
    tag: 'Simuladores',
    date: '16 nov',
  },
  {
    id: 'es-7',
    author: 'Henrik Solberg',
    handle: '@henrik_infra',
    source: 'github',
    avatarBase: '/landing/avatars/en-2',
    quote:
      'Usa tus propias suscripciones, claves API o Magpie local sin sobrecoste. Transparencia open-source de verdad.',
    tag: 'Sin sobrecoste',
    date: '11 nov',
  },
  {
    id: 'es-8',
    author: 'Camila Rojas',
    handle: '@camila_notes',
    source: 'discord',
    avatarBase: '/landing/avatars/ja-3',
    quote:
      'Las Notas diarias con ⌘⇧D conectadas a @sesiones vivas reemplazaron dos apps de planificación en mi flujo.',
    tag: 'Notas diarias',
    date: '4 nov',
  },
  {
    id: 'es-9',
    author: 'Julian Vance',
    handle: '@jvance_ai',
    source: 'x',
    avatarBase: '/landing/avatars/en-1',
    quote:
      'Tres @Roles en @lody_ai para investigación, redacción y revisión de lanzamiento: una mención y reparten todo solos.',
    tag: 'Agent Roles',
    date: '20 nov',
  },
  {
    id: 'es-10',
    author: 'Mei-Ling Zhou',
    handle: '@meiling_dev',
    source: 'x',
    avatarBase: '/landing/avatars/ko-3',
    quote:
      'La sincronización bidireccional con el CLI local es oro puro: empiezas en terminal y sigues en escritorio o móvil.',
    tag: 'Sincro CLI',
    date: '15 nov',
  },
  {
    id: 'es-11',
    author: 'Andrés Silva',
    handle: '@andres_ops',
    source: 'x',
    avatarBase: '/landing/avatars/fr-3',
    quote:
      'Privado por defecto para trabajar solo, y un interruptor cuando necesitas compartir una conversación con tu equipo.',
    tag: 'Compartir en vivo',
    date: '8 nov',
  },
  {
    id: 'es-12',
    author: 'Jihoon Seo',
    handle: '@jihoon_craft',
    source: 'discord',
    avatarBase: '/landing/avatars/en-3',
    quote:
      'Por fin apps móviles realmente nativas en iOS y Android con reconexión instantánea y notificaciones limpias.',
    tag: 'Móvil nativo',
    date: '2 nov',
  },
];

const FR_POSTS: readonly CommunityPost[] = [
  {
    id: 'fr-1',
    author: 'Kieran Hale',
    handle: '@kieran_ships',
    source: 'x',
    avatarBase: '/landing/avatars/ja-2',
    quote:
      'Permission validée depuis la Dynamic Island en allant chercher un café : au retour, les tests étaient verts. Difficile de revenir au terminal après @lody_ai.',
    tag: 'Live Activity',
    date: '18 nov.',
  },
  {
    id: 'fr-2',
    author: 'Inès Mercier',
    handle: '@ines_eng',
    source: 'x',
    avatarBase: '/landing/avatars/ko-1',
    quote:
      'J’adore que @lody_ai conserve toutes les fonctions natives : Plan et Fast de Claude Code et les quotas multi-comptes Codex fonctionnent tels quels.',
    tag: 'Moteurs natifs',
    date: '14 nov.',
  },
  {
    id: 'fr-3',
    author: 'Tomas Lind',
    handle: '@tomas_rs',
    source: 'discord',
    avatarBase: '/landing/avatars/es-2',
    quote:
      'Un simple npx lody daemon start sur mon Mac Studio et je pilote mes sessions dans le train sans aucune coupure.',
    tag: 'Contrôle distant',
    date: '9 nov.',
  },
  {
    id: 'fr-4',
    author: 'Sora Takahashi',
    handle: '@sora_design',
    source: 'x',
    avatarBase: '/landing/avatars/ja-1',
    quote:
      'Cliquer directement sur un défaut dans l’aperçu navigateur distant pour l’annoter à l’agent évite vingt captures d’écran par jour.',
    tag: 'Navigateur distant',
    date: '5 nov.',
  },
  {
    id: 'fr-5',
    author: 'Benoît Faure',
    handle: '@benoit_builds',
    source: 'x',
    avatarBase: '/landing/avatars/ko-2',
    quote:
      'Claude Code, Codex, Antigravity et Kimi Code en parallèle dans des worktrees isolés sans jamais perdre le fil.',
    tag: 'Multi-agents',
    date: '21 nov.',
  },
  {
    id: 'fr-6',
    author: 'Mina Park',
    handle: '@minapark_ios',
    source: 'x',
    avatarBase: '/landing/avatars/es-1',
    quote:
      'Regarder le simulateur iOS distant directement dans @lody_ai pendant une revue depuis le canapé change tout.',
    tag: 'Simulateurs',
    date: '16 nov.',
  },
  {
    id: 'fr-7',
    author: 'Henrik Solberg',
    handle: '@henrik_infra',
    source: 'github',
    avatarBase: '/landing/avatars/en-2',
    quote:
      'Vos propres abonnements, clés API ou passerelle Magpie locale sans surcoût. Une architecture open-source vraiment propre.',
    tag: 'Sans surcoût',
    date: '11 nov.',
  },
  {
    id: 'fr-8',
    author: 'Éléonore Roy',
    handle: '@eleonore_notes',
    source: 'discord',
    avatarBase: '/landing/avatars/ja-3',
    quote:
      'Les Notes quotidiennes ⌘⇧D reliées aux @sessions actives ont remplacé deux outils de suivi séparés.',
    tag: 'Notes quotidiennes',
    date: '4 nov.',
  },
  {
    id: 'fr-9',
    author: 'Julian Vance',
    handle: '@jvance_ai',
    source: 'x',
    avatarBase: '/landing/avatars/en-1',
    quote:
      'Trois @Roles dans @lody_ai pour la recherche, la rédaction et la mise en ligne : une mention suffit pour orchestrer le tout.',
    tag: 'Agent Roles',
    date: '20 nov.',
  },
  {
    id: 'fr-10',
    author: 'Mei-Ling Zhou',
    handle: '@meiling_dev',
    source: 'x',
    avatarBase: '/landing/avatars/ko-3',
    quote:
      'La synchro bidirectionnelle avec le CLI local est géniale : on démarre au terminal, on reprend sur ordinateur ou iPhone.',
    tag: 'Synchro CLI',
    date: '15 nov.',
  },
  {
    id: 'fr-11',
    author: 'Gabe Morales',
    handle: '@gabe_ops',
    source: 'x',
    avatarBase: '/landing/avatars/es-3',
    quote:
      'Privé par défaut en solo, puis un simple basculeur pour partager une conversation en direct avec un collègue.',
    tag: 'Partage en direct',
    date: '8 nov.',
  },
  {
    id: 'fr-12',
    author: 'Jihoon Seo',
    handle: '@jihoon_craft',
    source: 'discord',
    avatarBase: '/landing/avatars/en-3',
    quote:
      'Enfin de vraies apps mobiles natives sur iOS et Android avec reconnexion instantanée et notifications soignées.',
    tag: 'Mobile natif',
    date: '2 nov.',
  },
];

const RU_POSTS: readonly CommunityPost[] = [
  {
    id: 'ru-1',
    author: 'Kieran Hale',
    handle: '@kieran_ships',
    source: 'x',
    avatarBase: '/landing/avatars/ja-2',
    quote:
      'Подтвердил действие с Dynamic Island по дороге за кофе, вернулся к столу, а тесты уже зелёные. После @lody_ai в обычный терминал не хочется.',
    tag: 'Live Activity',
    date: '18 нояб.',
  },
  {
    id: 'ru-2',
    author: 'Дарья Смирнова',
    handle: '@daria_eng',
    source: 'x',
    avatarBase: '/landing/avatars/fr-1',
    quote:
      'Здорово, что @lody_ai не урезает нативные режимы: Plan/Fast в Claude Code и прогноз квот по нескольким аккаунтам Codex работают полностью.',
    tag: 'Нативные среды',
    date: '14 нояб.',
  },
  {
    id: 'ru-3',
    author: 'Tomas Lind',
    handle: '@tomas_rs',
    source: 'discord',
    avatarBase: '/landing/avatars/es-2',
    quote:
      'Одна команда npx lody daemon start на рабочем Mac Studio, и сессии не обрываются даже при переключении сети в дороге.',
    tag: 'Удалённый демон',
    date: '9 нояб.',
  },
  {
    id: 'ru-4',
    author: 'Sora Takahashi',
    handle: '@sora_design',
    source: 'x',
    avatarBase: '/landing/avatars/ja-1',
    quote:
      'Клик-аннотации прямо в удалённом предпросмотре браузера экономят десятки скриншотов каждый день.',
    tag: 'Браузер-превью',
    date: '5 нояб.',
  },
  {
    id: 'ru-5',
    author: 'Артём Волков',
    handle: '@artem_builds',
    source: 'x',
    avatarBase: '/landing/avatars/ko-2',
    quote:
      'Claude Code, Codex, Antigravity и Kimi Code параллельно в изолированных worktree в одном спокойном окне.',
    tag: 'Мультиагенты',
    date: '21 нояб.',
  },
  {
    id: 'ru-6',
    author: 'Mina Park',
    handle: '@minapark_ios',
    source: 'x',
    avatarBase: '/landing/avatars/ko-1',
    quote:
      'Стриминг удалённого iOS Simulator прямо внутри @lody_ai во время проверки изменений ощущается как магия.',
    tag: 'Симуляторы',
    date: '16 нояб.',
  },
  {
    id: 'ru-7',
    author: 'Henrik Solberg',
    handle: '@henrik_infra',
    source: 'github',
    avatarBase: '/landing/avatars/fr-2',
    quote:
      'Свои подписки, API-ключи или локальный Magpie без наценок и чистый открытый код без лишней магии.',
    tag: 'Свои подписки',
    date: '11 нояб.',
  },
  {
    id: 'ru-8',
    author: 'Елена Морозова',
    handle: '@elena_notes',
    source: 'discord',
    avatarBase: '/landing/avatars/es-1',
    quote:
      'Ежедневные заметки ⌘⇧D с живыми ссылками на @сессии заменили мне сразу два отдельных приложения для планирования.',
    tag: 'Ежедневные заметки',
    date: '4 нояб.',
  },
  {
    id: 'ru-9',
    author: 'Julian Vance',
    handle: '@jvance_ai',
    source: 'x',
    avatarBase: '/landing/avatars/en-1',
    quote:
      'Настроил три @Role в @lody_ai под исследование, черновик и релизную проверку: одно упоминание, и всё разложено по полочкам.',
    tag: 'Agent Roles',
    date: '20 нояб.',
  },
  {
    id: 'ru-10',
    author: 'Mei-Ling Zhou',
    handle: '@meiling_dev',
    source: 'x',
    avatarBase: '/landing/avatars/ja-3',
    quote:
      'Двусторонняя синхронизация с локальным CLI бесценна: начал в терминале, продолжил на десктопе или iPhone.',
    tag: 'Синхро CLI',
    date: '15 нояб.',
  },
  {
    id: 'ru-11',
    author: 'Gabe Morales',
    handle: '@gabe_ops',
    source: 'x',
    avatarBase: '/landing/avatars/es-3',
    quote:
      'По умолчанию всё приватно для личной работы, а когда нужна помощь коллеги, достаточно открыть доступ к одной беседе.',
    tag: 'Совместный доступ',
    date: '8 нояб.',
  },
  {
    id: 'ru-12',
    author: 'Jihoon Seo',
    handle: '@jihoon_craft',
    source: 'discord',
    avatarBase: '/landing/avatars/ko-3',
    quote:
      'Наконец-то настоящие нативные приложения под iOS и Android с мгновенным переподключением и чёткими уведомлениями.',
    tag: 'Нативный мобайл',
    date: '2 нояб.',
  },
];

const POSTS_BY_LOCALE: Record<ShowcaseLocale, readonly CommunityPost[]> = {
  en: EN_POSTS,
  zh: ZH_POSTS,
  'zh-hant': ZH_HANT_POSTS,
  ja: JA_POSTS,
  ko: KO_POSTS,
  es: ES_POSTS,
  fr: FR_POSTS,
  ru: RU_POSTS,
};

/** Splits the curated community posts into 3 balanced vertical columns. */
export function getCommunityColumns(
  locale: ShowcaseLocale
): readonly [readonly CommunityPost[], readonly CommunityPost[], readonly CommunityPost[]] {
  const posts = POSTS_BY_LOCALE[locale];
  return [posts.slice(0, 4), posts.slice(4, 8), posts.slice(8, 12)];
}
