import { Injectable } from '@nestjs/common';
import { Repository } from '@prisma/client';
import { GitService } from '../git/git.service';
import { BranchService } from './branch.service';
import { IndexingJobsService } from './jobs/indexing-jobs.service';
import { exclusionReason } from './scanner/scanner';
import { ProgressFn } from './context.types';

export interface SyncOutcome {
  status: 'VERIFIED' | 'FAILED'; snapshotId: string | null; commitSha: string; attempts: number; filesChanged: number; filesDeleted: number;
  regenerated: string[]; created: string[]; reused: string[]; change: { direct: string[]; structural: string[]; semanticOnly: string[] }; llmCalls: number;
  failed: Array<{ path: string; error: string }>; mode: 'incremental' | 'reconcile'; jobId: string;
  chunks: { added: number; modified: number; unchanged: number; deleted: number; renamed: number }; embeddings: { computed: number; reused: number };
}

@Injectable()
export class ContextSyncService {
  constructor(private git: GitService, private branches: BranchService, private jobs: IndexingJobsService) {}

  /**
   * Publisher-triggered: inspects the actual pushed diff and enqueues ONE durable indexing job. The commit counts as indexed only
   * when the job succeeds (atomic snapshot activation). If the branch index was not at the base commit, falls back to hash reconciliation.
   */
  async syncAfterPublish(repo: Repository, branchName: string, baseSha: string, newSha: string, progress: ProgressFn = () => {}, taskId?: string): Promise<SyncOutcome> {
    const branch = await this.branches.ensure(repo.id, branchName);
    const incremental = branch.lastIndexedSha === baseSha;
    let job;
    if (incremental) {
      const raw = await this.git.changedFiles(repo.localPath, baseSha, newSha);
      const changes = raw.filter((c) => (c.status === 'D' ? !exclusionReason(c.path) : c.status === 'R' ? !exclusionReason(c.path) || !exclusionReason(c.oldPath!) : !exclusionReason(c.path)));
      await progress(`Git diff ${baseSha.slice(0, 8)}..${newSha.slice(0, 8)} on ${branchName}: ${raw.filter((c) => c.status === 'A').length} added, ${raw.filter((c) => c.status === 'M').length} modified, ${raw.filter((c) => c.status === 'R').length} renamed, ${raw.filter((c) => c.status === 'D').length} deleted`);
      job = await this.jobs.run({ repoId: repo.id, branchId: branch.id, kind: 'push_sync', commitSha: newSha, baseSha, payload: { changes }, taskId }, progress);
    } else {
      await progress(`Branch index is at ${branch.lastIndexedSha?.slice(0, 8) ?? 'none'}, not ${baseSha.slice(0, 8)}; reconciling by hash instead of diff`);
      job = await this.jobs.run({ repoId: repo.id, branchId: branch.id, kind: 'reconcile', commitSha: newSha, taskId }, progress);
    }
    const s: any = job.stats ?? {};
    const ok = job.status === 'SUCCEEDED';
    return {
      status: ok ? 'VERIFIED' : 'FAILED', snapshotId: ok ? (await this.branches.get(branch.id)).activeSnapshotId : null, commitSha: newSha, attempts: job.attempts, filesChanged: s.filesStructured ?? 0, filesDeleted: s.filesDeleted ?? 0,
      regenerated: s.change?.direct ?? [], created: [], reused: [], change: s.change ?? { direct: [], structural: [], semanticOnly: [] }, llmCalls: s.llmCalls ?? 0,
      failed: ok ? [] : [{ path: '(job)', error: job.error ?? 'indexing failed' }], mode: incremental ? 'incremental' : 'reconcile', jobId: job.id,
      chunks: { added: s.chunksAdded ?? 0, modified: s.chunksModified ?? 0, unchanged: s.chunksUnchanged ?? 0, deleted: s.chunksDeleted ?? 0, renamed: s.chunksRenamed ?? 0 }, embeddings: { computed: s.embeddingsComputed ?? 0, reused: s.embeddingsReused ?? 0 },
    };
  }
}
