export const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`${API}${path}`, { ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) }, cache: 'no-store' });
  const text = await r.text(); const body = text ? JSON.parse(text) : null;
  if (!r.ok) throw new Error(body?.message ?? `HTTP ${r.status}`);
  return body as T;
}
export const api = {
  health: () => req<{ agentMode: boolean }>('/api/health'),
  pickFolder: () => req<{ path: string | null }>('/api/system/pick-folder', { method: 'POST' }),
  repos: () => req<any[]>('/api/repositories'),
  registerRepo: (b: { name?: string; localPath?: string; remoteUrl?: string; branch?: string }) => req<any>('/api/repositories', { method: 'POST', body: JSON.stringify(b) }),
  tasks: (repoId: string) => req<any[]>(`/api/repositories/${repoId}/tasks`),
  task: (id: string) => req<any>(`/api/tasks/${id}`),
  runs: (id: string) => req<any[]>(`/api/tasks/${id}/runs`),
  events: (id: string) => req<any[]>(`/api/tasks/${id}/events`),
  submit: (repoId: string, requirement: string, branch?: string) => req<any>(`/api/repositories/${repoId}/tasks`, { method: 'POST', body: JSON.stringify({ requirement, ...(branch ? { branch } : {}) }) }),
  branches: (repoId: string) => req<{ default: string; branches: string[] }>(`/api/repositories/${repoId}/branches`),
  propagate: (taskId: string, targets: string[]) => req<any[]>(`/api/tasks/${taskId}/propagate`, { method: 'POST', body: JSON.stringify({ targets }) }),
  removeRepo: (id: string) => req<any>(`/api/repositories/${id}`, { method: 'DELETE' }),
  cancel: (id: string) => req<any>(`/api/tasks/${id}/cancel`, { method: 'POST' }),
  decide: (approvalId: string, decision: 'APPROVED' | 'REJECTED', comment?: string) => req<any>(`/api/approvals/${approvalId}/decide`, { method: 'POST', body: JSON.stringify({ decision, comment }) }),
  factory: () => req<any>('/api/factory/state'),
  context: (repoId: string, branch?: string) => req<any>(`/api/repositories/${repoId}/context${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`),
  metrics: (repoId?: string) => req<any>(`/api/metrics${repoId ? `?repoId=${repoId}` : ''}`),
};
