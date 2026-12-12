export const STAGES = [
  'repo_sync', 'researcher', 'requirements', 'planner', 'impact',
  'coder', 'tester', 'reviewer', 'publisher', 'context_sync',
] as const;
export type Stage = (typeof STAGES)[number];

export const STAGE_LABELS: Record<Stage, string> = {
  repo_sync: 'Repository Sync', researcher: 'Researcher', requirements: 'Requirements', planner: 'Planner',
  impact: 'Impact & Risk Analysis', coder: 'Coder', tester: 'Tester', reviewer: 'Reviewer',
  publisher: 'Publisher', context_sync: 'Context Synchronisation',
};

export type StageStatus = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'AWAITING_APPROVAL' | 'SKIPPED';

/** Thrown by agents/coordinator when the factory needs a human before it can continue. */
export class InterventionRequired extends Error {
  constructor(public reason: string, public details?: unknown) { super(reason); }
}
export class TaskCancelled extends Error { constructor() { super('Task cancelled'); } }
