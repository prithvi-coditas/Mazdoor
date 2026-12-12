/** Swappable embedding backend. `modelId` + `version` become part of every cache key. */
export abstract class EmbeddingProvider {
  abstract readonly name: string;
  abstract readonly model: string;
  abstract readonly version: string;
  abstract readonly dims: number;
  abstract embed(texts: string[]): Promise<number[][]>;
}
