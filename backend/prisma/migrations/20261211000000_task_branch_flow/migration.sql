-- DropIndex
DROP INDEX "embeddings_vec_hnsw";

-- AlterTable
ALTER TABLE "tasks" ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'change',
ADD COLUMN     "parentTaskId" TEXT,
ADD COLUMN     "sourceCommit" TEXT,
ADD COLUMN     "workBranch" TEXT;

