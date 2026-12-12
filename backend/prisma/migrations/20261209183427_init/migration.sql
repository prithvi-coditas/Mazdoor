-- CreateEnum
CREATE TYPE "Freshness" AS ENUM ('FRESH', 'STALE', 'FAILED');

-- CreateEnum
CREATE TYPE "SnapshotStatus" AS ENUM ('BUILDING', 'VERIFIED', 'FAILED');

-- CreateEnum
CREATE TYPE "TaskStatus" AS ENUM ('QUEUED', 'RUNNING', 'AWAITING_APPROVAL', 'AWAITING_INTERVENTION', 'COMPLETED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "StageStatus" AS ENUM ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'AWAITING_APPROVAL', 'SKIPPED');

-- CreateEnum
CREATE TYPE "ApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "ContextScope" AS ENUM ('FILE', 'SYMBOL', 'REPO');

-- CreateTable
CREATE TABLE "repositories" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "localPath" TEXT NOT NULL,
    "remoteUrl" TEXT,
    "defaultBranch" TEXT NOT NULL,
    "activeBranch" TEXT NOT NULL,
    "latestIndexedSha" TEXT,
    "registeredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "repositories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repository_snapshots" (
    "id" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "commitSha" TEXT NOT NULL,
    "status" "SnapshotStatus" NOT NULL DEFAULT 'BUILDING',
    "kind" TEXT NOT NULL,
    "fileCount" INTEGER NOT NULL DEFAULT 0,
    "stats" JSONB,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "repository_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "files" (
    "id" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "language" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "imports" JSONB NOT NULL DEFAULT '[]',
    "exports" JSONB NOT NULL DEFAULT '[]',
    "exportsHash" TEXT,
    "indexedCommitSha" TEXT,
    "structuralVersion" INTEGER NOT NULL DEFAULT 1,
    "freshness" "Freshness" NOT NULL DEFAULT 'FRESH',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "lastError" TEXT,
    "lastIndexedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "symbols" (
    "id" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "qualifiedName" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "signature" TEXT NOT NULL,
    "params" JSONB NOT NULL DEFAULT '[]',
    "returnType" TEXT,
    "startLine" INTEGER NOT NULL,
    "endLine" INTEGER NOT NULL,
    "exported" BOOLEAN NOT NULL DEFAULT false,
    "parentName" TEXT,
    "signatureHash" TEXT NOT NULL,
    "bodyHash" TEXT NOT NULL,
    "decorators" JSONB NOT NULL DEFAULT '[]',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "lastIndexedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "symbols_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "context_entries" (
    "id" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "scope" "ContextScope" NOT NULL,
    "fileId" TEXT,
    "symbolId" TEXT,
    "contextType" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "commitSha" TEXT NOT NULL,
    "generationVersion" INTEGER NOT NULL,
    "data" JSONB NOT NULL,
    "stale" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastIndexedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "context_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dependencies" (
    "id" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "fromFileId" TEXT NOT NULL,
    "fromSymbolId" TEXT,
    "toFileId" TEXT,
    "toSymbolId" TEXT,
    "toExternal" TEXT,
    "kind" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'ast',
    "detail" TEXT,

    CONSTRAINT "dependencies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tasks" (
    "id" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "requirement" TEXT NOT NULL,
    "status" "TaskStatus" NOT NULL DEFAULT 'QUEUED',
    "currentStage" TEXT,
    "stages" JSONB NOT NULL DEFAULT '{}',
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "branch" TEXT,
    "worktreePath" TEXT,
    "baseSha" TEXT,
    "commitSha" TEXT,
    "error" TEXT,
    "cancelRequested" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "task_events" (
    "id" SERIAL NOT NULL,
    "taskId" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "stage" TEXT,
    "level" TEXT NOT NULL DEFAULT 'info',
    "message" TEXT NOT NULL,
    "data" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_runs" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "agent" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "input" JSONB,
    "output" JSONB,
    "status" "StageStatus" NOT NULL DEFAULT 'RUNNING',
    "error" TEXT,
    "tokensIn" INTEGER NOT NULL DEFAULT 0,
    "tokensOut" INTEGER NOT NULL DEFAULT 0,
    "llmCalls" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "agent_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "approvals" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "details" JSONB,
    "status" "ApprovalStatus" NOT NULL DEFAULT 'PENDING',
    "decidedBy" TEXT,
    "comment" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),

    CONSTRAINT "approvals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "execution_reports" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "execution_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "factory_lock" (
    "id" INTEGER NOT NULL,
    "taskId" TEXT,
    "repoId" TEXT,
    "acquiredAt" TIMESTAMP(3),

    CONSTRAINT "factory_lock_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "repositories_localPath_key" ON "repositories"("localPath");

-- CreateIndex
CREATE INDEX "repository_snapshots_repoId_status_idx" ON "repository_snapshots"("repoId", "status");

-- CreateIndex
CREATE INDEX "repository_snapshots_commitSha_idx" ON "repository_snapshots"("commitSha");

-- CreateIndex
CREATE INDEX "files_repoId_freshness_idx" ON "files"("repoId", "freshness");

-- CreateIndex
CREATE INDEX "files_contentHash_idx" ON "files"("contentHash");

-- CreateIndex
CREATE INDEX "files_indexedCommitSha_idx" ON "files"("indexedCommitSha");

-- CreateIndex
CREATE UNIQUE INDEX "files_repoId_path_key" ON "files"("repoId", "path");

-- CreateIndex
CREATE INDEX "symbols_repoId_name_idx" ON "symbols"("repoId", "name");

-- CreateIndex
CREATE INDEX "symbols_repoId_kind_idx" ON "symbols"("repoId", "kind");

-- CreateIndex
CREATE INDEX "symbols_signatureHash_idx" ON "symbols"("signatureHash");

-- CreateIndex
CREATE UNIQUE INDEX "symbols_fileId_qualifiedName_key" ON "symbols"("fileId", "qualifiedName");

-- CreateIndex
CREATE INDEX "context_entries_repoId_contextType_idx" ON "context_entries"("repoId", "contextType");

-- CreateIndex
CREATE INDEX "context_entries_fileId_stale_idx" ON "context_entries"("fileId", "stale");

-- CreateIndex
CREATE INDEX "context_entries_symbolId_stale_idx" ON "context_entries"("symbolId", "stale");

-- CreateIndex
CREATE INDEX "context_entries_contentHash_idx" ON "context_entries"("contentHash");

-- CreateIndex
CREATE INDEX "context_entries_commitSha_idx" ON "context_entries"("commitSha");

-- CreateIndex
CREATE INDEX "dependencies_repoId_fromFileId_idx" ON "dependencies"("repoId", "fromFileId");

-- CreateIndex
CREATE INDEX "dependencies_repoId_toFileId_idx" ON "dependencies"("repoId", "toFileId");

-- CreateIndex
CREATE INDEX "dependencies_fromSymbolId_idx" ON "dependencies"("fromSymbolId");

-- CreateIndex
CREATE INDEX "dependencies_toSymbolId_idx" ON "dependencies"("toSymbolId");

-- CreateIndex
CREATE INDEX "dependencies_kind_idx" ON "dependencies"("kind");

-- CreateIndex
CREATE INDEX "tasks_repoId_status_idx" ON "tasks"("repoId", "status");

-- CreateIndex
CREATE INDEX "tasks_status_createdAt_idx" ON "tasks"("status", "createdAt");

-- CreateIndex
CREATE INDEX "task_events_taskId_id_idx" ON "task_events"("taskId", "id");

-- CreateIndex
CREATE INDEX "agent_runs_taskId_agent_idx" ON "agent_runs"("taskId", "agent");

-- CreateIndex
CREATE INDEX "approvals_taskId_status_idx" ON "approvals"("taskId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "execution_reports_taskId_key" ON "execution_reports"("taskId");

-- CreateIndex
CREATE INDEX "execution_reports_repoId_idx" ON "execution_reports"("repoId");

-- AddForeignKey
ALTER TABLE "repository_snapshots" ADD CONSTRAINT "repository_snapshots_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "files" ADD CONSTRAINT "files_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "symbols" ADD CONSTRAINT "symbols_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "symbols" ADD CONSTRAINT "symbols_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "context_entries" ADD CONSTRAINT "context_entries_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "context_entries" ADD CONSTRAINT "context_entries_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "context_entries" ADD CONSTRAINT "context_entries_symbolId_fkey" FOREIGN KEY ("symbolId") REFERENCES "symbols"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dependencies" ADD CONSTRAINT "dependencies_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dependencies" ADD CONSTRAINT "dependencies_fromFileId_fkey" FOREIGN KEY ("fromFileId") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dependencies" ADD CONSTRAINT "dependencies_toFileId_fkey" FOREIGN KEY ("toFileId") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dependencies" ADD CONSTRAINT "dependencies_fromSymbolId_fkey" FOREIGN KEY ("fromSymbolId") REFERENCES "symbols"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dependencies" ADD CONSTRAINT "dependencies_toSymbolId_fkey" FOREIGN KEY ("toSymbolId") REFERENCES "symbols"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_events" ADD CONSTRAINT "task_events_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_reports" ADD CONSTRAINT "execution_reports_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
