import * as path from 'path';
import { EmbeddingProvider } from './embedding.types';

/** Real sentence-embedding model executed locally (ONNX via @huggingface/transformers). No API key; model is downloaded once. */
export class LocalEmbeddingProvider extends EmbeddingProvider {
  readonly name = 'local-transformers';
  readonly version = 'onnx-fp32-mean-norm-v1';
  private extractor: Promise<any> | null = null;
  constructor(readonly model: string, readonly dims: number, private cacheDir: string) { super(); }

  private load() {
    if (!this.extractor) {
      this.extractor = (async () => {
        const { pipeline, env } = await import('@huggingface/transformers');
        env.cacheDir = path.resolve(this.cacheDir);
        return pipeline('feature-extraction', this.model, { dtype: 'fp32' });
      })();
      this.extractor.catch(() => { this.extractor = null; });   // allow retry after a failed download
    }
    return this.extractor;
  }
  async embed(texts: string[]): Promise<number[][]> {
    if (!texts.length) return [];
    const ex = await this.load();
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += 16) {
      const t = await ex(texts.slice(i, i + 16), { pooling: 'mean', normalize: true });
      out.push(...(t.tolist() as number[][]));
    }
    if (out[0]?.length !== this.dims) throw new Error(`Embedding model returned ${out[0]?.length} dims, expected ${this.dims}`);
    return out;
  }
}
