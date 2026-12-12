-- AlterTable
ALTER TABLE "files" ADD COLUMN     "facts" JSONB NOT NULL DEFAULT '{}';
