import { Injectable } from '@nestjs/common';
import { Repository } from '@prisma/client';
import { BranchService } from '../context-engine/branch.service';
import { IndexingJobsService } from '../context-engine/jobs/indexing-jobs.service';
import { RetrievalService, ContextPackage } from '../context-engine/retrieval.service';
import { ProgressFn } from '../context-engine/context.types';

export interface LightResearchOutput { mode: 'light'; hints: Array<{ path: string; score: number; symbols: string[]; why: string[] }>; bootstrap: ResearchOutput['bootstrap'] }
export interface ResearchOutput { package: ContextPackage; bootstrap: null | { kind: 'bootstrap' | 'reconcile'; status: string; files: number; llmCalls: number; semanticCovered: number; semanticMissing: number } }

/**
 * Lazy by design: guarantees only the cheap structural inventory for the branch head, then retrieves hybrid, bounded context.
 * Semantic context, chunks and embeddings are built on demand for the code this requirement touches.
 */
@Injectable()
export class ResearcherAgent {
  constructor(private jobs: IndexingJobsService, private retrieval: RetrievalService, private branches: BranchService) {}

  async run(input: { repo: Repository; branchName: string; sha: string; requirement: string; taskId?: string }, progress: ProgressFn): Promise<ResearchOutput> {
    const { repo, sha, requirement } = input;
    let branch = await this.branches.ensure(repo.id, input.branchName);
    let bootstrap: ResearchOutput['bootstrap'] = null;
    if (branch.lastIndexedSha !== sha) {
      const first = !branch.lastIndexedSha;
      await progress(first ? `No inventory for branch ${branch.name}: building lightweight file/symbol inventory (no embeddings)` : `Inventory is at ${branch.lastIndexedSha!.slice(0, 8)} but ${branch.name} is at ${sha.slice(0, 8)}: reconciling by content hash (external changes)`);
      const job = await this.jobs.run({ repoId: repo.id, branchId: branch.id, kind: 'reconcile', commitSha: sha, taskId: input.taskId }, progress);
      const st: any = job.stats ?? {};
      bootstrap = { kind: first ? 'bootstrap' : 'reconcile', status: job.status, files: st.filesStructured ?? 0, llmCalls: st.llmCalls ?? 0, semanticCovered: 0, semanticMissing: 0 };
      if (job.status !== 'SUCCEEDED') await progress(`Inventory job ended ${job.status}: ${job.error}. Files that could not be indexed are excluded from context.`);
      branch = await this.branches.get(branch.id);
    } else await progress(`Inventory already verified at ${sha.slice(0, 8)} on ${branch.name}`);
    const pkg = await this.retrieval.retrieve(repo, branch, requirement, sha, { taskId: input.taskId, progress });
    return { package: pkg, bootstrap };
  }

  /** Agent mode: structural inventory only (free, deterministic) + ranked hints. No model call, no chunks, no embeddings of code. */
  async runLight(input: { repo: Repository; branchName: string; sha: string; requirement: string; taskId?: string }, progress: ProgressFn): Promise<LightResearchOutput> {
    let branch = await this.branches.ensure(input.repo.id, input.branchName);
    let bootstrap: ResearchOutput['bootstrap'] = null;
    if (branch.lastIndexedSha !== input.sha) {
      const first = !branch.lastIndexedSha;
      await progress(first ? `Building the structural inventory for ${branch.name} (files, symbols, graph — no model, no embeddings)` : `Inventory is at ${branch.lastIndexedSha!.slice(0, 8)}, branch is at ${input.sha.slice(0, 8)}: reconciling by content hash`);
      const job = await this.jobs.run({ repoId: input.repo.id, branchId: branch.id, kind: 'reconcile', commitSha: input.sha, taskId: input.taskId }, progress);
      const st: any = job.stats ?? {};
      bootstrap = { kind: first ? 'bootstrap' : 'reconcile', status: job.status, files: st.filesStructured ?? 0, llmCalls: 0, semanticCovered: 0, semanticMissing: 0 };
      if (job.status !== 'SUCCEEDED') await progress(`Inventory job ended ${job.status}: ${job.error}. The agent will explore the code itself.`);
      branch = await this.branches.get(branch.id);
    } else await progress(`Inventory already verified at ${input.sha.slice(0, 8)}`);
    const hints = await this.retrieval.hints(branch, input.requirement);
    await progress(hints.length ? `Likely starting points: ${hints.slice(0, 5).map((h) => h.path).join(', ')}` : 'No obvious starting points; the agent will search the code itself');
    return { mode: 'light', hints, bootstrap };
  }
}
