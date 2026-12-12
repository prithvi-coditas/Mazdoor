import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { EventBus } from '../events/event-bus.service';
import { TaskCancelled } from '../common/types';

type Decision = { status: 'APPROVED' | 'REJECTED'; comment?: string };

/** Human gates. The Coordinator awaits a decision; nothing downstream runs until one arrives. */
@Injectable()
export class ApprovalsService {
  private waiters = new Map<string, (d: Decision | 'CANCEL') => void>();
  constructor(private prisma: PrismaService, private bus: EventBus) {}

  async request(task: { id: string; repoId: string }, kind: string, reason: string, details?: unknown) {
    const a = await this.prisma.approval.create({ data: { taskId: task.id, kind, reason, details: (details ?? undefined) as any } });
    await this.bus.emit({ taskId: task.id, repoId: task.repoId, type: 'approval.requested', level: 'warn', message: reason, data: { approvalId: a.id, kind, details } });
    return a;
  }

  /** Resolves when a human decides. Rejects with TaskCancelled if the task is cancelled meanwhile. */
  wait(approvalId: string): Promise<Decision> {
    return new Promise((resolve, reject) => {
      this.waiters.set(approvalId, (d) => (d === 'CANCEL' ? reject(new TaskCancelled()) : resolve(d)));
      // Race-proofing: a human may have decided between the approval row being created and this waiter being registered.
      // The decision is persisted, so look it up instead of waiting for a signal that already fired.
      void this.prisma.approval.findUnique({ where: { id: approvalId } }).then((a) => {
        if (a && a.status !== 'PENDING' && this.waiters.has(approvalId)) {
          this.waiters.delete(approvalId);
          if (a.decidedBy === 'system') reject(new TaskCancelled()); else resolve({ status: a.status as 'APPROVED' | 'REJECTED', comment: a.comment ?? undefined });
        }
      }, reject);
    });
  }

  async decide(approvalId: string, status: 'APPROVED' | 'REJECTED', comment?: string, decidedBy = 'user') {
    const a = await this.prisma.approval.findUniqueOrThrow({ where: { id: approvalId } });
    if (a.status !== 'PENDING') throw new Error('Approval already decided');
    const u = await this.prisma.approval.update({ where: { id: approvalId }, data: { status, comment, decidedBy, decidedAt: new Date() } });
    const task = await this.prisma.task.findUniqueOrThrow({ where: { id: a.taskId } });
    await this.bus.emit({ taskId: a.taskId, repoId: task.repoId, type: 'approval.decided', message: `${a.kind} approval ${status.toLowerCase()}${comment ? `: ${comment}` : ''}`, data: { approvalId, status } });
    const w = this.waiters.get(approvalId);
    if (w) { this.waiters.delete(approvalId); w({ status, comment }); }   // otherwise wait() will pick the persisted decision up when it registers
    return u;
  }

  /** Called on cancellation: unblock and reject pending approvals of the task. */
  async cancelPending(taskId: string) {
    const pending = await this.prisma.approval.findMany({ where: { taskId, status: 'PENDING' } });
    for (const p of pending) {
      await this.prisma.approval.update({ where: { id: p.id }, data: { status: 'REJECTED', comment: 'Task cancelled', decidedAt: new Date(), decidedBy: 'system' } });
      const w = this.waiters.get(p.id); this.waiters.delete(p.id); w?.('CANCEL');
    }
  }
}
