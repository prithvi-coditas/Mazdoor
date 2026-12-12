-- pgvector + branch-aware, chunk-based context index
CREATE EXTENSION IF NOT EXISTS vector;

-- CreateTable
CREATE TABLE "branches" (
    "id" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "headSha" TEXT,
    "remoteSha" TEXT,
    "lastIndexedSha" TEXT,
    "activeSnapshotId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "branches_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "branches_repoId_name_key" ON "branches"("repoId", "name");


-- Backfill: every existing repository gets a branch row for its tracked branch; all existing rows move onto it.
INSERT INTO "branches" ("id","repoId","name","headSha","lastIndexedSha","updatedAt")
SELECT 'br_' || "id", "id", "defaultBranch", "latestIndexedSha", "latestIndexedSha", NOW() FROM "repositories";

-- CreateEnum
CREATE TYPE "JobStatus" AS ENUM ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED');

-- DropIndex
DROP INDEX "files_repoId_path_key";

-- AlterTable
ALTER TABLE "context_entries" ADD COLUMN     "branchId" TEXT;

-- AlterTable
ALTER TABLE "dependencies" ADD COLUMN     "branchId" TEXT;

-- AlterTable
ALTER TABLE "files" ADD COLUMN     "branchId" TEXT;

-- AlterTable
ALTER TABLE "repository_snapshots" ADD COLUMN     "branchId" TEXT,
ADD COLUMN     "parentSnapshotId" TEXT;

-- AlterTable
ALTER TABLE "symbols" ADD COLUMN     "branchId" TEXT;

-- AlterTable
ALTER TABLE "tasks" ADD COLUMN     "targetBranch" TEXT;

-- CreateTable
CREATE TABLE "code_chunks" (
    "id" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "filePath" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "symbolName" TEXT NOT NULL,
    "qualifiedName" TEXT NOT NULL,
    "parentQualifiedName" TEXT,
    "stableId" TEXT NOT NULL,
    "signature" TEXT NOT NULL,
    "startLine" INTEGER NOT NULL,
    "endLine" INTEGER NOT NULL,
    "startOffset" INTEGER NOT NULL,
    "endOffset" INTEGER NOT NULL,
    "sourceHash" TEXT NOT NULL,
    "fileHash" TEXT NOT NULL,
    "semanticKey" TEXT,
    "embeddingKey" TEXT,
    "commitSha" TEXT NOT NULL,
    "extractionVersion" INTEGER NOT NULL,
    "renamedFrom" TEXT,
    "indexedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "code_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "semantic_contexts" (
    "key" TEXT NOT NULL,
    "sourceHash" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "llmModel" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "semantic_contexts_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "embeddings" (
    "key" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "modelVersion" TEXT NOT NULL,
    "dims" INTEGER NOT NULL,
    "inputHash" TEXT NOT NULL,
    "vec" vector(384),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "embeddings_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "indexing_jobs" (
    "id" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "commitSha" TEXT NOT NULL,
    "baseSha" TEXT,
    "payload" JSONB NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "status" "JobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "lockedBy" TEXT,
    "lockExpiresAt" TIMESTAMP(3),
    "runAfter" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "error" TEXT,
    "stats" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "indexing_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "indexing_events" (
    "id" SERIAL NOT NULL,
    "jobId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "data" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "indexing_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "retrieval_runs" (
    "id" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "taskId" TEXT,
    "commitSha" TEXT NOT NULL,
    "requirement" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "retrieval_runs_pkey" PRIMARY KEY ("id")
);


UPDATE "files" SET "branchId" = 'br_' || "repoId";
UPDATE "symbols" SET "branchId" = 'br_' || "repoId";
UPDATE "dependencies" SET "branchId" = 'br_' || "repoId";
UPDATE "context_entries" SET "branchId" = 'br_' || "repoId";
UPDATE "repository_snapshots" SET "branchId" = 'br_' || "repoId";
UPDATE "branches" b SET "activeSnapshotId" = (SELECT s."id" FROM "repository_snapshots" s WHERE s."branchId" = b."id" AND s."status" = 'VERIFIED' ORDER BY s."createdAt" DESC LIMIT 1);
-- file/symbol semantic entries are superseded by code chunks (built lazily on demand); only the architecture summary survives
DELETE FROM "context_entries" WHERE "contextType" <> 'repo_architecture';
ALTER TABLE "files" ALTER COLUMN "branchId" SET NOT NULL;
ALTER TABLE "symbols" ALTER COLUMN "branchId" SET NOT NULL;
ALTER TABLE "dependencies" ALTER COLUMN "branchId" SET NOT NULL;
ALTER TABLE "context_entries" ALTER COLUMN "branchId" SET NOT NULL;
ALTER TABLE "repository_snapshots" ALTER COLUMN "branchId" SET NOT NULL;

-- CreateIndex
CREATE INDEX "code_chunks_branchId_filePath_idx" ON "code_chunks"("branchId", "filePath");

-- CreateIndex
CREATE INDEX "code_chunks_branchId_symbolName_idx" ON "code_chunks"("branchId", "symbolName");

-- CreateIndex
CREATE INDEX "code_chunks_fileId_idx" ON "code_chunks"("fileId");

-- CreateIndex
CREATE INDEX "code_chunks_sourceHash_idx" ON "code_chunks"("sourceHash");

-- CreateIndex
CREATE INDEX "code_chunks_embeddingKey_idx" ON "code_chunks"("embeddingKey");

-- CreateIndex
CREATE UNIQUE INDEX "code_chunks_branchId_filePath_kind_qualifiedName_key" ON "code_chunks"("branchId", "filePath", "kind", "qualifiedName");

-- CreateIndex
CREATE UNIQUE INDEX "code_chunks_branchId_stableId_key" ON "code_chunks"("branchId", "stableId");

-- CreateIndex
CREATE INDEX "semantic_contexts_sourceHash_idx" ON "semantic_contexts"("sourceHash");

-- CreateIndex
CREATE INDEX "embeddings_model_modelVersion_idx" ON "embeddings"("model", "modelVersion");

-- CreateIndex
CREATE UNIQUE INDEX "indexing_jobs_dedupeKey_key" ON "indexing_jobs"("dedupeKey");

-- CreateIndex
CREATE INDEX "indexing_jobs_status_runAfter_idx" ON "indexing_jobs"("status", "runAfter");

-- CreateIndex
CREATE INDEX "indexing_jobs_branchId_status_idx" ON "indexing_jobs"("branchId", "status");

-- CreateIndex
CREATE INDEX "indexing_events_jobId_id_idx" ON "indexing_events"("jobId", "id");

-- CreateIndex
CREATE INDEX "retrieval_runs_repoId_branchId_idx" ON "retrieval_runs"("repoId", "branchId");

-- CreateIndex
CREATE INDEX "retrieval_runs_taskId_idx" ON "retrieval_runs"("taskId");

-- CreateIndex
CREATE INDEX "dependencies_branchId_fromFileId_idx" ON "dependencies"("branchId", "fromFileId");

-- CreateIndex
CREATE INDEX "dependencies_branchId_toFileId_idx" ON "dependencies"("branchId", "toFileId");

-- CreateIndex
CREATE INDEX "files_branchId_active_idx" ON "files"("branchId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "files_branchId_path_key" ON "files"("branchId", "path");

-- CreateIndex
CREATE INDEX "repository_snapshots_branchId_status_idx" ON "repository_snapshots"("branchId", "status");

-- CreateIndex
CREATE INDEX "symbols_branchId_name_idx" ON "symbols"("branchId", "name");

-- AddForeignKey
ALTER TABLE "repository_snapshots" ADD CONSTRAINT "repository_snapshots_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "files" ADD CONSTRAINT "files_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "branches" ADD CONSTRAINT "branches_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "code_chunks" ADD CONSTRAINT "code_chunks_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "code_chunks" ADD CONSTRAINT "code_chunks_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "code_chunks" ADD CONSTRAINT "code_chunks_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "code_chunks" ADD CONSTRAINT "code_chunks_semanticKey_fkey" FOREIGN KEY ("semanticKey") REFERENCES "semantic_contexts"("key") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "code_chunks" ADD CONSTRAINT "code_chunks_embeddingKey_fkey" FOREIGN KEY ("embeddingKey") REFERENCES "embeddings"("key") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "indexing_jobs" ADD CONSTRAINT "indexing_jobs_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "indexing_jobs" ADD CONSTRAINT "indexing_jobs_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "indexing_events" ADD CONSTRAINT "indexing_events_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "indexing_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;



-- Approximate-NN index for cosine similarity (exact scan is used automatically for small tables)
CREATE INDEX "embeddings_vec_hnsw" ON "embeddings" USING hnsw ("vec" vector_cosine_ops);
