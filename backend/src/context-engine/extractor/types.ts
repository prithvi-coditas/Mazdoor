export interface ParamInfo { name: string; type: string | null; optional: boolean }
export interface ExtractedSymbol {
  name: string; qualifiedName: string; kind: 'function' | 'class' | 'method' | 'interface' | 'type' | 'enum' | 'constructor' | 'variable';
  signature: string; params: ParamInfo[]; returnType: string | null;
  startLine: number; endLine: number; exported: boolean; parentName: string | null;
  decorators: string[]; signatureHash: string; bodyHash: string; isPublic: boolean;
  startOffset: number; endOffset: number;
  /** Hash of what the chunk represents: function/method = its source; class = shell (heritage, decorators, properties, member signatures) so body edits don't touch it. */
  chunkHash: string;
}
export interface ImportInfo { specifier: string; base: string | null; names: string[]; typeOnly: boolean }
export interface ExportInfo { name: string; kind: string; signatureHash: string }
/** Unresolved reference; target file is resolved from `toBase` at link time against the repo's current files. */
export interface Ref {
  fromSymbol: string | null;         // qualifiedName of caller, null = file level
  kind: 'imports' | 'calls' | 'extends' | 'implements' | 'injects';
  toBase: string | null;             // normalised repo path without extension (null → external)
  toSymbol: string | null;           // qualifiedName in target file when known
  toExternal: string | null;
  detail?: string;
}
export interface FileFacts {
  refs: Ref[];
  interactions: { db: string[]; api: string[]; external: string[] };
  skipped?: string;
}
export interface ExtractedFile {
  path: string; language: string; imports: ImportInfo[]; exports: ExportInfo[]; exportsHash: string;
  symbols: ExtractedSymbol[]; facts: FileFacts;
  module: { startLine: number; endLine: number; startOffset: number; endOffset: number; signature: string; chunkHash: string };
}
