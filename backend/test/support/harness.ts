import { Subject } from 'rxjs';
import { PrismaService } from '../../src/database/prisma.service';
import { GitService } from '../../src/git/git.service';
import { LlmService } from '../../src/llm/llm.service';
import { loadConfig } from '../../src/config/config';
import { SemanticService } from '../../src/context-engine/semantic/semantic.service';
import { ContextStore } from '../../src/context-engine/store/context-store';
import { IndexerService } from '../../src/context-engine/indexer.service';
import { RetrievalService } from '../../src/context-engine/retrieval.service';
import { ContextSyncService } from '../../src/context-engine/sync.service';
import { BranchService } from '../../src/context-engine/branch.service';
import { GitSource } from '../../src/context-engine/git-source';
import { IndexingJobsService } from '../../src/context-engine/jobs/indexing-jobs.service';
import { EmbeddingService, createEmbeddingProvider } from '../../src/embeddings/embedding.service';
import { EmbeddingProvider } from '../../src/embeddings/embedding.types';
import { ScriptedLlm } from './scripted-llm';

/** Failure injector around the REAL embedding model (never produces vectors itself). */
export class FlakyEmbedder extends EmbeddingProvider {
  readonly name: string; readonly model: string; readonly version: string; readonly dims: number;
  failures = 0; calls = 0;
  constructor(private inner: EmbeddingProvider) { super(); this.name = inner.name; this.model = inner.model; this.version = inner.version; this.dims = inner.dims; }
  async embed(texts: string[]) { this.calls++; if (this.failures > 0) { this.failures--; throw new Error('simulated embedding provider outage'); } return this.inner.embed(texts); }
}

let sharedProvider: EmbeddingProvider | null = null;   // load the real model once per test process

export async function makeHarness(overrides: Record<string, string> = {}) {
  const cfg = loadConfig({ ...process.env, INDEX_POLL_MS: '100', INDEX_JOB_MAX_ATTEMPTS: '2', ...overrides } as any);
  const prisma = new PrismaService(); await prisma.$connect();
  const git = new GitService();
  const llmProvider = new ScriptedLlm();
  const llm = new LlmService(llmProvider, cfg);
  sharedProvider ??= createEmbeddingProvider(cfg);
  const flaky = new FlakyEmbedder(sharedProvider);
  const embeddings = new EmbeddingService(flaky, prisma, cfg);
  const store = new ContextStore(prisma);
  const semantic = new SemanticService(llm);
  const branches = new BranchService(prisma);
  const source = new GitSource(git, cfg);
  const indexer = new IndexerService(prisma, git, source, semantic, store, embeddings, branches, cfg);
  const bus: any = { stream: new Subject() };
  const mkJobs = () => new IndexingJobsService(prisma, indexer, branches, git, bus, cfg);
  const jobs = mkJobs();
  const retrieval = new RetrievalService(prisma, llm, indexer, jobs, embeddings, cfg);
  const sync = new ContextSyncService(git, branches, jobs);
  return { cfg, prisma, git, llmProvider, llm, flaky, embeddings, indexer, retrieval, sync, store, branches, jobs, mkJobs, close: () => prisma.$disconnect() };
}
