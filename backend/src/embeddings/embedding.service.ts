import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppConfig, CONFIG } from '../config/config';
import { PrismaService } from '../database/prisma.service';
import { sha256 } from '../common/hash';
import { EmbeddingProvider } from './embedding.types';
import { LocalEmbeddingProvider } from './local.provider';
import { OpenAiEmbeddingProvider } from './openai.provider';

export const EMBEDDING_PROVIDER = 'EMBEDDING_PROVIDER_TOKEN';
export function createEmbeddingProvider(cfg: AppConfig): EmbeddingProvider {
  return cfg.EMBEDDING_PROVIDER === 'openai'
    ? new OpenAiEmbeddingProvider(cfg.OPENAI_API_KEY, cfg.OPENAI_BASE_URL, cfg.EMBEDDING_MODEL === 'Xenova/all-MiniLM-L6-v2' ? 'text-embedding-3-small' : cfg.EMBEDDING_MODEL, cfg.EMBEDDING_DIMENSIONS)
    : new LocalEmbeddingProvider(cfg.EMBEDDING_MODEL, cfg.EMBEDDING_DIMENSIONS, cfg.EMBEDDING_CACHE_DIR);
}

export interface EmbeddingStats { computed: number; reused: number; ms: number }
const toVec = (v: number[]) => `[${v.join(',')}]`;

/**
 * Content-addressed embedding store. The key is sha256(model|version|text): identical text never gets embedded twice,
 * across files, commits and branches (safe because the key contains the exact input and model identity).
 */
@Injectable()
export class EmbeddingService {
  /** Process-wide counters (tests/metrics read deltas). */
  readonly totals = { computed: 0, reused: 0 };
  constructor(@Inject(EMBEDDING_PROVIDER) private provider: EmbeddingProvider, private prisma: PrismaService, @Inject(CONFIG) private cfg: AppConfig) {}

  get model() { return this.provider.model; }
  get version() { return this.provider.version; }
  keyFor(text: string) { return sha256(`${this.provider.model}|${this.provider.version}|${text}`); }

  /** Ensures embeddings exist for all texts; returns key per text. Existing rows are reused; the rest are computed in one batch. */
  async ensure(texts: string[]): Promise<{ keys: string[]; stats: EmbeddingStats }> {
    const t0 = Date.now();
    const keys = texts.map((t) => this.keyFor(t));
    const uniq = [...new Set(keys)];
    const existing = new Set((await this.prisma.embedding.findMany({ where: { key: { in: uniq } }, select: { key: true } })).map((e) => e.key));
    const missingKeys = uniq.filter((k) => !existing.has(k));
    const missingTexts = missingKeys.map((k) => texts[keys.indexOf(k)]);
    if (missingTexts.length) {
      const vecs = await this.provider.embed(missingTexts);          // may throw → caller keeps last-known-good state
      for (let i = 0; i < missingKeys.length; i++) {
        await this.prisma.$executeRaw`INSERT INTO embeddings ("key", model, "modelVersion", dims, "inputHash", vec) VALUES (${missingKeys[i]}, ${this.provider.model}, ${this.provider.version}, ${this.provider.dims}, ${sha256(missingTexts[i])}, ${toVec(vecs[i])}::vector) ON CONFLICT ("key") DO NOTHING`;
      }
    }
    const stats = { computed: missingKeys.length, reused: texts.length - missingKeys.length, ms: Date.now() - t0 };
    this.totals.computed += stats.computed; this.totals.reused += stats.reused;
    return { keys, stats };
  }

  /** Query embedding (never stored). */
  async embedQuery(text: string): Promise<number[]> { return (await this.provider.embed([text]))[0]; }

  /**
   * Cosine-similarity search restricted to one branch and to chunks that are FRESH (validated against the file's current hash).
   * Other branches' chunks are unreachable by construction (WHERE branchId = ...).
   */
  async search(branchId: string, queryVec: number[], k: number, onlyFileIds?: string[]): Promise<Array<{ chunkId: string; sim: number }>> {
    const q = toVec(queryVec);
    const filter = onlyFileIds?.length ? Prisma.sql`AND c."fileId" IN (${Prisma.join(onlyFileIds)})` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<Array<{ id: string; sim: number }>>`
      SELECT c.id, 1 - (e.vec <=> ${q}::vector) AS sim
      FROM code_chunks c
      JOIN embeddings e ON e.key = c."embeddingKey"
      JOIN files f ON f.id = c."fileId"
      WHERE c."branchId" = ${branchId} AND f.active = true AND c."fileHash" = f."contentHash"
        AND e.model = ${this.provider.model} AND e."modelVersion" = ${this.provider.version} ${filter}
      ORDER BY e.vec <=> ${q}::vector
      LIMIT ${k}`;
    return rows.map((r) => ({ chunkId: r.id, sim: Number(r.sim) }));
  }
}
