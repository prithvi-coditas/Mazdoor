-- The previous migration's generated diff dropped the hand-made pgvector index (Prisma does not model it). Restore it.
CREATE INDEX IF NOT EXISTS "embeddings_vec_hnsw" ON "embeddings" USING hnsw ("vec" vector_cosine_ops);
