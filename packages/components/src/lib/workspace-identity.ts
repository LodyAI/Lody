import lodyLogo from '@/assets/lody-icon.png';

/**
 * Resolve the product-level workspace identity without changing the generic
 * WorkspaceAvatar fallback used by cloud organizations. A platform without
 * multi-workspace support has one implicit Lody workspace, so any stale or
 * synthetic organization logo must not leak into that nameplate.
 */
export function resolveWorkspaceIdentityLogo(
  organizationLogo: string | null | undefined,
  multiWorkspaceAvailable: boolean
): string | null {
  return multiWorkspaceAvailable ? (organizationLogo ?? null) : lodyLogo;
}

/* The same recipe as `MobileInitialLetterAvatar`, so a workspace is one color everywhere. */
function stringToHue(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 360;
}

/** What stands in for a workspace without a logo. `null` when it has no name either. */
export function workspaceLetterTile(
  name: string
): { readonly letter: string; readonly background: string; readonly color: string } | null {
  /* The first grapheme, which may be a Chinese character or an emoji. */
  const first = Array.from(name.trim())[0];
  if (!first) return null;
  return {
    letter: first.toUpperCase(),
    background: `hsl(${stringToHue(name)} 62% 52%)`,
    color: 'hsl(0 0% 100%)',
  };
}
