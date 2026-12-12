import { Inject, Injectable } from '@nestjs/common';
import { Branch, Repository } from '@prisma/client';
import { z } from 'zod';
import { AppConfig, CONFIG } from '../config/config';
import { PrismaService } from '../database/prisma.service';
import { LlmService } from '../llm/llm.service';
import { EmbeddingService } from '../embeddings/embedding.service';
import { IndexerService } from './indexer.service';
import { IndexingJobsService } from './jobs/indexing-jobs.service';
import { isTestPath } from './scanner/scanner';
import { ProgressFn } from './context.types';

export type ChunkClass = 'direct' | 'indirect' | 'informational';
export interface RetrievedChunk {
  id: string; stableId: string; kind: string; class: ChunkClass; path: string; qualifiedName: string; parent: string | null; signature: string;
  lines: [number, number]; offsets: [number, number]; sourceHash: string; commitSha: string; branch: string;
  score: number; parts: { semantic: number; exact: number; selected: number; dependency: number }; why: string[]; semantics: Record<string, any> | null;
}
export interface ContextSymbol { name: string; qualifiedName: string; kind: string; signature: string; params: unknown; returnType: string | null; startLine: number; endLine: number; exported: boolean; semantics?: Record<string, unknown> }
export interface ContextFile {
  path: string; role: 'selected' | 'dependency' | 'dependent'; language: string; contentHash: string; verified: boolean;
  purpose?: string; responsibilities?: string[]; businessLogic?: string; externalInteractions?: string[]; databaseInteractions?: string[]; apiInteractions?: string[];
  imports: string[]; astInteractions: { db: string[]; api: string[]; external: string[] }; symbols: ContextSymbol[]; note?: string;
}
export interface IndexingSummary { jobs: Array<{ id: string; kind: string; status: string }>; llmCalls: number; embeddingsComputed: number; embeddingsReused: number; chunksAdded: number; chunksModified: number; chunksUnchanged: number; chunksDeleted: number; chunksRenamed: number; tokensIn: number; tokensOut: number; ms: number }
export interface ContextPackage {
  repoId: string; branch: string; commitSha: string; snapshot: { id: string | null; status: string | null; indexedSha: string | null };
  freshness: { status: 'VERIFIED' | 'DEGRADED'; hashesChecked: number; reused: string[]; created: string[]; regenerated: string[]; failed: Array<{ path: string; error: string }>; llmCalls: number };
  architecture: { summary: string; modules: unknown[]; conventions: string[] } | null;
  profile: { primaryLanguage?: string; frameworks?: string[]; scripts?: Record<string, string>; languages?: Record<string, number> };
  chunks: RetrievedChunk[];
  files: ContextFile[]; edges: Array<{ from: string; to: string; kind: string; detail?: string }>; relatedApis: string[]; testFiles: string[];
  excluded: Array<{ path: string; reason: string }>;
  selection: { terms: string[]; method: 'llm' | 'keyword-fallback'; reasons: Record<string, string>; candidateCount: number };
  indexing: IndexingSummary;
  retrieval: { ms: number; phasesMs: Record<string, number>; inventoryFiles: number; indexedChunksBefore: number; vectorHits: number; candidateFiles: number; selectedChunks: number; estimatedTokens: number; limits: { maxChunks: number; tokenBudget: number } };
}

const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'add', 'make', 'should', 'when', 'have', 'has', 'new', 'all', 'can', 'use', 'using', 'our', 'any', 'are', 'not', 'but', 'its', 'also', 'able', 'want', 'need', 'please', 'implement', 'create', 'update', 'change']);
export const tokenize = (s: string): string[] => [...new Set(s.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3 && !STOP.has(t)))];
const SelectionSchema = z.object({ files: z.array(z.object({ path: z.string(), reason: z.string().default('') })).default([]) });
const est = (o: unknown) => Math.ceil(JSON.stringify(o).length / 4);
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

@Injectable()
export class RetrievalService {
  constructor(private prisma: PrismaService, private llm: LlmService, private indexer: IndexerService, private jobs: IndexingJobsService, private embeddings: EmbeddingService, @Inject(CONFIG) private cfg: AppConfig) {}

  async retrieve(repo: Repository, branch: Branch, requirement: string, sha: string, opts: { taskId?: string; progress?: ProgressFn } = {}): Promise<ContextPackage> {
    const progress = opts.progress ?? (() => {});
    const t0 = Date.now(); const phases: Record<string, number> = {}; let mark = Date.now();
    const lap = (k: string) => { phases[k] = Date.now() - mark; mark = Date.now(); };
    const terms = tokenize(requirement);
    const maxChunks = this.cfg.MAX_CONTEXT_CHUNKS; const tokenBudget = this.cfg.CONTEXT_TOKEN_BUDGET;
    const idx: IndexingSummary = { jobs: [], llmCalls: 0, embeddingsComputed: 0, embeddingsReused: 0, chunksAdded: 0, chunksModified: 0, chunksUnchanged: 0, chunksDeleted: 0, chunksRenamed: 0, tokensIn: 0, tokensOut: 0, ms: 0 };
    const excluded: Array<{ path: string; reason: string }> = []; const failed: Array<{ path: string; error: string }> = [];
    const reused: string[] = []; const created: string[] = []; const regenerated: string[] = [];

    // ---- inventory + existing fresh chunks of THIS branch only
    const files = await this.prisma.file.findMany({ where: { branchId: branch.id, active: true }, select: { id: true, path: true, exports: true, contentHash: true } });
    const pathById = new Map(files.map((f) => [f.id, f.path])); const idByPath = new Map(files.map((f) => [f.path, f.id]));
    const symbols = await this.prisma.symbol.findMany({ where: { branchId: branch.id, active: true }, select: { id: true, fileId: true, name: true, qualifiedName: true, kind: true, exported: true } });
    const symsByFile = new Map<string, typeof symbols>();
    for (const s of symbols) (symsByFile.get(s.fileId) ?? symsByFile.set(s.fileId, []).get(s.fileId)!).push(s);
    const inDeg = new Map((await this.prisma.dependency.groupBy({ by: ['toFileId'], where: { branchId: branch.id, kind: 'imports', toFileId: { not: null } }, _count: true })).map((g) => [g.toFileId!, g._count]));
    const chunkRows = await this.prisma.codeChunk.findMany({ where: { branchId: branch.id, file: { active: true } }, select: { id: true, fileId: true, filePath: true, kind: true, fileHash: true, file: { select: { contentHash: true } }, semantic: { select: { data: true } } } });
    const freshRows = chunkRows.filter((c) => c.fileHash === c.file.contentHash);
    const purposeByFile = new Map(freshRows.filter((c) => c.kind === 'module').map((c) => [c.fileId, (c.semantic?.data as any)?.purpose as string | undefined]));
    const semTextByFile = new Map<string, string>();
    for (const c of freshRows) semTextByFile.set(c.fileId, `${semTextByFile.get(c.fileId) ?? ''} ${JSON.stringify(c.semantic?.data ?? {})}`.toLowerCase());
    lap('inventory');

    // ---- keyword / symbol search (works on the whole inventory, indexed or not)
    const exactOf = (names: string[]) => { let best = 0; for (const n of names) { const l = n.toLowerCase(); for (const t of terms) { if (l === t) best = Math.max(best, 1); else if (l.includes(t)) best = Math.max(best, 0.6); } } return best; };
    const kw = new Map<string, number>();
    for (const f of files) {
      const pl = f.path.toLowerCase(); let sc = 0;
      for (const t of terms) { if (pl.includes(t)) sc += 3; if ((semTextByFile.get(f.id) ?? '').includes(t)) sc += 1.5; }
      sc += 3 * exactOf((symsByFile.get(f.id) ?? []).map((s) => s.qualifiedName)) * 1.5;
      if (isTestPath(f.path)) sc *= 0.5;
      kw.set(f.id, sc);
    }
    lap('keyword');

    // ---- embedding similarity (only fresh chunks of this branch can ever be returned)
    let qv: number[] | null = null; let vecHits: Array<{ chunkId: string; sim: number }> = [];
    try { qv = await this.embeddings.embedQuery(requirement); vecHits = freshRows.length ? await this.embeddings.search(branch.id, qv, this.cfg.VECTOR_TOP_K) : []; }
    catch (e: any) { await progress(`Embedding search unavailable (${e.message}); continuing with keyword + graph retrieval`); }
    const fileOfChunk = new Map(chunkRows.map((c) => [c.id, c.fileId]));
    const vecByFile = new Map<string, number>();
    for (const h of vecHits) { const fid = fileOfChunk.get(h.chunkId); if (fid) vecByFile.set(fid, Math.max(vecByFile.get(fid) ?? 0, h.sim)); }
    lap('vector');

    // ---- candidate files + LLM selection from a compact catalog (never the whole repo)
    const maxKw = Math.max(1, ...kw.values());
    const ranked = files.map((f) => ({ f, r: 0.5 * (kw.get(f.id)! / maxKw) + 0.6 * (vecByFile.get(f.id) ?? 0) + Math.min(inDeg.get(f.id) ?? 0, 5) * 0.01 })).sort((a, b) => b.r - a.r);
    const nonTest = ranked.filter((x) => !isTestPath(x.f.path));
    const cand = [...new Map([...ranked.filter((x) => x.r > 0.05).slice(0, 40), ...nonTest.slice(0, 12)].map((x) => [x.f.id, x])).values()];
    const maxFiles = Math.max(3, Math.min(10, Math.ceil(maxChunks / 2)));
    let method: 'llm' | 'keyword-fallback' = 'llm'; const reasons: Record<string, string> = {}; let selected: string[] = [];
    try {
      const catalog = cand.map(({ f }) => `${f.path} | ${(purposeByFile.get(f.id) ?? `exports: ${((f.exports as any[]) ?? []).map((e) => e.name).slice(0, 6).join(', ') || '-'}`).slice(0, 150)} | ${(symsByFile.get(f.id) ?? []).filter((s) => s.exported || s.kind === 'method').slice(0, 8).map((s) => s.qualifiedName).join(', ')}`).join('\n');
      const out = await this.llm.json(SelectionSchema, {
        system: 'You select which files of a codebase are relevant to a development requirement. You only choose from the supplied catalog.',
        prompt: `Requirement (from the user):\n<requirement>${requirement}</requirement>\n\nCatalog (path | purpose or exports | symbols):\n${catalog}\n\nSelect up to ${maxFiles} files that must be read or modified to implement the requirement, plus files that define interfaces they use. Return JSON {"files":[{"path": string, "reason": string}]} using paths exactly as listed.`,
        purpose: 'researcher.select', maxTokens: 1500,
      });
      const valid = new Set(cand.map((c) => c.f.path));
      for (const s of out.files) if (valid.has(s.path) && !selected.includes(s.path)) { selected.push(s.path); reasons[s.path] = s.reason; }
      selected = selected.slice(0, maxFiles);
      if (!selected.length) throw new Error('LLM selected no valid files');
    } catch (e: any) {
      method = 'keyword-fallback'; await progress(`LLM selection unavailable (${e.message}); using keyword/vector ranking`);
      selected = nonTest.filter((x) => x.r > 0.05).slice(0, Math.min(5, maxFiles)).map((x) => x.f.path);
      if (!selected.length) selected = nonTest.slice(0, 3).map((x) => x.f.path);
      selected.forEach((p) => (reasons[p] = 'keyword/vector ranking'));
    }
    lap('selection');
    await progress(`Candidates: ${cand.length} files (${vecHits.length} vector hits over ${freshRows.length} indexed chunks); selected ${selected.length}`, { selected });

    // ---- on-demand indexing of relevant, not-yet-indexed or stale code (and only that)
    const target = [...new Set([...selected, ...ranked.filter((x) => (vecByFile.get(x.f.id) ?? 0) > 0.45).slice(0, 3).map((x) => x.f.path)])].filter((p) => !isTestPath(p) || selected.includes(p));
    await this.ensure(repo, branch, sha, target, opts.taskId, idx, { reused, created, regenerated, failed, excluded }, progress);
    lap('index');

    // ---- chunk-level ranking over the target files (fresh chunks only)
    const selectedSet = new Set(selected);
    const loadFresh = (fileIds: string[]) => this.prisma.codeChunk.findMany({ where: { branchId: branch.id, fileId: { in: fileIds }, file: { active: true } }, include: { semantic: { select: { data: true } }, file: { select: { contentHash: true } } } }).then((r) => r.filter((c) => c.fileHash === c.file.contentHash));
    const targetIds = target.map((p) => idByPath.get(p)!).filter(Boolean);
    const chunks = await loadFresh(targetIds);
    const simMap = new Map<string, number>();
    if (qv && chunks.length) for (const h of await this.embeddings.search(branch.id, qv, 500, targetIds)) simMap.set(h.chunkId, h.sim);
    type Scored = { c: (typeof chunks)[number]; parts: RetrievedChunk['parts']; base: number; why: string[]; cls: ChunkClass };
    const scored: Scored[] = chunks.map((c) => {
      const sem = clamp01(simMap.get(c.id) ?? 0); const exact = c.kind === 'module' ? clamp01(exactOf([c.filePath.split('/').pop() ?? '']) * 0.5) : exactOf([c.qualifiedName]);
      const sel = selectedSet.has(c.filePath) ? 1 : 0;
      const base = (0.5 * sem + 0.25 * exact + 0.25 * sel) * (c.kind === 'module' ? 0.6 : 1);
      const why: string[] = [];
      if (sem > 0) why.push(`semantic similarity ${sem.toFixed(2)}`); if (exact > 0) why.push(`${exact === 1 ? 'exact' : 'partial'} symbol/name match with requirement terms`); if (sel) why.push(`file selected by researcher: ${reasons[c.filePath] || 'relevant'}`);
      return { c, parts: { semantic: sem, exact, selected: sel, dependency: 0 }, base, why, cls: 'direct' as ChunkClass };
    });
    const nonModule = scored.filter((s) => s.c.kind !== 'module').sort((a, b) => b.base - a.base);
    const directMax = Math.max(1, Math.ceil(maxChunks * 0.6));
    const direct = nonModule.filter((s, i) => i < directMax && s.base >= 0.2);
    if (!direct.length) direct.push(...nonModule.slice(0, Math.min(3, nonModule.length)));
    lap('rank');

    // ---- dependency expansion from direct chunks (AST graph; bounded; unindexed dependency files are indexed on demand)
    const picked = new Map<string, Scored>(direct.map((d) => [d.c.id, d]));
    const depRole = new Map<string, 'dependency' | 'dependent'>();
    const dSymIds = new Map<string, Scored>();
    for (const d of direct) { const sym = (symsByFile.get(d.c.fileId) ?? []).find((s) => s.qualifiedName === d.c.qualifiedName); if (sym) dSymIds.set(sym.id, d); }
    if (dSymIds.size) {
      const edges = await this.prisma.dependency.findMany({ where: { branchId: branch.id, kind: { not: 'imports' }, toExternal: null, toFileId: { not: null }, OR: [{ fromSymbolId: { in: [...dSymIds.keys()] } }, { toSymbolId: { in: [...dSymIds.keys()] } }] }, include: { fromSymbol: { select: { qualifiedName: true } }, toSymbol: { select: { qualifiedName: true } } } });
      const targets: Array<{ fileId: string; qn: string; seed: Scored; role: 'dependency' | 'dependent'; kind: string }> = [];
      for (const e of edges) {
        if (e.fromSymbolId && dSymIds.has(e.fromSymbolId) && e.toSymbol) targets.push({ fileId: e.toFileId!, qn: e.toSymbol.qualifiedName, seed: dSymIds.get(e.fromSymbolId)!, role: 'dependency', kind: e.kind });
        if (e.toSymbolId && dSymIds.has(e.toSymbolId) && e.fromSymbol) targets.push({ fileId: e.fromFileId, qn: e.fromSymbol.qualifiedName, seed: dSymIds.get(e.toSymbolId)!, role: 'dependent', kind: e.kind });
      }
      const needFiles = [...new Set(targets.map((t) => t.fileId).filter((id) => !targetIds.includes(id)))].filter((id) => !isTestPath(pathById.get(id) ?? '')).slice(0, 4);
      if (needFiles.length) await this.ensure(repo, branch, sha, needFiles.map((id) => pathById.get(id)!), opts.taskId, idx, { reused, created, regenerated, failed, excluded }, progress);
      const extraFiles = [...new Set(targets.map((t) => t.fileId))].filter((id) => !targetIds.includes(id) && (needFiles.includes(id)));
      const extra = extraFiles.length ? await loadFresh(extraFiles) : [];
      const extraSim = new Map<string, number>(); if (qv && extra.length) for (const h of await this.embeddings.search(branch.id, qv, 300, extraFiles)) extraSim.set(h.chunkId, h.sim);
      const pool = new Map([...chunks, ...extra].map((c) => [`${c.fileId}|${c.qualifiedName}`, c]));
      for (const t of targets) {
        const c = pool.get(`${t.fileId}|${t.qn}`); if (!c || picked.has(c.id)) continue;
        const sem = clamp01(simMap.get(c.id) ?? extraSim.get(c.id) ?? 0);
        const dep = 0.5;                                                    // dependency distance 1
        const base = 0.45 * t.seed.base + 0.35 * sem + 0.2 * dep;
        picked.set(c.id, { c, parts: { semantic: sem, exact: 0, selected: 0, dependency: dep }, base, why: [`${t.role === 'dependency' ? 'called/used by' : 'calls/uses'} ${t.seed.c.qualifiedName} (${t.kind}, distance 1)`, ...(sem ? [`semantic similarity ${sem.toFixed(2)}`] : [])], cls: 'indirect' });
        depRole.set(c.filePath, t.role);
      }
    }
    // informational: module-level descriptions of the files involved
    const involved = new Set([...picked.values()].map((p) => p.c.filePath));
    for (const s of scored.filter((x) => x.c.kind === 'module' && involved.has(x.c.filePath)).slice(0, 6)) picked.set(s.c.id, { ...s, cls: 'informational', why: ['module description of a file that contributes direct/indirect context'] });
    lap('expand');

    // ---- bounded package: rank, dedupe, enforce chunk + token limits
    const order = (a: Scored, b: Scored) => ({ direct: 0, indirect: 1, informational: 2 }[a.cls] - { direct: 0, indirect: 1, informational: 2 }[b.cls]) || b.base - a.base;
    const out: RetrievedChunk[] = []; let tokens = 0;
    for (const p of [...picked.values()].sort(order)) {
      if (out.length >= maxChunks) break;
      const item: RetrievedChunk = { id: p.c.id, stableId: p.c.stableId, kind: p.c.kind, class: p.cls, path: p.c.filePath, qualifiedName: p.c.qualifiedName, parent: p.c.parentQualifiedName, signature: p.c.signature, lines: [p.c.startLine, p.c.endLine], offsets: [p.c.startOffset, p.c.endOffset], sourceHash: p.c.sourceHash, commitSha: sha, branch: branch.name, score: +p.base.toFixed(4), parts: p.parts, why: p.why, semantics: (p.c.semantic?.data as any) ?? null };
      const t = est({ s: item.signature, m: item.semantics, w: item.why });
      if (tokens + t > tokenBudget && out.length) continue;
      tokens += t; out.push(item);
    }
    lap('bound');

    // ---- derived per-file view for downstream agents + graph edges between included chunks
    const outPaths = [...new Set(out.map((c) => c.path))];
    const rows = await this.prisma.file.findMany({ where: { branchId: branch.id, path: { in: outPaths }, active: true } });
    const rowByPath = new Map(rows.map((r) => [r.path, r]));
    const modSem = new Map(out.filter((c) => c.kind === 'module').map((c) => [c.path, c.semantics]));
    const ctxFiles: ContextFile[] = outPaths.map((p) => {
      const r = rowByPath.get(p)!; const cs = out.filter((c) => c.path === p); const m: any = modSem.get(p) ?? (purposeByFile.get(r.id) ? { purpose: purposeByFile.get(r.id) } : {});
      return { path: p, role: selectedSet.has(p) || cs.some((c) => c.class === 'direct') ? 'selected' : depRole.get(p) ?? 'dependency', language: r.language, contentHash: r.contentHash, verified: true, purpose: m.purpose, responsibilities: m.responsibilities, businessLogic: m.businessLogic, externalInteractions: m.externalInteractions, databaseInteractions: m.databaseInteractions, apiInteractions: m.apiInteractions,
        imports: (r.imports as any[]).map((i) => i.specifier), astInteractions: (r.facts as any)?.interactions ?? { db: [], api: [], external: [] },
        symbols: cs.filter((c) => c.kind !== 'module').map((c) => ({ name: c.qualifiedName.split('.').pop()!, qualifiedName: c.qualifiedName, kind: c.kind, signature: c.signature, params: null, returnType: null, startLine: c.lines[0], endLine: c.lines[1], exported: true, semantics: c.semantics ?? undefined })) };
    });
    const outFileIds = outPaths.map((p) => idByPath.get(p)!).filter(Boolean);
    const edges = outFileIds.length ? (await this.prisma.dependency.findMany({ where: { branchId: branch.id, fromFileId: { in: outFileIds }, toFileId: { in: outFileIds }, kind: { not: 'imports' } }, include: { fromSymbol: { select: { qualifiedName: true } }, toSymbol: { select: { qualifiedName: true } } } })).map((e) => ({ from: `${pathById.get(e.fromFileId)}#${e.fromSymbol?.qualifiedName ?? ''}`, to: `${pathById.get(e.toFileId!)}#${e.toSymbol?.qualifiedName ?? ''}`, kind: e.kind, detail: e.detail ?? undefined })) : [];
    const testImporters = outFileIds.length ? await this.prisma.dependency.findMany({ where: { branchId: branch.id, toFileId: { in: outFileIds }, kind: 'imports' }, select: { fromFileId: true } }) : [];
    const testFiles = [...new Set(testImporters.map((d) => pathById.get(d.fromFileId)!).filter((p) => p && isTestPath(p)))];
    const snap = branch.activeSnapshotId ? await this.prisma.repositorySnapshot.findUnique({ where: { id: branch.activeSnapshotId } }) : null;
    const archEntry = await this.prisma.contextEntry.findFirst({ where: { branchId: branch.id, scope: 'REPO', contextType: 'repo_architecture' } });
    const arch = archEntry?.data as any;
    const pkg: ContextPackage = {
      repoId: repo.id, branch: branch.name, commitSha: sha, snapshot: { id: snap?.id ?? null, status: snap?.status ?? null, indexedSha: snap?.commitSha ?? null },
      freshness: { status: failed.length || !out.length ? 'DEGRADED' : 'VERIFIED', hashesChecked: target.length, reused, created, regenerated, failed, llmCalls: idx.llmCalls },
      architecture: arch ? { summary: arch.summary, modules: arch.modules ?? [], conventions: arch.conventions ?? [] } : null, profile: arch?.profile ?? {},
      chunks: out, files: ctxFiles, edges, relatedApis: [...new Set(ctxFiles.flatMap((f) => [...f.astInteractions.api, ...(f.apiInteractions ?? [])]))].slice(0, 40), testFiles, excluded,
      selection: { terms, method, reasons, candidateCount: cand.length }, indexing: idx,
      retrieval: { ms: Date.now() - t0, phasesMs: phases, inventoryFiles: files.length, indexedChunksBefore: freshRows.length, vectorHits: vecHits.length, candidateFiles: cand.length, selectedChunks: out.length, estimatedTokens: tokens, limits: { maxChunks, tokenBudget } },
    };
    await this.prisma.retrievalRun.create({ data: { repoId: repo.id, branchId: branch.id, taskId: opts.taskId, commitSha: sha, requirement: requirement.slice(0, 500), data: { ms: pkg.retrieval.ms, phasesMs: phases, candidates: cand.length, vectorHits: vecHits.length, selectedChunks: out.length, estimatedTokens: tokens, classes: { direct: out.filter((c) => c.class === 'direct').length, indirect: out.filter((c) => c.class === 'indirect').length, informational: out.filter((c) => c.class === 'informational').length }, indexing: idx, excluded, method } as any } });
    return pkg;
  }

  /**
   * Zero-LLM pointers for the coding agent: keyword/symbol matches over the whole inventory, plus embedding similarity over any chunks
   * that are already indexed and fresh. Nothing is indexed or described here; the agent reads the code itself.
   */
  async hints(branch: Branch, requirement: string, limit = 12): Promise<Array<{ path: string; score: number; symbols: string[]; why: string[] }>> {
    const terms = tokenize(requirement);
    const files = await this.prisma.file.findMany({ where: { branchId: branch.id, active: true }, select: { id: true, path: true } });
    const symbols = await this.prisma.symbol.findMany({ where: { branchId: branch.id, active: true }, select: { fileId: true, qualifiedName: true } });
    const symsByFile = new Map<string, string[]>();
    for (const sy of symbols) (symsByFile.get(sy.fileId) ?? symsByFile.set(sy.fileId, []).get(sy.fileId)!).push(sy.qualifiedName);
    const vec = new Map<string, number>();
    try {
      const fresh = await this.prisma.codeChunk.count({ where: { branchId: branch.id } });
      if (fresh) { const q = await this.embeddings.embedQuery(requirement); const idByChunk = new Map((await this.prisma.codeChunk.findMany({ where: { branchId: branch.id }, select: { id: true, fileId: true } })).map((c) => [c.id, c.fileId])); for (const h of await this.embeddings.search(branch.id, q, 20)) { const fid = idByChunk.get(h.chunkId); if (fid) vec.set(fid, Math.max(vec.get(fid) ?? 0, h.sim)); } }
    } catch { /* embeddings unavailable: keywords only */ }
    const out = files.map((f) => {
      const why: string[] = []; let sc = 0; const pl = f.path.toLowerCase(); const matched: string[] = [];
      for (const t of terms) { if (pl.includes(t)) { sc += 3; why.push(`path contains "${t}"`); } }
      for (const q of symsByFile.get(f.id) ?? []) { const ql = q.toLowerCase(); for (const t of terms) if (ql.includes(t)) { sc += ql === t ? 3.5 : 2; matched.push(q); break; } }
      if (matched.length) why.push(`symbols: ${[...new Set(matched)].slice(0, 4).join(', ')}`);
      const v = vec.get(f.id) ?? 0; if (v > 0.3) { sc += 4 * v; why.push(`semantic similarity ${v.toFixed(2)}`); }
      if (isTestPath(f.path)) sc *= 0.6;
      return { path: f.path, score: +sc.toFixed(2), symbols: [...new Set(matched)].slice(0, 6), why };
    }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
    return out;
  }

  /** Requests chunk indexing for paths that lack fresh chunks; classifies files as reused / created / regenerated. */
  private async ensure(repo: Repository, branch: Branch, sha: string, paths: string[], taskId: string | undefined, idx: IndexingSummary,
    acc: { reused: string[]; created: string[]; regenerated: string[]; failed: Array<{ path: string; error: string }>; excluded: Array<{ path: string; reason: string }> }, progress: ProgressFn) {
    if (!paths.length) return;
    const cov = await this.indexer.coverage(repo, branch, sha, paths);
    acc.reused.push(...cov.fresh.filter((p) => !acc.reused.includes(p)));
    for (const m of cov.missing) acc.excluded.push({ path: m, reason: 'not present at this commit' });
    if (!cov.needs.length) { await progress(`All ${cov.fresh.length} relevant file(s) already have valid chunks, nothing to index`); return; }
    const had = new Set((await this.prisma.codeChunk.findMany({ where: { branchId: branch.id, filePath: { in: cov.needs.map((n) => n.path) } }, select: { filePath: true }, distinct: ['filePath'] })).map((c) => c.filePath));
    await progress(`On-demand indexing of ${cov.needs.length} file(s): ${cov.needs.map((n) => n.path).join(', ')}; ${cov.fresh.length} reused`);
    const job = await this.jobs.run({ repoId: repo.id, branchId: branch.id, kind: 'ensure_chunks', commitSha: sha, payload: { paths: cov.needs.map((n) => n.path) }, taskId }, progress);
    const st: any = job.stats ?? {};
    idx.jobs.push({ id: job.id, kind: job.kind, status: job.status });
    for (const k of ['llmCalls', 'embeddingsComputed', 'embeddingsReused', 'chunksAdded', 'chunksModified', 'chunksUnchanged', 'chunksDeleted', 'chunksRenamed', 'tokensIn', 'tokensOut'] as const) (idx as any)[k] += st[k] ?? 0;
    idx.ms += st.ms ?? 0;
    if (job.status === 'FAILED') { for (const n of cov.needs) { acc.failed.push({ path: n.path, error: job.error ?? 'indexing failed' }); acc.excluded.push({ path: n.path, reason: `indexing failed: ${(job.error ?? '').slice(0, 120)}` }); } await progress(`Indexing job failed (${job.error}); these files are excluded rather than served stale`); return; }
    for (const n of cov.needs) (had.has(n.path) ? acc.regenerated : acc.created).push(n.path);
  }
}
