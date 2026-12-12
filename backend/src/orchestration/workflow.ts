import { TaskStatus } from '@prisma/client';

export const TASK_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  QUEUED: ['RUNNING', 'CANCELLED', 'FAILED'],
  RUNNING: ['AWAITING_APPROVAL', 'AWAITING_INTERVENTION', 'COMPLETED', 'FAILED', 'CANCELLED'],
  AWAITING_APPROVAL: ['RUNNING', 'FAILED', 'CANCELLED'],
  AWAITING_INTERVENTION: ['RUNNING', 'FAILED', 'CANCELLED'],
  COMPLETED: [], FAILED: [], CANCELLED: [],
};
export const TERMINAL: TaskStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED'];
export function assertTransition(from: TaskStatus, to: TaskStatus) {
  if (from === to) return;
  if (!TASK_TRANSITIONS[from].includes(to)) throw new Error(`Invalid task transition ${from} -> ${to}`);
}
