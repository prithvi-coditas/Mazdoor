import { z } from 'zod';

export const SymbolSemanticsSchema = z.object({
  qualifiedName: z.string(),
  responsibilities: z.string().default(''),
  businessLogic: z.string().default(''),
  validationRules: z.array(z.string()).default([]),
  inputs: z.string().default(''),
  outputs: z.string().default(''),
  sideEffects: z.array(z.string()).default([]),
  databaseInteractions: z.array(z.string()).default([]),
  externalInteractions: z.array(z.string()).default([]),
  dependencies: z.array(z.string()).default([]),
  constraints: z.array(z.string()).default([]),
  relatedSymbols: z.array(z.string()).default([]),
});
export type SymbolSemantics = z.infer<typeof SymbolSemanticsSchema>;

export const FileSemanticsSchema = z.object({
  purpose: z.string(),
  responsibilities: z.array(z.string()).default([]),
  businessLogic: z.string().default(''),
  externalInteractions: z.array(z.string()).default([]),
  databaseInteractions: z.array(z.string()).default([]),
  apiInteractions: z.array(z.string()).default([]),
  symbols: z.array(SymbolSemanticsSchema).default([]),
  relationships: z.array(z.object({ from: z.string(), to: z.string(), kind: z.string().default('uses'), description: z.string().default('') })).default([]),
});
export type FileSemantics = z.infer<typeof FileSemanticsSchema>;

export const ArchitectureSchema = z.object({
  summary: z.string(),
  modules: z.array(z.object({ name: z.string(), paths: z.array(z.string()).default([]), responsibility: z.string() })).default([]),
  conventions: z.array(z.string()).default([]),
});
export type Architecture = z.infer<typeof ArchitectureSchema>;

export const symbolKey = (signatureHash: string, bodyHash: string) => `${signatureHash}:${bodyHash}`;

export interface ChangeSet { direct: string[]; structural: string[]; semanticOnly: string[] }
export interface ProcessResult {
  applied: string[];
  failed: Array<{ path: string; stage: 'extract' | 'semantic' | 'apply'; error: string }>;
  created: string[];       // semantic context generated where none existed before
  regenerated: string[];   // semantic context rebuilt because content/structure changed
  reused: string[];        // semantic entry reused via content-hash match (rename / revert / unchanged)
  change: ChangeSet;
  llmCalls: number;
}
export const emptyResult = (): ProcessResult => ({ applied: [], failed: [], created: [], regenerated: [], reused: [], change: { direct: [], structural: [], semanticOnly: [] }, llmCalls: 0 });

export interface ProgressFn { (msg: string, data?: unknown): void | Promise<void> }
