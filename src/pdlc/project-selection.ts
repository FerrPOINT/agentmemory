type Project = { id: string; key: string };

const storageKey = (accountId: string) => `agentmemory:last-project:${accountId}`;

export function initialProjectId(accountId: string, projects: readonly Project[], params: URLSearchParams): string | null {
  const projectId = params.get("project");
  const projectKey = params.get("project_key");
  if (projectId) return projects.find(project => project.id === projectId)?.id ?? null;
  if (projectKey) return projects.find(project => project.key === projectKey)?.id ?? null;
  if (params.has("project") || params.has("project_key") || params.has("task")) return null;
  try {
    const saved = localStorage.getItem(storageKey(accountId));
    return projects.find(project => project.id === saved)?.id ?? null;
  } catch {
    return null;
  }
}

export function rememberProject(accountId: string, projectId: string): void {
  try {
    localStorage.setItem(storageKey(accountId), projectId);
  } catch {
    // The current selection still works when browser storage is unavailable.
  }
}
