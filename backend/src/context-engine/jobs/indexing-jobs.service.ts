import { randomUUID } from 'crypto';
import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { IndexingJob, Prisma, Repository } from '@prisma/client';
import { AppConfig, CONFIG } from '../../config/config';
import { PrismaService } from '../../database/prisma.service';
import { GitService } from '../../git/git.service';
import { EventBus } from '../../events/event-bus.service';
import { sha256 } from '../../common/hash';
import { newUsage, usageStore } from '../../llm/llm.types';
import { BranchService } from '../branch.service';
import { IndexerService, newStats } from '../indexer.service';
import { ProgressFn } from '../context.types';

export type JobKind = 'reconcile' | 'ensure_chunks' | 'push_sync';
export interface EnqueueInput { repoId: string; branchId: string; kind: JobKind; commitSha: string; baseSha?: string; payload?: Record<string, any>; taskId?: string }

/**
 * Durable indexing queue backed by Postgres.
 *  - idempotent: `dedupeKey` (kind + branch + commit + payload) means duplicate requests share one job;
 *  - safe under concurrency: jobs are claimed with `FOR UPDATE SKIP LOCKED` and held by a renewable lease;
 *  - restart-safe: jobs whose lease expired (crashed worker) go back to PENDING; retries use exponential backoff.
 */
@Injectable()
export class IndexingJobsService implements OnModuleInit, OnModuleDestroy {
  readonly workerId = `w-${randomUUID().slice(0, 8)}`;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private listeners = new Map<string, Array<() => void>>();
  constructor(private prisma: PrismaService, private indexer: IndexerService, private branches: BranchService, private git: GitService, private bus: EventBus, @Inject(CONFIG) private cfg: AppConfig) {}

  async onModuleInit() {
    await this.recover();
    this.timer = setInterval(() => void this.tick(), this.cfg.INDEX_POLL_MS);
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  // ------------------------------------------------------------------ enqueue / wait
  async enqueue(i: EnqueueInput): Promise<IndexingJob> {
    const payload = { ...(i.payload ?? {}) } as Record<string, any>;
    const key = sha256(JSON.stringify([i.kind, i.branchId, i.commitSha, i.baseSha ?? '', payload.paths ? [...payload.paths].sort() : '', payload.changes ? payload.changes.map((c: any) => `${c.status}:${c.oldPath ?? ''}:${c.path}`).sort() : '']));
    const existing = await this.prisma.indexingJob.findUnique({ where: { dedupeKey: key } });
    if (existing) {
      // a finished-and-failed identical request may be retried; anything else is reused as-is (idempotent)
      if (existing.status === 'FAILED') return this.prisma.indexingJob.update({ where: { id: existing.id }, data: { status: 'PENDING', attempts: 0, error: null, runAfter: new Date(), lockedBy: null, lockExpiresAt: null, finishedAt: null } });
      return existing;
    }
    try {
      const job = await this.prisma.indexingJob.create({ data: { repoId: i.repoId, branchId: i.branchId, kind: i.kind, commitSha: i.commitSha, baseSha: i.baseSha, payload: { ...payload, taskId: i.taskId } as any, dedupeKey: key, maxAttempts: this.cfg.INDEX_JOB_MAX_ATTEMPTS } });
      await this.event(job.id, 'enqueued', `${i.kind} @ ${i.commitSha.slice(0, 8)}`);
      return job;
    } catch (e: any) {
      if (e?.code === 'P2002') return this.prisma.indexingJob.findUniqueOrThrow({ where: { dedupeKey: key } });   // lost a race: same job already exists
      throw e;
    }
  }

  /** Waits for a terminal state. Retries/backoff are handled by the worker; this only observes. */
  async waitFor(jobId: string, timeoutMs = 20 * 60_000): Promise<IndexingJob> {
    void this.tick();
    const end = Date.now() + timeoutMs;
    for (;;) {
      const j = await this.prisma.indexingJob.findUniqueOrThrow({ where: { id: jobId } });
      if (j.status === 'SUCCEEDED' || j.status === 'FAILED') return j;
      if (Date.now() > end) throw new Error(`Indexing job ${jobId} did not finish in time`);
      await new Promise<void>((r) => { const t = setTimeout(r, Math.min(300, this.cfg.INDEX_POLL_MS)); t.unref?.(); });
      void this.tick();
    }
  }
  async run(i: EnqueueInput, progress?: ProgressFn): Promise<IndexingJob> {
    const j = await this.enqueue(i);
    const done = await this.waitFor(j.id);
    if (progress) { const ev = await this.prisma.indexingEvent.findMany({ where: { jobId: j.id, type: 'progress' }, orderBy: { id: 'asc' } }); for (const e of ev) await progress(e.message); }
    return done;
  }

  // ------------------------------------------------------------------ worker
  /** Resets jobs whose worker died (expired lease). Called at boot and on every tick. */
  async recover() {
    const r = await this.prisma.indexingJob.updateMany({ where: { status: 'RUNNING', lockExpiresAt: { lt: new Date() } }, data: { status: 'PENDING', lockedBy: null, lockExpiresAt: null, error: 'worker lease expired; recovered' } });
    return r.count;
  }

  private async claim(): Promise<IndexingJob | null> {
    const lease = new Date(Date.now() + this.cfg.INDEX_LEASE_MS);
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE indexing_jobs SET status = 'RUNNING', "lockedBy" = ${this.workerId}, "lockExpiresAt" = ${lease}, attempts = attempts + 1, "startedAt" = COALESCE("startedAt", NOW())
      WHERE id = (SELECT id FROM indexing_jobs WHERE status = 'PENDING' AND "runAfter" <= NOW() ORDER BY "createdAt" FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING id`;
    return rows[0] ? this.prisma.indexingJob.findUnique({ where: { id: rows[0].id } }) : null;
  }

  async tick() {
    if (this.busy) return; this.busy = true;
    try { await this.recover(); for (let j = await this.claim(); j; j = await this.claim()) await this.process(j); }
    catch (e) { console.error('indexing worker', e); }
    finally { this.busy = false; }
  }

  private async event(jobId: string, type: string, message: string, data?: unknown) { await this.prisma.indexingEvent.create({ data: { jobId, type, message, data: (data ?? undefined) as any } }).catch(() => undefined); }

  private async process(job: IndexingJob) {
    const hb = setInterval(() => void this.prisma.indexingJob.updateMany({ where: { id: job.id, lockedBy: this.workerId }, data: { lockExpiresAt: new Date(Date.now() + this.cfg.INDEX_LEASE_MS) } }), Math.max(1000, this.cfg.INDEX_LEASE_MS / 3));
    const usage = newUsage(); const stats = newStats(); const t0 = Date.now();
    const progress: ProgressFn = async (m) => { await this.event(job.id, 'progress', m); };
    try {
      const repo = await this.prisma.repository.findUniqueOrThrow({ where: { id: job.repoId } });
      const branch = await this.branches.get(job.branchId);
      await this.event(job.id, 'started', `attempt ${job.attempts}/${job.maxAttempts}`);
      await usageStore.run(usage, async () => {
        const ctx = { progress, stats };
        const p = job.payload as any;
        if (job.kind === 'reconcile') await this.indexer.reconcileInventory(repo, branch, job.commitSha, ctx);
        else if (job.kind === 'ensure_chunks') {
          if (!(await this.git.commitExists(repo.localPath, job.commitSha))) throw new Error(`commit ${job.commitSha} is not available locally`);
          const cov = await this.indexer.coverage(repo, branch, job.commitSha, p.paths);
          stats.filesReusedFresh += cov.fresh.length;
          await this.indexer.indexFiles(repo, branch, job.commitSha, cov.needs, ctx);
        } else if (job.kind === 'push_sync') await this.indexer.pushSync(repo, branch, job.baseSha!, job.commitSha, p.changes, ctx);
        else throw new Error(`unknown job kind ${job.kind}`);
      });
      const final = { ...stats, tokensIn: usage.inputTokens, tokensOut: usage.outputTokens, ms: Date.now() - t0 };
      await this.prisma.indexingJob.update({ where: { id: job.id }, data: { status: 'SUCCEEDED', finishedAt: new Date(), lockedBy: null, lockExpiresAt: null, error: null, stats: final as any } });
      await this.event(job.id, 'succeeded', `ok in ${final.ms}ms`, { llmCalls: stats.llmCalls, embeddingsComputed: stats.embeddingsComputed, embeddingsReused: stats.embeddingsReused });
      this.bus.stream.next({ type: 'index.job', message: `Indexing job ${job.kind} succeeded`, at: new Date().toISOString(), data: { jobId: job.id } });
    } catch (e: any) {
      const exhausted = job.attempts >= job.maxAttempts;
      const backoff = Math.min(30_000, 1000 * 2 ** job.attempts);
      await this.prisma.indexingJob.update({ where: { id: job.id }, data: exhausted
        ? { status: 'FAILED', finishedAt: new Date(), lockedBy: null, lockExpiresAt: null, error: e.message.slice(0, 1000), stats: { ...stats, tokensIn: usage.inputTokens, tokensOut: usage.outputTokens, ms: Date.now() - t0 } as any }
        : { status: 'PENDING', runAfter: new Date(Date.now() + backoff), lockedBy: null, lockExpiresAt: null, error: e.message.slice(0, 1000), stats: { ...stats, tokensIn: usage.inputTokens, tokensOut: usage.outputTokens, ms: Date.now() - t0 } as any } });
      await this.event(job.id, exhausted ? 'failed' : 'retry', e.message.slice(0, 300));
    } finally { clearInterval(hb); }
  }

  // ------------------------------------------------------------------ convenience used by Researcher / Coordinator
  async stats(jobIds: string[]) { return this.prisma.indexingJob.findMany({ where: { id: { in: jobIds } } }); }
}
