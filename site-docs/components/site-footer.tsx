import { OPEN_COOKIE_CONSENT_EVENT } from '@site/components/cookie-consent-banner';
import { SiteAnchor } from '@site/components/site-anchor';
/**
 * Shared site footer: four compact sitemap columns distributing internal link
 * equity to core product, capability, and guide pages across all 8 locales,
 * followed by the copyright and legal/social row.
 */

import { founderCallUrl } from '@site/lib/founder-call';
import { GITHUB_REPO_URL } from '@site/lib/github';
import { localizeSitePath, type SiteLocale } from '@site/src/site-pages/shared';

export type SiteFooterLocale = SiteLocale;

const X_HREF = 'https://x.com/lody_ai';
const DISCORD_HREF = 'https://discord.gg/E8mZtMu38s';

type SiteFooterCopy = {
  rights: string;
  tagline: string;
  footerNav: string;
  columns: {
    product: string;
    capabilities: string;
    guides: string;
    connect: string;
  };
  links: {
    download: string;
    nightly: string;
    pricing: string;
    changelog: string;
    blog: string;
    team: string;
    handoff: string;
    roles: string;
    schedules: string;
    preview: string;
    mobile: string;
    quickstart: string;
    nativeCaps: string;
    cli: string;
    e2ee: string;
    compareHandoff: string;
    migrate: string;
    docs: string;
    support: string;
    bookCall: string;
    terms: string;
    privacy: string;
    cookies: string;
  };
};

const copy: Record<SiteLocale, SiteFooterCopy> = {
  en: {
    rights: '© 2026 Lody',
    tagline: 'Team workspace for AI coding agents.',
    footerNav: 'Footer',
    columns: {
      product: 'Product',
      capabilities: 'Capabilities',
      guides: 'Architecture & Guides',
      connect: 'Resources',
    },
    links: {
      download: 'Download',
      nightly: 'Nightly builds',
      pricing: 'Pricing',
      changelog: 'Changelog',
      blog: 'Blog',
      team: 'Team permissions',
      handoff: 'Live session handoff',
      roles: 'Agent Roles & memory',
      schedules: 'Scheduled tasks',
      preview: 'Remote browser & simulator',
      mobile: 'Native iOS & Android',
      quickstart: 'Quick Start',
      nativeCaps: 'Claude & Codex capabilities',
      cli: 'CLI & Daemon',
      e2ee: 'End-to-End Encryption',
      compareHandoff: 'Share Link vs Live Handoff',
      migrate: 'From Claude Code & Codex',
      docs: 'Documentation',
      support: 'Support',
      bookCall: 'Book a founder call',
      terms: 'Terms',
      privacy: 'Privacy',
      cookies: 'Cookie settings',
    },
  },
  zh: {
    rights: '© 2026 Lody',
    tagline: 'AI 编程 Agent 团队协作工作区。',
    footerNav: '页脚',
    columns: {
      product: '产品',
      capabilities: '核心能力',
      guides: '架构与指南',
      connect: '资源与联系',
    },
    links: {
      download: '下载客户端',
      nightly: 'Nightly 预览版',
      pricing: '定价方案',
      changelog: '更新日志',
      blog: '博客',
      team: '团队三级权限',
      handoff: '实时会话交接',
      roles: 'Agent Role 与记忆',
      schedules: '定时任务',
      preview: '远程浏览器与模拟器',
      mobile: '原生 iOS & Android',
      quickstart: '快速开始',
      nativeCaps: 'Claude & Codex 原生能力',
      cli: 'CLI 与守护进程',
      e2ee: '端到端加密',
      compareHandoff: '分享链接 vs 实时交接',
      migrate: '从 Claude Code / Codex 迁移',
      docs: '文档中心',
      support: '支持',
      bookCall: '和创始人聊聊',
      terms: '条款',
      privacy: '隐私',
      cookies: 'Cookie 设置',
    },
  },
  'zh-hant': {
    rights: '© 2026 Lody',
    tagline: 'AI 程式設計 Agent 團隊協作工作區。',
    footerNav: '頁尾',
    columns: {
      product: '產品',
      capabilities: '核心能力',
      guides: '架構與指南',
      connect: '資源與聯絡',
    },
    links: {
      download: '下載應用',
      nightly: 'Nightly 測試版',
      pricing: '方案定價',
      changelog: '更新日誌',
      blog: '部落格',
      team: '團隊三級權限',
      handoff: '即時工作階段交接',
      roles: 'Agent Role 與記憶',
      schedules: '排程任務',
      preview: '遠端瀏覽器與模擬器',
      mobile: '原生 iOS & Android',
      quickstart: '快速開始',
      nativeCaps: 'Claude & Codex 原生能力',
      cli: 'CLI 與守護程序',
      e2ee: '端對端加密',
      compareHandoff: '分享連結 vs 即時交接',
      migrate: '從 Claude Code / Codex 遷移',
      docs: '說明文件',
      support: '支援',
      bookCall: '與創辦人聊聊',
      terms: '條款',
      privacy: '隱私',
      cookies: 'Cookie 設定',
    },
  },
  ja: {
    rights: '© 2026 Lody',
    tagline: 'チーム向け AI コーディングエージェントワークスペース。',
    footerNav: 'フッター',
    columns: {
      product: 'プロダクト',
      capabilities: '主要機能',
      guides: '設計・ガイド',
      connect: 'リソース',
    },
    links: {
      download: 'ダウンロード',
      nightly: 'Nightly ビルド',
      pricing: '料金プラン',
      changelog: '更新履歴',
      blog: 'ブログ',
      team: 'チーム権限',
      handoff: 'ライブ引き継ぎ',
      roles: 'Agent Role とメモリ',
      schedules: 'スケジュールタスク',
      preview: '遠隔ブラウザ＆シミュレーター',
      mobile: 'ネイティブ iOS / Android',
      quickstart: 'クイックスタート',
      nativeCaps: 'Claude / Codex ネイティブ機能',
      cli: 'CLI とデーモン',
      e2ee: 'エンドツーエンド暗号化',
      compareHandoff: '共有リンク vs ライブ引き継ぎ',
      migrate: 'Claude Code / Codex から移行',
      docs: 'ドキュメント',
      support: 'サポート',
      bookCall: '創業者と話す',
      terms: '利用規約',
      privacy: 'プライバシー',
      cookies: 'Cookie 設定',
    },
  },
  ko: {
    rights: '© 2026 Lody',
    tagline: '팀용 AI 코딩 에이전트 워크스페이스.',
    footerNav: '푸터',
    columns: {
      product: '제품',
      capabilities: '핵심 기능',
      guides: '아키텍처 및 가이드',
      connect: '리소스',
    },
    links: {
      download: '다운로드',
      nightly: 'Nightly 빌드',
      pricing: '요금제',
      changelog: '변경 로그',
      blog: '블로그',
      team: '팀 단계별 권한',
      handoff: '실시간 세션 인수인계',
      roles: 'Agent Role 및 메모리',
      schedules: '예약 작업',
      preview: '원격 브라우저 & 시뮬레이터',
      mobile: '네이티브 iOS & Android',
      quickstart: '빠른 시작',
      nativeCaps: 'Claude & Codex 네이티브 기능',
      cli: 'CLI 및 데몬',
      e2ee: '종단간 암호화',
      compareHandoff: '공유 링크 vs 실시간 인수인계',
      migrate: 'Claude Code, Codex에서 전환',
      docs: '문서',
      support: '지원',
      bookCall: '창업자와 통화 예약',
      terms: '이용약관',
      privacy: '개인정보처리방침',
      cookies: '쿠키 설정',
    },
  },
  es: {
    rights: '© 2026 Lody',
    tagline: 'Espacio de trabajo en equipo para agentes de código IA.',
    footerNav: 'Pie de página',
    columns: {
      product: 'Producto',
      capabilities: 'Capacidades',
      guides: 'Arquitectura y guías',
      connect: 'Recursos',
    },
    links: {
      download: 'Descargar',
      nightly: 'Compilaciones Nightly',
      pricing: 'Precios',
      changelog: 'Cambios',
      blog: 'Blog',
      team: 'Permisos de equipo',
      handoff: 'Traspaso en vivo',
      roles: 'Agent Roles y memoria',
      schedules: 'Tareas programadas',
      preview: 'Navegador y simulador remotos',
      mobile: 'iOS y Android nativos',
      quickstart: 'Inicio rápido',
      nativeCaps: 'Capacidades Claude y Codex',
      cli: 'CLI y demonio',
      e2ee: 'Cifrado E2EE',
      compareHandoff: 'Enlace compartido vs Traspaso en vivo',
      migrate: 'Migrar desde Claude Code y Codex',
      docs: 'Documentación',
      support: 'Soporte',
      bookCall: 'Hablar con un fundador',
      terms: 'Términos',
      privacy: 'Privacidad',
      cookies: 'Configuración de cookies',
    },
  },
  fr: {
    rights: '© 2026 Lody',
    tagline: 'Espace d’équipe pour agents de code IA.',
    footerNav: 'Pied de page',
    columns: {
      product: 'Produit',
      capabilities: 'Capacités',
      guides: 'Architecture & guides',
      connect: 'Ressources',
    },
    links: {
      download: 'Télécharger',
      nightly: 'Versions Nightly',
      pricing: 'Tarifs',
      changelog: 'Journal des versions',
      blog: 'Blog',
      team: 'Permissions d’équipe',
      handoff: 'Relais en direct',
      roles: 'Agent Roles et mémoire',
      schedules: 'Tâches planifiées',
      preview: 'Navigateur & simulateur distants',
      mobile: 'iOS et Android natifs',
      quickstart: 'Démarrage rapide',
      nativeCaps: 'Capacités Claude & Codex',
      cli: 'CLI et démon',
      e2ee: 'Chiffrement E2EE',
      compareHandoff: 'Lien de partage vs Relais en direct',
      migrate: 'Migrer depuis Claude Code & Codex',
      docs: 'Documentation',
      support: 'Assistance',
      bookCall: 'Échanger avec un fondateur',
      terms: 'Conditions',
      privacy: 'Confidentialité',
      cookies: 'Paramètres des cookies',
    },
  },
  ru: {
    rights: '© 2026 Lody',
    tagline: 'Командное пространство для ИИ-агентов разработки.',
    footerNav: 'Нижняя навигация',
    columns: {
      product: 'Продукт',
      capabilities: 'Возможности',
      guides: 'Архитектура и гиды',
      connect: 'Ресурсы',
    },
    links: {
      download: 'Скачать',
      nightly: 'Сборки Nightly',
      pricing: 'Тарифы',
      changelog: 'Обновления',
      blog: 'Блог',
      team: 'Права команды',
      handoff: 'Живая передача сессий',
      roles: 'Agent Roles и память',
      schedules: 'Задачи по расписанию',
      preview: 'Удалённый браузер и симулятор',
      mobile: 'Нативные iOS и Android',
      quickstart: 'Быстрый старт',
      nativeCaps: 'Возможности Claude и Codex',
      cli: 'CLI и демон',
      e2ee: 'Сквозное шифрование',
      compareHandoff: 'Ссылка vs Живая передача',
      migrate: 'Переход с Claude Code и Codex',
      docs: 'Документация',
      support: 'Поддержка',
      bookCall: 'Созвониться с основателем',
      terms: 'Условия',
      privacy: 'Конфиденциальность',
      cookies: 'Настройки cookie',
    },
  },
};

export function SiteFooter({ locale }: { locale: SiteFooterLocale }) {
  const t = copy[locale];
  const p = (path: string) => localizeSitePath(path, locale);

  return (
    <footer className="site-footer">
      <div className="site-footer__wrap">
        <nav className="site-footer__grid" aria-label={t.footerNav}>
          <div className="site-footer__col">
            <p className="site-footer__col-title">{t.columns.product}</p>
            <ul className="site-footer__list">
              <li>
                <SiteAnchor href={p('/download')}>{t.links.download}</SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={p('/download/nightly')}>{t.links.nightly}</SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={p('/price')}>{t.links.pricing}</SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={p('/changelog')}>{t.links.changelog}</SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={p('/blog')}>{t.links.blog}</SiteAnchor>
              </li>
            </ul>
          </div>

          <div className="site-footer__col">
            <p className="site-footer__col-title">{t.columns.capabilities}</p>
            <ul className="site-footer__list">
              <li>
                <SiteAnchor href={p('/docs/team')}>{t.links.team}</SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={p('/docs/session-handoff')}>{t.links.handoff}</SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={p('/docs/agent-roles')}>{t.links.roles}</SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={p('/docs/scheduled-tasks')}>{t.links.schedules}</SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={p('/docs/preview')}>{t.links.preview}</SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={p('/docs/mobile')}>{t.links.mobile}</SiteAnchor>
              </li>
            </ul>
          </div>

          <div className="site-footer__col">
            <p className="site-footer__col-title">{t.columns.guides}</p>
            <ul className="site-footer__list">
              <li>
                <SiteAnchor href={p('/docs/quickstart')}>{t.links.quickstart}</SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={p('/docs/claude-codex-capabilities')}>
                  {t.links.nativeCaps}
                </SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={p('/docs/cli')}>{t.links.cli}</SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={p('/docs/encrypted-workspaces')}>{t.links.e2ee}</SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={p('/docs/compare/share-link-vs-live-handoff')}>
                  {t.links.compareHandoff}
                </SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={p('/docs/from-codex-claude-code')}>{t.links.migrate}</SiteAnchor>
              </li>
            </ul>
          </div>

          <div className="site-footer__col">
            <p className="site-footer__col-title">{t.columns.connect}</p>
            <ul className="site-footer__list">
              <li>
                <SiteAnchor href={p('/docs')}>{t.links.docs}</SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={p('/support')}>{t.links.support}</SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={founderCallUrl('footer')} rel="noreferrer" target="_blank">
                  {t.links.bookCall}
                </SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={GITHUB_REPO_URL} rel="noreferrer" target="_blank">
                  GitHub
                </SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={DISCORD_HREF} rel="noreferrer" target="_blank">
                  Discord
                </SiteAnchor>
              </li>
              <li>
                <SiteAnchor href={X_HREF} rel="noreferrer" target="_blank">
                  X
                </SiteAnchor>
              </li>
            </ul>
          </div>
        </nav>

        <div className="site-footer__inner">
          <p className="site-footer__rights">
            <span>{t.rights}</span>
            <span>{t.tagline}</span>
          </p>
          <div className="site-footer__links">
            <SiteAnchor href={p('/terms')}>{t.links.terms}</SiteAnchor>
            <SiteAnchor href={p('/privacy')}>{t.links.privacy}</SiteAnchor>
            <button
              type="button"
              onClick={() => window.dispatchEvent(new Event(OPEN_COOKIE_CONSENT_EVENT))}
              className="cursor-pointer bg-transparent p-0 text-inherit hover:underline"
            >
              {t.links.cookies}
            </button>
          </div>
        </div>
      </div>
    </footer>
  );
}

export default SiteFooter;
