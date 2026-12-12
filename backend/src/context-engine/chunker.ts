import { sha256 } from '../common/hash';
import { ExtractedFile } from './extractor/types';

export interface NewChunk {
  kind: string; symbolName: string; qualifiedName: string; parentQualifiedName: string | null; signature: string;
  startLine: number; endLine: number; startOffset: number; endOffset: number; sourceHash: string;
}
export interface OldChunk { id: string; filePath: string; kind: string; qualifiedName: string; sourceHash: string; stableId: string; semanticKey: string | null; embeddingKey: string | null; fileId: string }

export const MAX_CHUNKS_PER_FILE = 80;

/** AST → chunks: one module chunk, plus class / function / method / interface / type / enum / exported-variable chunks. */
export function buildChunks(x: ExtractedFile): NewChunk[] {
  const out: NewChunk[] = [{ kind: 'module', symbolName: x.path, qualifiedName: '<module>', parentQualifiedName: null, signature: x.module.signature, startLine: x.module.startLine, endLine: x.module.endLine, startOffset: x.module.startOffset, endOffset: x.module.endOffset, sourceHash: x.module.chunkHash }];
  const syms = x.symbols.filter((s) => s.kind !== 'constructor').sort((a, b) => Number(b.exported) - Number(a.exported) || a.startLine - b.startLine).slice(0, MAX_CHUNKS_PER_FILE - 1);
  for (const s of syms) out.push({ kind: s.kind, symbolName: s.name, qualifiedName: s.qualifiedName, parentQualifiedName: s.parentName, signature: s.signature, startLine: s.startLine, endLine: s.endLine, startOffset: s.startOffset, endOffset: s.endOffset, sourceHash: s.chunkHash });
  return out;
}

export const semanticKeyOf = (sourceHash: string, version: number, kind: string) => sha256(`${sourceHash}|${version}|${kind}`);
export const stableIdOf = (repoId: string, path: string, kind: string, qualifiedName: string) => sha256(`${repoId}|${path}|${kind}|${qualifiedName}`).slice(0, 40);

export type Op = 'unchanged' | 'modified' | 'added' | 'renamed';
export interface Matched { n: NewChunk; path: string; op: Op; old?: OldChunk }

/**
 * Reconciles old and new chunks of a set of files. Identity = (path, kind, qualifiedName).
 * Unmatched new chunks are paired with unmatched old chunks of identical kind + source hash across ALL given files,
 * which recognises renames within a file and moves between files without regenerating anything.
 */
export function reconcile(files: Array<{ path: string; renamedFrom?: string; chunks: NewChunk[] }>, old: OldChunk[]): { matched: Matched[]; deleted: OldChunk[] } {
  const byKey = new Map(old.map((o) => [`${o.filePath}|${o.kind}|${o.qualifiedName}`, o]));
  const used = new Set<string>();
  const matched: Matched[] = []; const unmatchedNew: Matched[] = [];
  for (const f of files) {
    const prefix = f.renamedFrom ?? f.path;                              // git-detected file rename: compare against the old path's chunks
    for (const n of f.chunks) {
      const o = byKey.get(`${f.path}|${n.kind}|${n.qualifiedName}`) ?? (f.renamedFrom ? byKey.get(`${prefix}|${n.kind}|${n.qualifiedName}`) : undefined);
      if (o && !used.has(o.id)) { used.add(o.id); matched.push({ n, path: f.path, op: o.sourceHash === n.sourceHash ? 'unchanged' : 'modified', old: o }); }
      else unmatchedNew.push({ n, path: f.path, op: 'added' });
    }
  }
  const leftovers = old.filter((o) => !used.has(o.id));
  const pool = new Map<string, OldChunk[]>();
  for (const o of leftovers) { if (o.kind === 'module') continue; const k = `${o.kind}|${o.sourceHash}`; (pool.get(k) ?? pool.set(k, []).get(k)!).push(o); }
  const deleted: OldChunk[] = [];
  for (const m of unmatchedNew) {
    const cand = m.n.kind === 'module' ? undefined : pool.get(`${m.n.kind}|${m.n.sourceHash}`)?.shift();
    if (cand) { used.add(cand.id); matched.push({ n: m.n, path: m.path, op: 'renamed', old: cand }); } else matched.push(m);
  }
  for (const o of leftovers) if (!used.has(o.id)) deleted.push(o);
  return { matched, deleted };
}

/** Text that is embedded: signature + source-grounded semantics (not raw code), so unchanged meaning ⇒ identical text ⇒ embedding reused. */
export function embeddingText(c: { kind: string; qualifiedName: string; path: string; signature: string }, sem: Record<string, any> | null): string {
  const parts: string[] = [`${c.kind} ${c.qualifiedName === '<module>' ? '' : c.qualifiedName} in ${c.path}`.replace(/\s+/g, ' '), c.signature];
  if (sem) for (const [k, v] of Object.entries(sem)) {
    if (k === 'unavailable' || v == null || v === '' || (Array.isArray(v) && !v.length)) continue;
    parts.push(`${k}: ${Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('; ') : String(v)}`);
  }
  return parts.join('\n').slice(0, 1800);
}
