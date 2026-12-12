export type StageStatus = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'AWAITING_APPROVAL' | 'SKIPPED';
export const STAGES: Array<{ id: string; label: string }> = [
  { id: 'repo_sync', label: 'Repository Sync' }, { id: 'researcher', label: 'Researcher' }, { id: 'requirements', label: 'Requirements' },
  { id: 'planner', label: 'Planner' }, { id: 'impact', label: 'Impact & Risk' }, { id: 'coder', label: 'Coder' }, { id: 'tester', label: 'Tester' },
  { id: 'reviewer', label: 'Reviewer' }, { id: 'publisher', label: 'Publisher' }, { id: 'context_sync', label: 'Context Sync' },
];
export type Approval = { id: string; taskId: string; kind: string; reason: string; details?: any; status: 'PENDING' | 'APPROVED' | 'REJECTED'; comment?: string | null; createdAt: string };
export type Task = {
  id: string; repoId: string; requirement: string; status: 'QUEUED' | 'RUNNING' | 'AWAITING_APPROVAL' | 'AWAITING_INTERVENTION' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  currentStage: string | null; stages: Record<string, { status: StageStatus; message?: string; startedAt?: string; endedAt?: string }>;
  kind?: string; parentTaskId?: string | null; workBranch?: string | null; targetBranch?: string | null;
  retryCount: number; commitSha: string | null; error: string | null; createdAt: string; startedAt: string | null; endedAt: string | null;
  approvals?: Approval[]; report?: { data: any } | null;
};
export type Repo = {
  id: string; name: string; localPath: string; remoteUrl: string | null; defaultBranch: string; activeBranch: string; latestIndexedSha: string | null; registeredAt: string;
  processing: { taskId: string; status: string; stage: string | null } | null; queued: number;
  status: { state: string; head: string | null; dirtyFiles: string[]; indexState: string };
};
export type FEvent = { id?: number; taskId?: string; repoId?: string; type: string; stage?: string | null; level?: string; message: string; data?: any; at?: string; createdAt?: string };
export type AgentRun = { id: string; agent: string; attempt: number; status: string; output: any; error: string | null; tokensIn: number; tokensOut: number; llmCalls: number; startedAt: string; endedAt: string | null };
export type FactoryState = { lock: { held: boolean; since: string | null }; running: { id: string; repoId: string; status: string; currentStage: string | null; requirement: string } | null; queue: Array<{ id: string; repoId: string; requirement: string }> };
