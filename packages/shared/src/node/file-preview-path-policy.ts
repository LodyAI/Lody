import {
  resolveSessionFilePath,
  encodeSessionFilePath,
  stripLeadingSlashWindowsDrivePath,
  type SessionFileRoot,
} from '../project-path';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Which paths File Preview v3 is allowed to read remotely.
 *
 * Remote preview requires a resolved session workspace (for session/machine
 * ownership and relative-path resolution), allows readable regular files both
 * inside and outside that workspace (reporting external paths as `external: true`
 * and `readonly: true`), and blocks global credential, cryptographic key,
 * browser profile, system authentication, and Lody internal state paths with
 * `path_not_allowed`.
 *
 * Same-machine Electron preview passes `allowArbitraryPaths: true` on its
 * local-only IPC path, where the desktop user already controls the machine.
 */
export const RESTRICTED_PREVIEW_PATH_MESSAGE =
  'File path is restricted: Lody blocks remote preview for sensitive credential and key paths.';

export type FilePreviewPathRejection =
  | { readonly code: 'invalid_path'; readonly message: string }
  | { readonly code: 'workspace_root_unavailable'; readonly message: string }
  | { readonly code: 'path_not_allowed'; readonly message: string }
  | { readonly code: 'file_not_found'; readonly message: string }
  | { readonly code: 'not_a_file'; readonly message: string }
  | { readonly code: 'permission_denied'; readonly message: string }
  | { readonly code: 'transient_io'; readonly message: string };

export type ResolvedPreviewPath = {
  /** The real (symlink-resolved) absolute path to read. */
  readonly absolutePath: string;
  /**
   * Workspace-relative POSIX path when the file lives inside a session root,
   * otherwise the absolute path. This is what the response reports back.
   */
  readonly reportedPath: string;
  /** True when the file resolved outside the session's registered roots. */
  readonly external: boolean;
  readonly sizeBytes: number;
};

export type FilePreviewPathResolution =
  | { readonly ok: true; readonly resolved: ResolvedPreviewPath }
  | { readonly ok: false; readonly rejection: FilePreviewPathRejection };

export type FilePreviewPathPolicyOptions = {
  /**
   * Same-machine Electron preview only. The desktop user explicitly controls
   * this local IPC path, so it may inspect any readable regular file. Remote
   * File Preview v3 requests MUST leave this false and enforce the sensitive
   * path denylist.
   */
  readonly allowArbitraryPaths?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  /**
   * Overrides the two directory reads the tolerant walk makes. Only the WALK
   * uses it — realpath, stat and authorization always go to the real filesystem —
   * so a test can force the fold branch to run while still exercising the real
   * authorization check. See `FilePreviewDirectoryReader`.
   */
  readonly directoryReader?: FilePreviewDirectoryReader;
  /** Local diagnostics only; never returned over the preview protocol. */
  readonly onIoError?: (failure: FilePreviewIoFailure) => void;
};

/**
 * The two filesystem reads the tolerant walk needs, injectable so its folding
 * rule can be tested for real.
 *
 * Without this seam the walk is only reachable on a case- and
 * normalization-SENSITIVE volume: everywhere else `exists` answers true for the
 * requested spelling and the fold branch never runs. macOS ships
 * case-insensitive APFS by default, and this repository gates changes on a
 * local check rather than CI, so the fold rule would ship with no executed
 * coverage on the machine that approved it.
 */
export type FilePreviewDirectoryReader = {
  /** Follows symlinks, like `fs.existsSync`. False for a broken link. */
  readonly exists: (candidatePath: string) => boolean;
  /** Entry names in `directoryPath`, or null when it cannot be listed. */
  readonly readNames: (directoryPath: string) => readonly string[] | null;
};

export type FilePreviewIoFailure = {
  readonly operation: 'realpath' | 'readdir' | 'stat';
  readonly path: string;
  readonly code: string;
};

type PathSegments = readonly string[];

const HOME_SENSITIVE_SUBPATHS: readonly PathSegments[] = [
  // Cryptographic keys, SSH, GPG, and password/secret managers
  ['.ssh'],
  ['.gnupg'],
  ['.password-store'],
  ['.age'],
  ['.vault-token'],
  ['.op'],
  ['Library', 'Keychains'],
  ['Library', 'Group Containers', '2BUA8C4S2C.com.1password'],
  ['Library', 'Application Support', '1Password'],
  ['Library', 'Application Support', 'Bitwarden CLI'],
  ['Library', 'Application Support', 'sops', 'age'],
  ['.kde', 'share', 'apps', 'kwallet'],

  // Global dotfile credentials, package registry tokens, and shell histories
  ['.env'],
  ['.env.local'],
  ['.netrc'],
  ['_netrc'],
  ['.git-credentials'],
  ['.git-credential-cache'],
  ['.npmrc'],
  ['.yarnrc'],
  ['.yarnrc.yml'],
  ['.pypirc'],
  ['.pip', 'pip.conf'],
  ['pip', 'pip.ini'],
  ['.cargo', 'credentials'],
  ['.cargo', 'credentials.toml'],
  ['.gem', 'credentials'],
  ['.composer', 'auth.json'],
  ['.m2', 'settings.xml'],
  ['.m2', 'settings-security.xml'],
  ['.gradle', 'gradle.properties'],
  ['.nuget', 'NuGet', 'NuGet.Config'],
  ['.hex', 'hex.config'],
  ['.pub-cache', 'credentials.json'],
  ['Library', 'Application Support', 'pip', 'pip.conf'],
  ['Library', 'Application Support', 'dart', 'pub-credentials.json'],
  ['Library', 'Preferences', 'pnpm', 'rc'],
  ['.bash_history'],
  ['.zsh_history'],
  ['.sh_history'],
  ['.history'],

  // Cloud, Kubernetes, container, infrastructure, and database credentials
  ['.aws'],
  ['.azure'],
  ['.aliyun'],
  ['.tccli'],
  ['.oci'],
  ['.kube'],
  ['.talos'],
  ['.minikube'],
  ['.docker', 'config.json'],
  ['.docker', 'key.json'],
  ['.docker', 'ca.pem'],
  ['.docker', 'cert.pem'],
  ['.docker', 'key.pem'],
  ['.docker', 'contexts'],
  ['.containers', 'auth.json'],
  ['.fly'],
  ['.cloudflared'],
  ['.wrangler'],
  ['Library', 'Preferences', '.wrangler'],
  ['Library', 'Application Support', 'doctl'],
  ['Library', 'Application Support', 'glab-cli'],
  ['.terraform.d'],
  ['.pulumi', 'credentials.json'],
  ['.databrickscfg'],
  ['.s3cfg'],
  ['.boto'],
  ['.rclone.conf'],
  ['.pgpass'],
  ['.my.cnf'],
  ['.mylogin.cnf'],
  ['.mongorc.js'],
  ['.mongodb'],
  ['.psql_history'],
  ['.mysql_history'],
  ['.rediscli_history'],
  ['.sqlite_history'],

  // AI coding agent and Lody desktop global credentials (preserving non-secret plans/logs)
  ['.claude.json'],
  ['.claude', '.credentials.json'],
  ['.claude', 'credentials.json'],
  ['.codex', 'auth.json'],
  ['.gemini', 'oauth_creds.json'],
  ['.gemini', 'google_accounts.json'],
  ['.kimi', 'credentials'],
  ['.kimi', 'config.toml'],
  ['.kimi-code', 'credentials'],
  ['.kimi-code', 'config.toml'],
  ['.grok', 'auth.json'],
  ['.grok', 'config.toml'],
  ['.pi', 'agent', 'auth.json'],
  ['.pi', 'agent', 'models.json'],
  ['.sorbet'],
  ['.minimax', 'auth'],
  ['.minimax', 'config.yaml'],
  ['Library', 'Application Support', 'Lody'],
  ['Library', 'Application Support', 'Lody OSS'],
  ['Library', 'Application Support', 'Cursor', 'User', 'globalStorage'],

  // Browser profile roots (cookies, saved logins, session storage)
  ['Library', 'Safari'],
  ['Library', 'Cookies'],
  ['Library', 'Application Support', 'Google', 'Chrome'],
  ['Library', 'Application Support', 'Chromium'],
  ['Library', 'Application Support', 'BraveSoftware'],
  ['Library', 'Application Support', 'Microsoft Edge'],
  ['Library', 'Application Support', 'Arc', 'User Data'],
  ['Library', 'Application Support', 'Firefox'],
  ['.mozilla', 'firefox'],
];

const XDG_CONFIG_SENSITIVE_SUBPATHS: readonly PathSegments[] = [
  ['gcloud'],
  ['gh'],
  ['glab-cli'],
  ['hub'],
  ['git', 'credentials'],
  ['sops', 'age'],
  ['op'],
  ['Bitwarden CLI'],
  ['doctl'],
  ['fly'],
  ['hcloud'],
  ['wrangler'],
  ['.wrangler'],
  ['rclone'],
  ['containers', 'auth.json'],
  ['npm', 'npmrc'],
  ['pnpm', 'rc'],
  ['pip', 'pip.conf'],
  ['composer', 'auth.json'],
  ['dart', 'pub-credentials.json'],
  ['mongosh'],
  ['github-copilot'],
  ['Lody'],
  ['Lody OSS'],
  ['Cursor', 'User', 'globalStorage'],
  ['google-chrome'],
  ['chromium'],
  ['BraveSoftware'],
  ['microsoft-edge'],
];

const XDG_DATA_SENSITIVE_SUBPATHS: readonly PathSegments[] = [
  ['keyrings'],
  ['kwalletd'],
  ['opencode', 'auth.json'],
  ['fish', 'fish_history'],
];

const WINDOWS_ROAMING_APPDATA_SENSITIVE_SUBPATHS: readonly PathSegments[] = [
  ['Microsoft', 'Credentials'],
  ['Microsoft', 'Protect'],
  ['Microsoft', 'Crypto'],
  ['Microsoft', 'Windows', 'PowerShell', 'PSReadLine'],
  ['gnupg'],
  ['sops', 'age'],
  ['Bitwarden CLI'],
  ['gcloud'],
  ['GitHub CLI'],
  ['glab-cli'],
  ['doctl'],
  ['.wrangler'],
  ['terraform.d'],
  ['postgresql'],
  ['Composer', 'auth.json'],
  ['NuGet', 'NuGet.Config'],
  ['pip', 'pip.ini'],
  ['dart', 'pub-credentials.json'],
  ['Lody'],
  ['Lody OSS'],
  ['Cursor', 'User', 'globalStorage'],
  ['Mozilla', 'Firefox'],
];

const WINDOWS_LOCAL_APPDATA_SENSITIVE_SUBPATHS: readonly PathSegments[] = [
  ['Microsoft', 'Credentials'],
  ['Microsoft', 'Protect'],
  ['Microsoft', 'Vault'],
  ['1Password'],
  ['github-copilot'],
  ['Google', 'Chrome', 'User Data'],
  ['Chromium', 'User Data'],
  ['BraveSoftware', 'Brave-Browser', 'User Data'],
  ['Microsoft', 'Edge', 'User Data'],
];

const POSIX_ETC_SENSITIVE_SUBPATHS: readonly PathSegments[] = [
  ['ssh'],
  ['ssl', 'private'],
  ['pki', 'tls', 'private'],
  ['pki', 'nssdb'],
  ['letsencrypt'],
  ['kubernetes', 'pki'],
  ['kubernetes', 'admin.conf'],
  ['kubernetes', 'super-admin.conf'],
  ['kubernetes', 'kubelet.conf'],
  ['kubernetes', 'controller-manager.conf'],
  ['kubernetes', 'scheduler.conf'],
  ['rancher'],
  ['wireguard'],
  ['shadow'],
  ['shadow-'],
  ['gshadow'],
  ['gshadow-'],
  ['master.passwd'],
  ['spwd.db'],
  ['pwd.db'],
  ['security', 'opasswd'],
  ['sudoers'],
  ['sudoers.d'],
  ['krb5.keytab'],
];

const POSIX_ROOT_SENSITIVE_SUBPATHS: readonly PathSegments[] = [
  ['proc'],
  ['run', 'secrets'],
  ['var', 'run', 'secrets'],
  ['private', 'var', 'run', 'secrets'],
  ['Library', 'Keychains'],
  ['System', 'Library', 'Keychains'],
  ['var', 'db', 'dslocal', 'nodes', 'Default', 'users'],
  ['private', 'var', 'db', 'dslocal', 'nodes', 'Default', 'users'],
];

const LODY_ALLOWED_DATA_SUBDIRS = new Set(['chats', 'repos', 'session-files']);

const LODY_UNCONDITIONAL_SECRET_ENTRIES = new Set([
  'credentials.json',
  'git-host-credentials.json',
  'local-identity.json',
  'desktop-local-reset.json',
  'broker.json',
  'run',
  'sorbet', // legacy <LodyDataDir>/sorbet store
  'codex-profiles',
  'agent-profiles',
  'mcp-auth',
  'plugin-config',
  'bot-connectors',
  'magpie',
  'deepseek-harness',
  'share-delivery-keys',
  'e2ee',
  'gh-session-bin',
  'shell-env',
  'loro-repo',
  'memories',
]);

function isMissing(code: string): boolean {
  return code === 'ENOENT' || code === 'ENOTDIR';
}

const NODE_DIRECTORY_READER: FilePreviewDirectoryReader = {
  exists: (candidatePath) => fs.existsSync(candidatePath),
  readNames: (directoryPath) => {
    try {
      return fs.readdirSync(directoryPath);
    } catch {
      return null;
    }
  },
};

function resolveRealPathOrNull(
  candidate: string,
  onError?: (failure: FilePreviewIoFailure) => void
): string | null {
  try {
    return fs.realpathSync.native(candidate);
  } catch (nativeError) {
    try {
      return fs.realpathSync(candidate);
    } catch (fallbackError) {
      const nativeCode = (nativeError as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      const fallbackCode = (fallbackError as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      // Do not turn a permission/I/O failure into absence if the fallback disagrees.
      onError?.({
        operation: 'realpath',
        path: candidate,
        code: isMissing(nativeCode) ? fallbackCode : nativeCode,
      });
      return null;
    }
  }
}

/**
 * Resolve `candidatePath` through existing or dangling symlinks and deepest
 * existing ancestors. Used both to prevent symlinked directories (`ws/link -> ~/.ssh`)
 * from acting as existence oracles and to protect the underlying storage target
 * when a credential path itself (`~/.ssh -> /Volumes/Keys/ssh`) is a symlink.
 */
function resolveTargetFollowingLinks(candidatePath: string, maxHops = 8): string | null {
  let target = path.resolve(candidatePath);
  for (let hop = 0; hop <= maxHops; hop += 1) {
    const real = resolveRealPathOrNull(target);
    if (real !== null) return real;

    let current = target;
    const suffix: string[] = [];
    let followedLink = false;
    for (;;) {
      let stat: fs.Stats | undefined;
      try {
        stat = fs.lstatSync(current, { throwIfNoEntry: false });
      } catch {
        stat = undefined;
      }
      if (stat !== undefined) {
        if (stat.isSymbolicLink() && hop < maxHops) {
          try {
            const linkTarget = fs.readlinkSync(current);
            const resolvedLink = path.resolve(path.dirname(current), linkTarget);
            target =
              suffix.length === 0 ? resolvedLink : path.join(resolvedLink, ...suffix.reverse());
            followedLink = true;
            break;
          } catch {
            return null;
          }
        }
        const realAncestor = resolveRealPathOrNull(current);
        const base = realAncestor ?? current;
        return suffix.length === 0 ? base : path.join(base, ...suffix.reverse());
      }
      const parent = path.dirname(current);
      if (parent === current) return target;
      suffix.push(path.basename(current));
      current = parent;
    }
    if (!followedLink) return target;
  }
  return null;
}

/**
 * Exact, case-SENSITIVE containment for session workspace classification.
 */
function isWithinRoot(rootPath: string, targetPath: string): boolean {
  return resolveSessionFilePath([{ id: 'main', absolutePath: rootPath }], targetPath) !== undefined;
}

function isWindowsStylePath(value: string): boolean {
  return path.sep === '\\' || /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith('\\\\');
}

function relativeSegmentsFromBase(baseRoot: string, targetPath: string): readonly string[] | null {
  if (isWindowsStylePath(baseRoot) || isWindowsStylePath(targetPath)) {
    const normalizeWin = (input: string) =>
      path
        .resolve(input)
        .replace(/[\\/]+$/u, '')
        .toLocaleLowerCase('en-US');
    const normBase = normalizeWin(baseRoot);
    const normTarget = normalizeWin(targetPath);
    if (normTarget === normBase) return [];
    const prefix = normBase.endsWith(path.sep) ? normBase : `${normBase}${path.sep}`;
    if (!normTarget.startsWith(prefix)) return null;
    return path
      .resolve(targetPath)
      .slice(prefix.length)
      .split(/[\\/]+/u)
      .filter((segment) => segment.length > 0);
  }
  const relative = path.relative(baseRoot, targetPath);
  if (relative === '') return [];
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    return null;
  }
  return relative.split(path.sep).filter((segment) => segment.length > 0);
}

/**
 * Two spellings of one name that macOS, Linux and Git disagree about: letter
 * case, and Unicode normalization (`é` as one code point vs `e` + U+0301).
 * Matches `pathSegmentComparisonKey` in `code-collab-v2-service.ts` on purpose —
 * the file index is built with that key, so a path the index hands us must
 * resolve by the same rule here.
 */
function pathSegmentComparisonKey(segment: string): string {
  return segment.normalize('NFC').toLocaleLowerCase('en-US');
}

type IndexedSubpathRules = {
  readonly blockBaseItself: boolean;
  readonly byFirstSegment: ReadonlyMap<string, readonly PathSegments[]>;
};

function compileSubpathRules(rules: readonly PathSegments[]): IndexedSubpathRules {
  let blockBaseItself = false;
  const map = new Map<string, PathSegments[]>();
  for (const rawRule of rules) {
    const folded = rawRule.map(pathSegmentComparisonKey);
    const first = folded[0];
    if (first === undefined) {
      blockBaseItself = true;
      continue;
    }
    const bucket = map.get(first);
    if (bucket) bucket.push(folded);
    else map.set(first, [folded]);
  }
  return { blockBaseItself, byFirstSegment: map };
}

const COMPILED_HOME_RULES = compileSubpathRules(HOME_SENSITIVE_SUBPATHS);
const COMPILED_XDG_CONFIG_RULES = compileSubpathRules(XDG_CONFIG_SENSITIVE_SUBPATHS);
const COMPILED_XDG_DATA_RULES = compileSubpathRules(XDG_DATA_SENSITIVE_SUBPATHS);
const COMPILED_WIN_ROAMING_RULES = compileSubpathRules(WINDOWS_ROAMING_APPDATA_SENSITIVE_SUBPATHS);
const COMPILED_WIN_LOCAL_RULES = compileSubpathRules(WINDOWS_LOCAL_APPDATA_SENSITIVE_SUBPATHS);
const COMPILED_POSIX_ETC_RULES = compileSubpathRules(POSIX_ETC_SENSITIVE_SUBPATHS);
const COMPILED_POSIX_ROOT_RULES = compileSubpathRules(POSIX_ROOT_SENSITIVE_SUBPATHS);

function matchesCompiledRules(
  baseRoots: readonly string[],
  compiled: IndexedSubpathRules,
  targetPath: string
): boolean {
  for (const baseRoot of baseRoots) {
    const targetSegments = relativeSegmentsFromBase(baseRoot, targetPath);
    if (targetSegments === null) continue;
    if (compiled.blockBaseItself) return true;
    if (targetSegments.length === 0) continue;
    const firstKey = pathSegmentComparisonKey(targetSegments[0]!);
    const candidates = compiled.byFirstSegment.get(firstKey);
    if (!candidates) continue;
    for (const rule of candidates) {
      if (targetSegments.length < rule.length) continue;
      let matched = true;
      for (let i = 1; i < rule.length; i += 1) {
        if (pathSegmentComparisonKey(targetSegments[i]!) !== rule[i]) {
          matched = false;
          break;
        }
      }
      if (matched) return true;
    }
  }
  return false;
}

function expandBaseVariants(rawPaths: readonly (string | null | undefined)[]): readonly string[] {
  const variants: string[] = [];
  const add = (value: string | null | undefined) => {
    if (!value) return;
    const resolved = path.resolve(value);
    if (!variants.includes(resolved)) variants.push(resolved);
    const real = resolveRealPathOrNull(resolved);
    if (real !== null && !variants.includes(real)) variants.push(real);
  };
  for (const raw of rawPaths) add(raw);
  return variants;
}

function isLodyInternalSecretSegment(firstKey: string): boolean {
  return (
    LODY_UNCONDITIONAL_SECRET_ENTRIES.has(firstKey) ||
    firstKey.startsWith('broker-') ||
    firstKey.startsWith('workspace-catalog.json') ||
    firstKey.endsWith('.identity-lock.sqlite')
  );
}

function collectLinkedRuleTargets(
  baseRoots: readonly string[],
  rawRules: readonly PathSegments[],
  compiled: IndexedSubpathRules,
  out: Set<string>
): void {
  for (const baseRoot of baseRoots) {
    if (compiled.blockBaseItself) {
      const target = resolveTargetFollowingLinks(baseRoot);
      if (target !== null) out.add(target);
      continue;
    }
    let entries: readonly string[];
    try {
      entries = fs.readdirSync(baseRoot);
    } catch {
      continue;
    }
    const presentByKey = new Map<string, string[]>();
    for (const entry of entries) {
      const key = pathSegmentComparisonKey(entry);
      if (!compiled.byFirstSegment.has(key)) continue;
      const list = presentByKey.get(key);
      if (list) list.push(entry);
      else presentByKey.set(key, [entry]);
    }
    if (presentByKey.size === 0) continue;
    for (const rule of rawRules) {
      if (rule.length === 0) continue;
      const matches = presentByKey.get(pathSegmentComparisonKey(rule[0]!));
      if (!matches) continue;
      for (const firstActual of matches) {
        const candidate = path.join(baseRoot, firstActual, ...rule.slice(1));
        const resolved = resolveTargetFollowingLinks(candidate);
        if (resolved !== null) out.add(resolved);
      }
    }
  }
}

// Remote Collab additionally protects credential paths when a project root is
// itself a home directory. Project .env files keep the Rust Host's policy.
const COLLAB_ROOT_RULES = compileSubpathRules(
  HOME_SENSITIVE_SUBPATHS.filter(([first]) => first !== '.env' && first !== '.env.local')
);
export function collabPathRestricted(root: string) {
  const sensitive = createSensitivePathMatcher({
    homeDir: os.homedir(),
    env: process.env,
    sessionRoots: [root],
  });
  return (target: string) =>
    sensitive(target) || matchesCompiledRules([root], COLLAB_ROOT_RULES, target);
}

function createSensitivePathMatcher(args: {
  readonly homeDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly sessionRoots: readonly string[];
}): (targetPath: string) => boolean {
  const { homeDir, env, sessionRoots } = args;
  const homeRoots = expandBaseVariants([homeDir]);
  const xdgConfigRoots = expandBaseVariants([
    path.join(homeDir, '.config'),
    env.XDG_CONFIG_HOME?.trim(),
  ]);
  const xdgDataRoots = expandBaseVariants([
    path.join(homeDir, '.local', 'share'),
    env.XDG_DATA_HOME?.trim(),
  ]);
  const winRoamingRoots = expandBaseVariants([
    path.join(homeDir, 'AppData', 'Roaming'),
    env.APPDATA?.trim(),
  ]);
  const winLocalRoots = expandBaseVariants([
    path.join(homeDir, 'AppData', 'Local'),
    env.LOCALAPPDATA?.trim(),
  ]);
  const lodyDataRoots = expandBaseVariants([
    path.join(homeDir, '.lody'),
    path.join(homeDir, '.lody-oss'),
    env.LODY_DATA_DIR?.trim(),
  ]);

  const linkedSecretTargets = new Set<string>();
  const envRules: Array<{
    readonly roots: readonly string[];
    readonly rawRules: readonly PathSegments[];
    readonly rules: IndexedSubpathRules;
  }> = [];
  const addEnvDirectory = (rawDir: string | undefined, subpaths?: readonly PathSegments[]) => {
    const trimmed = rawDir?.trim();
    if (!trimmed) return;
    const rawRules = subpaths ?? [[]];
    const roots = expandBaseVariants([trimmed, resolveTargetFollowingLinks(trimmed)]);
    const rules = compileSubpathRules(rawRules);
    envRules.push({ roots, rawRules, rules });
  };
  const addEnvFile = (rawFile: string | undefined) => {
    const trimmed = rawFile?.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    const linked = resolveTargetFollowingLinks(resolved);
    for (const fileVariant of [resolved, ...(linked && linked !== resolved ? [linked] : [])]) {
      const rawRules: readonly PathSegments[] = [[path.basename(fileVariant)]];
      envRules.push({
        roots: expandBaseVariants([path.dirname(fileVariant)]),
        rawRules,
        rules: compileSubpathRules(rawRules),
      });
      linkedSecretTargets.add(fileVariant);
    }
  };

  addEnvFile(env.AWS_SHARED_CREDENTIALS_FILE);
  addEnvFile(env.AWS_CONFIG_FILE);
  addEnvFile(env.GOOGLE_APPLICATION_CREDENTIALS);
  addEnvFile(env.SOPS_AGE_KEY_FILE);
  if (env.KUBECONFIG?.trim()) {
    for (const entry of env.KUBECONFIG.split(path.delimiter)) addEnvFile(entry);
  }
  addEnvDirectory(env.CLOUDSDK_CONFIG);
  addEnvDirectory(env.AZURE_CONFIG_DIR);
  addEnvDirectory(env.GNUPGHOME);
  addEnvDirectory(env.PASSWORD_STORE_DIR);
  addEnvDirectory(env.GH_CONFIG_DIR);
  addEnvDirectory(env.DOCKER_CONFIG, [
    ['config.json'],
    ['key.json'],
    ['ca.pem'],
    ['cert.pem'],
    ['key.pem'],
    ['contexts'],
  ]);
  addEnvDirectory(env.CODEX_HOME, [['auth.json']]);
  addEnvDirectory(env.KIMI_CODE_HOME, [['credentials'], ['config.toml']]);
  addEnvDirectory(env.GROK_HOME, [['auth.json'], ['config.toml']]);
  addEnvDirectory(env.PI_CODING_AGENT_DIR, [['auth.json'], ['models.json']]);
  addEnvDirectory(env.MINIMAX_DATA_DIR, [['auth'], ['config.yaml']]);

  const posixEtcRoots = path.sep === '/' ? ['/etc', '/private/etc'] : [];
  const posixSystemRoots = path.sep === '/' ? ['/'] : [];
  const windowsSystemRules =
    path.sep === '\\'
      ? [
          {
            roots: expandBaseVariants([
              env.SystemRoot?.trim() || env.WINDIR?.trim() || 'C:\\Windows',
            ]),
            rawRules: [['System32', 'config']] as readonly PathSegments[],
            rules: compileSubpathRules([['System32', 'config']]),
          },
          {
            roots: expandBaseVariants([env.ProgramData?.trim() || 'C:\\ProgramData']),
            rawRules: [['ssh']] as readonly PathSegments[],
            rules: compileSubpathRules([['ssh']]),
          },
        ]
      : [];

  collectLinkedRuleTargets(
    homeRoots,
    HOME_SENSITIVE_SUBPATHS,
    COMPILED_HOME_RULES,
    linkedSecretTargets
  );
  collectLinkedRuleTargets(
    xdgConfigRoots,
    XDG_CONFIG_SENSITIVE_SUBPATHS,
    COMPILED_XDG_CONFIG_RULES,
    linkedSecretTargets
  );
  collectLinkedRuleTargets(
    xdgDataRoots,
    XDG_DATA_SENSITIVE_SUBPATHS,
    COMPILED_XDG_DATA_RULES,
    linkedSecretTargets
  );
  collectLinkedRuleTargets(
    winRoamingRoots,
    WINDOWS_ROAMING_APPDATA_SENSITIVE_SUBPATHS,
    COMPILED_WIN_ROAMING_RULES,
    linkedSecretTargets
  );
  collectLinkedRuleTargets(
    winLocalRoots,
    WINDOWS_LOCAL_APPDATA_SENSITIVE_SUBPATHS,
    COMPILED_WIN_LOCAL_RULES,
    linkedSecretTargets
  );
  collectLinkedRuleTargets(
    posixEtcRoots,
    POSIX_ETC_SENSITIVE_SUBPATHS,
    COMPILED_POSIX_ETC_RULES,
    linkedSecretTargets
  );
  collectLinkedRuleTargets(
    posixSystemRoots,
    POSIX_ROOT_SENSITIVE_SUBPATHS,
    COMPILED_POSIX_ROOT_RULES,
    linkedSecretTargets
  );
  for (const entry of envRules) {
    collectLinkedRuleTargets(entry.roots, entry.rawRules, entry.rules, linkedSecretTargets);
  }
  for (const entry of windowsSystemRules) {
    collectLinkedRuleTargets(entry.roots, entry.rawRules, entry.rules, linkedSecretTargets);
  }
  for (const dataRoot of lodyDataRoots) {
    let entries: readonly string[];
    try {
      entries = fs.readdirSync(dataRoot);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!isLodyInternalSecretSegment(pathSegmentComparisonKey(entry))) continue;
      const resolved = resolveTargetFollowingLinks(path.join(dataRoot, entry));
      if (resolved !== null) linkedSecretTargets.add(resolved);
    }
  }

  return (targetPath: string): boolean => {
    if (
      matchesCompiledRules(homeRoots, COMPILED_HOME_RULES, targetPath) ||
      matchesCompiledRules(xdgConfigRoots, COMPILED_XDG_CONFIG_RULES, targetPath) ||
      matchesCompiledRules(xdgDataRoots, COMPILED_XDG_DATA_RULES, targetPath) ||
      matchesCompiledRules(winRoamingRoots, COMPILED_WIN_ROAMING_RULES, targetPath) ||
      matchesCompiledRules(winLocalRoots, COMPILED_WIN_LOCAL_RULES, targetPath) ||
      matchesCompiledRules(posixEtcRoots, COMPILED_POSIX_ETC_RULES, targetPath) ||
      matchesCompiledRules(posixSystemRoots, COMPILED_POSIX_ROOT_RULES, targetPath)
    ) {
      return true;
    }

    for (const entry of envRules) {
      if (matchesCompiledRules(entry.roots, entry.rules, targetPath)) return true;
    }
    for (const entry of windowsSystemRules) {
      if (matchesCompiledRules(entry.roots, entry.rules, targetPath)) return true;
    }
    for (const secretRoot of linkedSecretTargets) {
      if (relativeSegmentsFromBase(secretRoot, targetPath) !== null) return true;
    }

    for (const dataRoot of lodyDataRoots) {
      const segments = relativeSegmentsFromBase(dataRoot, targetPath);
      if (segments === null) continue;
      if (segments.length === 0) return true;
      const firstKey = pathSegmentComparisonKey(segments[0]!);
      if (isLodyInternalSecretSegment(firstKey)) return true;
      if (LODY_ALLOWED_DATA_SUBDIRS.has(firstKey)) continue;
      // Allow an explicit session workspace nested under a custom LODY_DATA_DIR
      // (unless it hit an unconditional secret entry above), while blocking all
      // other internal daemon files and databases under the data directory.
      const inSessionWorkspace = sessionRoots.some(
        (sessionRoot) =>
          relativeSegmentsFromBase(dataRoot, sessionRoot)?.length &&
          isWithinRoot(sessionRoot, targetPath)
      );
      if (!inSessionWorkspace) return true;
    }

    return false;
  };
}

function expandHome(
  input: string,
  homeDir: string,
  pathApi: typeof path.posix | typeof path.win32 = path
): string {
  if (input === '~') return homeDir;
  if (input.startsWith('~/') || input.startsWith(`~${pathApi.sep}`)) {
    return pathApi.join(homeDir, input.slice(2));
  }
  return input;
}

export function resolveLexicalPreviewPath(
  input: string,
  workspaceRoot: string | null,
  homeDir: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const expanded = stripLeadingSlashWindowsDrivePath(expandHome(input, homeDir, pathApi), platform);
  if (pathApi.isAbsolute(expanded)) return pathApi.resolve(expanded);
  const normalizedWorkspaceRoot =
    workspaceRoot === null ? null : stripLeadingSlashWindowsDrivePath(workspaceRoot, platform);
  return normalizedWorkspaceRoot === null
    ? null
    : pathApi.resolve(normalizedWorkspaceRoot, expanded);
}

/**
 * The spellings of one request we are willing to look for on disk, in priority
 * order. The verbatim string always wins: a file really can be named `" a.md"`
 * or `"draft .md"`, and trimming first would make it permanently unopenable.
 * The trimmed spelling is only a fallback, for whitespace a caller picked up in
 * transit rather than from the filename.
 */
function buildLexicalCandidates(
  requested: string,
  workspaceRoot: string | null,
  homeDir: string
): readonly string[] {
  const spellings = requested.trim() === requested ? [requested] : [requested, requested.trim()];
  const candidates: string[] = [];
  for (const spelling of spellings) {
    const lexicalPath = resolveLexicalPreviewPath(spelling, workspaceRoot, homeDir);
    if (lexicalPath !== null && !candidates.includes(lexicalPath)) candidates.push(lexicalPath);
  }
  return candidates;
}

/**
 * Find the real on-disk spelling of `relativePath` under `rootPath`, tolerating
 * case and Unicode-normalization differences per segment.
 *
 * This is RESOLUTION, not authorization, and the distinction is the whole
 * reason it is sound. It never widens what may be read: each step appends one
 * segment to the directory it is standing in — either the requested name
 * verbatim, or a single listed entry that folds to it — and `.`/`..` are
 * refused outright, so the walk cannot climb, jump absolute, or invent a
 * segment. Whatever it returns still goes through the symlink-resolved
 * sensitive-path check below, so a symlink out to `~/.ssh/id_rsa` is still
 * rejected there.
 */
export function resolveExistingPathIgnoringCaseAndNormalization(
  rootPath: string,
  relativePath: string,
  reader: FilePreviewDirectoryReader = NODE_DIRECTORY_READER
): string | null {
  const segments = relativePath.split(path.sep).filter((segment) => segment.length > 0);
  if (segments.length === 0) return null;
  if (segments.some((segment) => segment === '.' || segment === '..')) return null;

  let currentPath = rootPath;
  for (const segment of segments) {
    const exactPath = path.join(currentPath, segment);
    if (reader.exists(exactPath)) {
      currentPath = exactPath;
      continue;
    }
    const entryNames = reader.readNames(currentPath);
    if (entryNames === null) return null;
    const comparisonKey = pathSegmentComparisonKey(segment);
    const matches = entryNames.filter((name) => pathSegmentComparisonKey(name) === comparisonKey);
    if (matches.length !== 1) return null;
    currentPath = path.join(currentPath, matches[0] as string);
  }
  return currentPath;
}

/**
 * Retry a missed path against the real on-disk spelling, under the workspace
 * root only. External paths (tmpdir, other directories) are not indexed by the
 * session, so they resolve by their on-disk path directly.
 */
function resolveWorkspacePathTolerantly(
  lexicalPath: string,
  workspaceRoots: readonly string[],
  reader: FilePreviewDirectoryReader
): string | null {
  for (const root of workspaceRoots) {
    if (!isWithinRoot(root, lexicalPath)) continue;
    const relativePath = path.relative(root, lexicalPath);
    if (!relativePath) continue;
    const resolved = resolveExistingPathIgnoringCaseAndNormalization(root, relativePath, reader);
    if (resolved !== null) return resolved;
  }
  return null;
}

/**
 * Resolve and authorize a requested preview path.
 *
 * Order matters: sensitive-path denial is checked against the SYMLINK-RESOLVED
 * target, so a symlink inside the workspace pointing at `~/.ssh/id_rsa` or
 * `~/.lody/credentials.json` is rejected. When the target does not exist we
 * still verify that NO candidate spelling (or its symlink-resolved ancestor)
 * enters a sensitive path before reporting `file_not_found`, so a remote caller
 * cannot use not-found vs not-allowed as an existence oracle for secrets.
 */
export function resolveFilePreviewPath(args: {
  readonly workspaceRoot: string | null;
  readonly requestedPath: string;
  readonly sessionRoots?: readonly SessionFileRoot[];
  /** Resolution base only; session classification remains anchored to workspaceRoot. */
  readonly relativeBase?: string;
  readonly options?: FilePreviewPathPolicyOptions;
}): FilePreviewPathResolution {
  const requested = args.requestedPath;
  if (requested.includes('\0')) {
    return {
      ok: false,
      rejection: { code: 'invalid_path', message: 'Path contains a NUL byte.' },
    };
  }
  const trimmed = requested.trim();
  if (!trimmed) {
    return { ok: false, rejection: { code: 'invalid_path', message: 'Path is empty.' } };
  }

  const homeDir = path.resolve(args.options?.homeDir ?? os.homedir());
  const env = args.options?.env ?? process.env;
  const workspaceRoot =
    args.workspaceRoot === null
      ? null
      : path.resolve(stripLeadingSlashWindowsDrivePath(args.workspaceRoot, process.platform));
  const relativeBase =
    args.relativeBase === undefined
      ? workspaceRoot
      : path.resolve(stripLeadingSlashWindowsDrivePath(args.relativeBase, process.platform));
  if (workspaceRoot === null && !args.options?.allowArbitraryPaths) {
    return {
      ok: false,
      rejection: {
        code: 'workspace_root_unavailable',
        message: 'Session workspace is unavailable.',
      },
    };
  }
  const lexicalCandidates = buildLexicalCandidates(requested, relativeBase, homeDir);
  if (!lexicalCandidates.length) {
    return {
      ok: false,
      rejection: {
        code: 'workspace_root_unavailable',
        message: 'Session workspace is unavailable. Use an absolute or home-rooted file path.',
      },
    };
  }

  const realWorkspaceRoot =
    workspaceRoot === null ? null : (resolveRealPathOrNull(workspaceRoot) ?? workspaceRoot);
  const allSessionRootPaths = expandBaseVariants([
    workspaceRoot,
    realWorkspaceRoot,
    ...(args.sessionRoots ?? []).map((root) => root.absolutePath),
  ]);
  const isSensitivePath = args.options?.allowArbitraryPaths
    ? null
    : createSensitivePathMatcher({
        homeDir,
        env,
        sessionRoots: allSessionRootPaths,
      });

  const notAllowed: FilePreviewPathResolution = {
    ok: false,
    rejection: {
      code: 'path_not_allowed',
      // The wording matters: `session-file-error-state.tsx` keys its dedicated
      // restricted-path presentation off "file path is restricted".
      message: RESTRICTED_PREVIEW_PATH_MESSAGE,
    },
  };

  const isCandidateSensitive = (candidate: string): boolean => {
    if (!isSensitivePath) return false;
    if (isSensitivePath(candidate)) return true;
    const ancestorResolved = resolveTargetFollowingLinks(candidate);
    return ancestorResolved !== null && isSensitivePath(ancestorResolved);
  };

  let resolutionFailure: FilePreviewIoFailure | undefined;
  const recordFailure = (failure: FilePreviewIoFailure) => {
    args.options?.onIoError?.(failure);
    if (!isMissing(failure.code)) resolutionFailure ??= failure;
  };
  let realTarget: string | null = null;
  let matchedCandidate: string | null = null;
  for (const candidate of lexicalCandidates) {
    realTarget = resolveRealPathOrNull(candidate, recordFailure);
    if (realTarget !== null) {
      matchedCandidate = candidate;
      break;
    }
  }
  if (realTarget === null) {
    const tolerantRoots = [realWorkspaceRoot, workspaceRoot].filter(
      (root, index, roots): root is string => root !== null && roots.indexOf(root) === index
    );
    const reader = args.options?.directoryReader ?? {
      exists: NODE_DIRECTORY_READER.exists,
      readNames: (directoryPath: string) => {
        try {
          return fs.readdirSync(directoryPath);
        } catch (error) {
          recordFailure({
            operation: 'readdir',
            path: directoryPath,
            code: (error as NodeJS.ErrnoException).code ?? 'UNKNOWN',
          });
          return null;
        }
      },
    };
    for (const candidate of lexicalCandidates) {
      const tolerant = resolveWorkspacePathTolerantly(candidate, tolerantRoots, reader);
      if (tolerant !== null) {
        realTarget = resolveRealPathOrNull(tolerant, recordFailure);
        if (realTarget !== null) {
          matchedCandidate = candidate;
          break;
        }
      }
    }
  }
  if (realTarget === null) {
    // Reject before exposing absence or I/O errors if ANY candidate spelling
    // targets a sensitive path, preventing an existence oracle for secrets.
    if (lexicalCandidates.some(isCandidateSensitive)) {
      return notAllowed;
    }
    if (resolutionFailure) {
      const denied = ['EACCES', 'EPERM'].includes(resolutionFailure.code);
      return {
        ok: false,
        rejection: {
          code: denied ? 'permission_denied' : 'transient_io',
          message: denied ? 'Permission denied.' : 'File could not be resolved. Try again.',
        },
      };
    }
    return { ok: false, rejection: { code: 'file_not_found', message: 'File was not found.' } };
  }

  if (
    isSensitivePath &&
    (isSensitivePath(realTarget) ||
      (matchedCandidate !== null && isSensitivePath(matchedCandidate)))
  ) {
    return notAllowed;
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realTarget);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    recordFailure({ operation: 'stat', path: realTarget, code: code ?? 'UNKNOWN' });
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: false, rejection: { code: 'file_not_found', message: 'File was not found.' } };
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return {
        ok: false,
        rejection: { code: 'permission_denied', message: 'Permission denied.' },
      };
    }
    return {
      ok: false,
      rejection: { code: 'transient_io', message: 'File could not be inspected.' },
    };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      rejection: { code: 'not_a_file', message: 'Only regular files can be previewed.' },
    };
  }

  const sessionRoots = (
    args.sessionRoots ??
    (realWorkspaceRoot ? [{ id: 'main', absolutePath: realWorkspaceRoot }] : [])
  ).flatMap((root) => {
    const absolutePath = resolveRealPathOrNull(root.absolutePath);
    return absolutePath ? [{ ...root, absolutePath }] : [];
  });
  const sessionFile = resolveSessionFilePath(sessionRoots, realTarget);
  const external = sessionFile === undefined;
  return {
    ok: true,
    resolved: {
      absolutePath: realTarget,
      reportedPath: sessionFile ? encodeSessionFilePath(sessionFile) : realTarget,
      external,
      sizeBytes: stat.size,
    },
  };
}
