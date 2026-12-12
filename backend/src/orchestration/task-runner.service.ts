import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { EventBus } from '../events/event-bus.service';
import { Coordinator } from './coordinator.service';
import { FactoryLock } from './factory-lock.service';
import { ApprovalsService } from './approvals.service';
import { STAGES } from '../common/types';

/** Global FIFO queue over all repositories. The lock guarantees only one task runs; others wait as QUEUED. */
@Injectable()
export class TaskRunner implements OnModuleInit, OnModuleDestroy {
  private pumping = false;
  private closing = false;
  constructor(private prisma: PrismaService, private bus: EventBus, private coordinator: Coordinator, private lock: FactoryLock, private approvals: ApprovalsService) {}

  onModuleDestroy() { this.closing = true; }   // never touch the database after shutdown has begun

  async onModuleInit() { setTimeout(() => void this.pump(), 500); }

  async submit(repoId: string, requirement: string, branch?: string, extra: { kind?: string; parentTaskId?: string; sourceCommit?: string } = {}) {
    const repo = await this.prisma.repository.findUniqueOrThrow({ where: { id: repoId } });
    const stages = Object.fromEntries(STAGES.map((s) => [s, { status: 'PENDING' }]));
    const task = await this.prisma.task.create({ data: { repoId, requirement, stages, targetBranch: branch ?? null, kind: extra.kind ?? 'change', parentTaskId: extra.parentTaskId ?? null, sourceCommit: extra.sourceCommit ?? null } });
    const ahead = await this.prisma.task.count({ where: { status: { in: ['QUEUED', 'RUNNING', 'AWAITING_APPROVAL', 'AWAITING_INTERVENTION'] }, id: { not: task.id } } });
    await this.bus.emit({ taskId: task.id, repoId, type: 'task.created', message: ahead ? `Task queued (${ahead} ahead; factory processes one repository at a time)` : 'Task created', data: { requirement, repo: repo.name } });
    void this.pump();
    return task;
  }

  /** One queued sync task per target branch, applying the parent's commit. Each runs through the normal lock/queue and safety gates. */
  async propagate(parentId: string, targets: string[]) {
    const parent = await this.prisma.task.findUniqueOrThrow({ where: { id: parentId } });
    if (parent.kind !== 'change') throw new Error('Only a change task can be applied to other branches');
    if (!parent.commitSha) throw new Error('Invalid: the source task has no commit to apply');
    const repo = await this.prisma.repository.findUniqueOrThrow({ where: { id: parent.repoId } });
    const source = parent.targetBranch ?? repo.defaultBranch;
    const clean = [...new Set(targets.map((t) => t.trim()).filter(Boolean))].filter((t) => t !== source && t !== parent.workBranch);
    if (!clean.length) throw new Error('Provide at least one target branch (other than the source)');
    const made = [];
    for (const t of clean) made.push(await this.submit(parent.repoId, `Apply "${parent.requirement.replace(/\s+/g, ' ').slice(0, 90)}" (${parent.commitSha.slice(0, 8)}) to ${t}`, t, { kind: 'propagate', parentTaskId: parent.id, sourceCommit: parent.commitSha }));
    return made;
  }

  async cancel(taskId: string) {
    const t = await this.prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(t.status)) throw new Error(`Task already ${t.status}`);
    if (t.status === 'QUEUED') { await this.prisma.task.update({ where: { id: taskId }, data: { status: 'CANCELLED', endedAt: new Date(), cancelRequested: true, error: 'Cancelled while queued' } }); await this.bus.emit({ taskId, repoId: t.repoId, type: 'task.status', message: 'Task CANCELLED', data: { status: 'CANCELLED' } }); return; }
    await this.coordinator.cancel(taskId);
  }

  /** Starts the oldest queued task if the lock is free. Re-invoked whenever a task ends. */
  async pump() {
    if (this.pumping || this.closing) return; this.pumping = true;
    try {
      for (;;) {
        const next = await this.prisma.task.findFirst({ where: { status: 'QUEUED' }, orderBy: { createdAt: 'asc' } });
        if (!next) return;
        const held = await this.lock.current();
        if (held?.taskId) return;
        // fire and forget: execute() acquires the lock, runs, releases, and then we pump again
        void this.coordinator.execute(next.id).then((acquired) => { if (acquired) void this.pump(); }).catch(async (e) => { await this.prisma.task.update({ where: { id: next.id }, data: { status: 'FAILED', error: String(e?.message ?? e), endedAt: new Date() } }).catch(() => undefined); void this.pump(); });
        return;   // one at a time; the completion callback pumps again
      }
    } catch (e) { if (!this.closing) console.error('task runner pump', e); }
    finally { this.pumping = false; }
  }
}
