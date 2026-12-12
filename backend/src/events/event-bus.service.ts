import { Injectable } from '@nestjs/common';
import { Subject } from 'rxjs';
import { PrismaService } from '../database/prisma.service';

export interface FactoryEvent {
  id?: number;            // persisted task events carry the DB id (used for SSE replay)
  taskId?: string;
  repoId?: string;
  type: string;           // stage.started | stage.completed | stage.failed | log | task.status | approval.requested | lock.changed | repo.updated ...
  stage?: string;
  level?: 'info' | 'warn' | 'error';
  message: string;
  data?: unknown;
  at: string;
}

@Injectable()
export class EventBus {
  readonly stream = new Subject<FactoryEvent>();
  constructor(private prisma: PrismaService) {}

  /** Persist (if it belongs to a task) then broadcast. Every UI update is a real backend event. */
  async emit(e: Omit<FactoryEvent, 'at' | 'id'>): Promise<FactoryEvent> {
    const at = new Date().toISOString();
    let id: number | undefined;
    if (e.taskId && e.repoId) {
      const row = await this.prisma.taskEvent.create({
        data: { taskId: e.taskId, repoId: e.repoId, type: e.type, stage: e.stage, level: e.level ?? 'info', message: e.message, data: (e.data ?? undefined) as any },
      });
      id = row.id;
    }
    const full = { ...e, id, at };
    this.stream.next(full);
    return full;
  }
}
