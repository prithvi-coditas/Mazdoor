import { Injectable } from '@nestjs/common';
import { Prisma, TaskStatus } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { EventBus } from '../events/event-bus.service';
import { StageStatus } from '../common/types';
import { TERMINAL, assertTransition } from './workflow';

/** The only writer of task/stage state. Validates transitions and broadcasts each change. */
@Injectable()
export class TaskState {
  constructor(private prisma: PrismaService, private bus: EventBus) {}

  async setStatus(taskId: string, to: TaskStatus, extra: Prisma.TaskUpdateInput = {}) {
    const t = await this.prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    assertTransition(t.status, to);
    const data: Prisma.TaskUpdateInput = { status: to, ...extra };
    if (to === 'RUNNING' && !t.startedAt) data.startedAt = new Date();
    if (TERMINAL.includes(to)) data.endedAt = new Date();
    const u = await this.prisma.task.update({ where: { id: taskId }, data });
    await this.bus.emit({ taskId, repoId: t.repoId, type: 'task.status', message: `Task ${to}`, level: to === 'FAILED' ? 'error' : 'info', data: { status: to, error: u.error } });
    return u;
  }

  async setStage(taskId: string, stage: string, status: StageStatus, message?: string, data?: unknown) {
    const t = await this.prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    const stages = { ...(t.stages as Record<string, any>) };
    const prev = stages[stage] ?? {};
    stages[stage] = { ...prev, status, ...(status === 'RUNNING' ? { startedAt: new Date().toISOString(), endedAt: undefined } : {}), ...(['COMPLETED', 'FAILED', 'SKIPPED'].includes(status) ? { endedAt: new Date().toISOString() } : {}), ...(message ? { message } : {}) };
    await this.prisma.task.update({ where: { id: taskId }, data: { stages, currentStage: stage } });
    const type = status === 'RUNNING' ? 'stage.started' : status === 'COMPLETED' ? 'stage.completed' : status === 'FAILED' ? 'stage.failed' : status === 'AWAITING_APPROVAL' ? 'stage.awaiting_approval' : 'stage.skipped';
    await this.bus.emit({ taskId, repoId: t.repoId, type, stage, message: message ?? `${stage} ${status.toLowerCase()}`, level: status === 'FAILED' ? 'error' : 'info', data });
  }

  async log(taskId: string, repoId: string, stage: string | undefined, message: string, level: 'info' | 'warn' | 'error' = 'info', data?: unknown) {
    await this.bus.emit({ taskId, repoId, stage, type: 'log', level, message, data });
  }
}
