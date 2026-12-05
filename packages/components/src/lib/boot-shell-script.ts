/** Import-free startup decisions, also consumed by the document's inline script. */
export const BOOT_SHELL_SIDEBAR_WIDTH = {
  default: 280,
  mobileDefault: 240,
  min: 240,
  mobileMin: 180,
  max: 420,
} as const;

/** Must stay in sync with `MOBILE_LAYOUT_BREAKPOINT` / `MOBILE_LAYOUT_MIN_HEIGHT` in `@lody/shared/layout`. */
const BOOT_SHELL_MOBILE_BREAKPOINT = 600;
const BOOT_SHELL_MOBILE_MIN_HEIGHT = 480;

const MOBILE_USER_AGENT = /mobi|iphone|ipod|android|ipad|tablet|playbook|silk/i;

export function isMobileSidebarDevice(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  const nativeWindow = window as Window & { __LODY_ELECTRON__?: boolean };
  const navigator = window.navigator as Navigator & { userAgentData?: { mobile?: boolean } };
  return (
    !nativeWindow.__LODY_ELECTRON__ &&
    (MOBILE_USER_AGENT.test(navigator.userAgent) ||
      navigator.userAgentData?.mobile === true ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))
  );
}

export function getNavigationSidebarMinWidth(): number {
  return isMobileSidebarDevice()
    ? BOOT_SHELL_SIDEBAR_WIDTH.mobileMin
    : BOOT_SHELL_SIDEBAR_WIDTH.min;
}

export function getNavigationSidebarDefaultWidth(
  desktopDefault: number = BOOT_SHELL_SIDEBAR_WIDTH.default
): number {
  return isMobileSidebarDevice() ? BOOT_SHELL_SIDEBAR_WIDTH.mobileDefault : desktopDefault;
}

export const BOOT_SHELL_STORAGE_KEYS = {
  theme: 'vite-ui-theme',
  sidebarCollapsed: 'lody-sidebar-collapsed',
  sidebarWidth: 'lody-sidebar-last-width',
} as const;

export const BOOT_SHELL_NON_WORKSPACE_SEGMENTS = [
  'app',
  'complete-email',
  'desktop',
  'device',
  'email-verified',
  'forgot-password',
  'invite',
  'join',
  'login',
  'onboarding',
  'reset-password',
  'workspace',
] as const;

export type BootShellLayout = 'plain' | 'workspace';

/** A destination hint describes geometry only; it grants no workspace access. */
export function resolveBootShellLayout(path: string): BootShellLayout {
  const segments = path.split(/[?#]/)[0]!.split('/');
  const segment = segments[1] ?? '';
  return segment &&
    !(BOOT_SHELL_NON_WORKSPACE_SEGMENTS as readonly string[]).includes(segment) &&
    segments[2] !== 'settings'
    ? 'workspace'
    : 'plain';
}

/** Runs before parsing the shell. Storage is read only; no last-route restoration. */
export function createBootShellScript(): string {
  const keys = JSON.stringify(BOOT_SHELL_STORAGE_KEYS);
  const nonWorkspace = JSON.stringify(BOOT_SHELL_NON_WORKSPACE_SEGMENTS);
  const { default: defaultWidth, mobileDefault, min, mobileMin, max } = BOOT_SHELL_SIDEBAR_WIDTH;
  return (
    '(function(){var d=document.documentElement;' +
    "d.style.setProperty('--lody-boot-elapsed',Math.round(performance.now())+'ms');" +
    `try{var K=${keys},N=${nonWorkspace},L=localStorage,S=sessionStorage,h=location.href;` +
    'function j(s,k){try{return JSON.parse(s.getItem(k))}catch(e){return null}}' +
    "var t=L.getItem(K.theme),k=t==='dark'||(t!=='light'&&matchMedia('(prefers-color-scheme: dark)').matches)?'dark':'light';" +
    'd.classList.add(k);d.style.colorScheme=k;' +
    "var a=/[?&]window=(session|workspace)(&|$)/.test(h)||S.getItem('lody:auxiliaryWindow')==='1',w=a?S:L;" +
    "var sw=/[?&]window=session(&|$)/.test(h)||w.getItem('lody:sessionWindow')==='1';" +
    'var c=j(w,K.sidebarCollapsed);if(typeof c!=="boolean")c=sw;' +
    "var p=location.hash.charAt(1)==='/'?location.hash.slice(1):location.pathname;" +
    "var g=p.split(/[?#]/)[0].split('/'),s=g[1]||'',v=!!s&&N.indexOf(s)<0&&g[2]!=='settings';" +
    "d.setAttribute('data-lody-boot-layout',v?'workspace':'plain');" +
    `var u=window.navigator.userAgent.toLowerCase(),m=!window.__LODY_ELECTRON__&&(/mobi|iphone|ipod|android|ipad|tablet|playbook|silk/.test(u)||window.navigator.userAgentData&&window.navigator.userAgentData.mobile===true)&&(window.innerWidth<${BOOT_SHELL_MOBILE_BREAKPOINT}||window.innerHeight<${BOOT_SHELL_MOBILE_MIN_HEIGHT});` +
    "d.setAttribute('data-lody-boot-mobile',m?'true':'false');" +
    `var n=window.navigator,r=!window.__LODY_ELECTRON__&&(${MOBILE_USER_AGENT}.test(u)||n.userAgentData&&n.userAgentData.mobile===true||n.platform==='MacIntel'&&n.maxTouchPoints>1),b=r?${mobileMin}:${min},dw=r?${mobileDefault}:${defaultWidth};` +
    `var x=j(L,K.sidebarWidth);x=typeof x==='number'&&x>0?Math.min(${max},Math.max(b,x)):dw;` +
    "d.style.setProperty('--lody-boot-sidebar-width',x+'px');" +
    `if(v&&!c&&window.innerWidth>=${BOOT_SHELL_MOBILE_BREAKPOINT}&&!m)d.setAttribute('data-lody-boot-sidebar','');` +
    '}catch(e){}})()'
  );
}
