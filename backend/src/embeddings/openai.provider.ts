import { EmbeddingProvider } from './embedding.types';

/** OpenAI-compatible /embeddings endpoint (text-embedding-3-* accept `dimensions`). Not exercised by the bundled tests (needs a key). */
export class OpenAiEmbeddingProvider extends EmbeddingProvider {
  readonly name = 'openai';
  readonly version = 'v1';
  constructor(private apiKey: string, private baseUrl: string, readonly model: string, readonly dims: number) {
    super();
    if (!apiKey) throw new Error('OPENAI_API_KEY is required when EMBEDDING_PROVIDER=openai');
  }
  async embed(texts: string[]): Promise<number[][]> {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += 64) {
      const r = await fetch(`${this.baseUrl}/embeddings`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` }, body: JSON.stringify({ model: this.model, input: texts.slice(i, i + 64), dimensions: this.dims }) });
      if (!r.ok) throw new Error(`Embedding API ${r.status}: ${(await r.text()).slice(0, 300)}`);
      const j: any = await r.json();
      out.push(...j.data.sort((a: any, b: any) => a.index - b.index).map((d: any) => d.embedding));
    }
    return out;
  }
}
