/** The account's workspace list may give a person several roles, separated by commas. */
export const hasWorkspaceRole = (role: string, wanted: string) =>
  role.split(',').some((item) => item.trim() === wanted);
