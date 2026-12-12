import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { FileFacts } from '../extractor/types';

export type Tx = Prisma.TransactionClient;

const stripExt = (p: string) => p.replace(/\.(m|c)?(js|ts)x?$/, '');

@Injectable()
export class ContextStore {
  constructor(private prisma: PrismaService) {}

  /**
   * Rebuilds all AST-derived dependency edges for a repository from the stored per-file `facts.refs`.
   * Deterministic and LLM-free, so it is cheap to re-run after any batch of structural changes.
   */
  async relink(repoId: string, branchId: string, tx: Tx | PrismaService = this.prisma): Promise<{ edges: number }> {
    const files = await tx.file.findMany({ where: { branchId, active: true }, select: { id: true, path: true, facts: true } });
    const symbols = await tx.symbol.findMany({ where: { branchId, active: true }, select: { id: true, fileId: true, qualifiedName: true } });
    const byBase = new Map<string, string>();
    for (const f of files) { const b = stripExt(f.path); byBase.set(b, f.id); if (b.endsWith('/index')) byBase.set(b.slice(0, -6), f.id); }
    const symIndex = new Map<string, string>();       // `${fileId}|${qualified}` -> symbolId
    for (const s of symbols) symIndex.set(`${s.fileId}|${s.qualifiedName}`, s.id);

    const rows: Prisma.DependencyCreateManyInput[] = [];
    for (const f of files) {
      const facts = (f.facts ?? {}) as unknown as FileFacts;
      for (const r of facts.refs ?? []) {
        const fromSymbolId = r.fromSymbol ? symIndex.get(`${f.id}|${r.fromSymbol}`) ?? null : null;
        if (r.fromSymbol && !fromSymbolId) continue;
        const toFileId = r.toBase ? byBase.get(r.toBase) ?? null : null;
        if (r.toBase && !toFileId) continue;                                   // unresolved internal path
        if (toFileId === f.id && r.kind === 'imports') continue;
        const toSymbolId = toFileId && r.toSymbol ? symIndex.get(`${toFileId}|${r.toSymbol}`) ?? null : null;
        if (r.kind === 'calls' && toFileId && r.toSymbol && !toSymbolId) {
          // calls into a file whose symbol we cannot see (e.g. renamed/removed): keep a file-level edge
          rows.push({ repoId, branchId, fromFileId: f.id, fromSymbolId, toFileId, kind: 'calls', source: 'ast', detail: `unresolved:${r.toSymbol}` });
          continue;
        }
        if (toFileId === f.id && toSymbolId && toSymbolId === fromSymbolId) continue;
        rows.push({ repoId, branchId, fromFileId: f.id, fromSymbolId, toFileId, toSymbolId, toExternal: r.toExternal, kind: r.kind, source: 'ast', detail: r.detail ?? null });
      }
    }
    await tx.dependency.deleteMany({ where: { branchId, source: 'ast' } });
    for (let i = 0; i < rows.length; i += 2000) await tx.dependency.createMany({ data: rows.slice(i, i + 2000) });
    return { edges: rows.length };
  }

}
