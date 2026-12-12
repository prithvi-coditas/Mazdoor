import { Injectable, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { EventBus } from '../events/event-bus.service';

/**
 * Global execution lock: one row in `factory_lock`, acquired by an atomic conditional UPDATE
 * (`WHERE taskId IS NULL`), so two tasks can never both hold it, even across processes.
 */
@Injectable()
export class FactoryLock implements OnModuleInit {
  constructor(private prisma: PrismaService, private bus: EventBus) {}

  async onModuleInit() {
    await this.prisma.factoryLock.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
    // Tools that boot the app only to reuse its services (scripts/prepare-repo.ts) must NEVER touch a live factory's running task.
    if (process.env.FACTORY_SKIP_RECOVERY === 'true') return;
    // Crash recovery: a lock held by a task that is not actually executing in this fresh process must not block the factory forever.
    const lock = await this.prisma.factoryLock.findUnique({ where: { id: 1 } });
    if (lock?.taskId) {
      await this.prisma.task.updateMany({ where: { id: lock.taskId, status: { in: ['RUNNING', 'AWAITING_APPROVAL', 'AWAITING_INTERVENTION'] } }, data: { status: 'FAILED', error: 'Interrupted by backend restart', endedAt: new Date() } });
      await this.prisma.factoryLock.update({ where: { id: 1 }, data: { taskId: null, repoId: null, acquiredAt: null } });
    }
    await this.prisma.task.updateMany({ where: { status: { in: ['RUNNING', 'AWAITING_APPROVAL', 'AWAITING_INTERVENTION'] } }, data: { status: 'FAILED', error: 'Interrupted by backend restart', endedAt: new Date() } });
  }

  async tryAcquire(taskId: string, repoId: string): Promise<boolean> {
    const r = await this.prisma.factoryLock.updateMany({ where: { id: 1, taskId: null }, data: { taskId, repoId, acquiredAt: new Date() } });
    if (r.count === 1) await this.bus.emit({ type: 'lock.changed', taskId, repoId, message: 'Factory lock acquired', data: { held: true, taskId, repoId } });
    return r.count === 1;
  }
  /** Only the holder can release. */
  async release(taskId: string): Promise<void> {
    const r = await this.prisma.factoryLock.updateMany({ where: { id: 1, taskId }, data: { taskId: null, repoId: null, acquiredAt: null } });
    if (r.count === 1) await this.bus.emit({ type: 'lock.changed', message: 'Factory lock released', data: { held: false } });
  }
  current() { return this.prisma.factoryLock.findUnique({ where: { id: 1 } }); }
}
