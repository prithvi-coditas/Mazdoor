import { Module } from '@nestjs/common';
import { BranchService } from './branch.service';
import { GitSource } from './git-source';
import { IndexerService } from './indexer.service';
import { IndexingJobsService } from './jobs/indexing-jobs.service';
import { RetrievalService } from './retrieval.service';
import { SemanticService } from './semantic/semantic.service';
import { ContextStore } from './store/context-store';
import { ContextSyncService } from './sync.service';

@Module({
  providers: [IndexerService, RetrievalService, ContextSyncService, SemanticService, ContextStore, BranchService, GitSource, IndexingJobsService],
  exports: [IndexerService, RetrievalService, ContextSyncService, ContextStore, BranchService, IndexingJobsService, GitSource],
})
export class ContextEngineModule {}
