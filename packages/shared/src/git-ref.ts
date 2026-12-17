/**
 * A Git ref as people read it: strip the `refs/heads/` or `refs/remotes/`
 * namespace while keeping the remote name (`origin/main`).
 */
export function formatGitRefLabel(ref: string): string {
  return ref.trim().replace(/^refs\/(?:heads|remotes)\//, '');
}
