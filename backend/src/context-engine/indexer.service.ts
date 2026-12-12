import { Inject, Injectable } from '@nestjs/common';
import { Branch, Prisma, Repository } from '@prisma/client';
import { AppConfig, CONFIG } from '../config/config';
import { PrismaService } from '../database/prisma.service';
import { GitService } from '../git/git.service';
import { EmbeddingService } from '../embeddings/embedding.service';
import { sha256 } from '../common/hash';
import { AST_LANGUAGES, profileRepo } from './scanner/scanner';
import { TsExtractor } from './extractor/ts-extractor';
import { ExtractedFile } from './extractor/types';
import { SemanticService } from './semantic/semantic.service';
import { ContextStore, Tx } from './store/context-store';
import { BranchService } from './branch.service';
import { FileInput, GitSource, TreeEntry } from './git-source';
import { Matched, NewChunk, OldChunk, buildChunks, embeddingText, reconcile, semanticKeyOf, stableIdOf } from './chunker';
import { ChangeSet, FileSemantics, ProgressFn } from './context.types';

export const EXTRACTION_VERSION = 1;
/** Languages without an AST extractor still get one module-level chunk covering the whole file. */
const moduleOnly = (f: FileInput): NewChunk => ({ kind: 'module', symbolName: f.path, qualifiedName: '<module>', parentQualifiedName: null, signature: `module ${f.path}`, startLine: 1, endLine: Math.max(1, f.content.split('\n').length), startOffset: 0, endOffset: f.content.length, sourceHash: f.hash });

export interface StageFile { input: FileInput; extracted: ExtractedFile | null; extractError?: string }
export interface JobCtx { progress: ProgressFn; stats: IndexStats }
export interface IndexStats {
  llmCalls: number; semanticReused: number; semanticGenerated: number; semanticUnavailable: number;
  embeddingsComputed: number; embeddingsReused: number; embeddingMs: number;
  chunksUnchanged: number; chunksModified: number; chunksAdded: number; chunksDeleted: number; chunksRenamed: number;
  filesStructured: number; filesDeleted: number; filesReusedFresh: number; filesChunked: number; failed: Array<{ path: string; error: string }>;
  change: ChangeSet;
}
export const newStats = (): IndexStats => ({ llmCalls: 0, semanticReused: 0, semanticGenerated: 0, semanticUnavailable: 0, embeddingsComputed: 0, embeddingsReused: 0, embeddingMs: 0, chunksUnchanged: 0, chunksModified: 0, chunksAdded: 0, chunksDeleted: 0, chunksRenamed: 0, filesStructured: 0, filesDeleted: 0, filesReusedFresh: 0, filesChunked: 0, failed: [], change: { direct: [], structural: [], semanticOnly: [] } });

export async function pMap<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

interface ChunkPlan { matched: Array<Matched & { semanticKey: string; embeddingKey: string }>; deleted: OldChunk[] }

/**
 * Branch-aware index maintenance. Three layers with different laws:
 *  - inventory (files/symbols/edges): deterministic, cheap, repo-wide, updated atomically per snapshot;
 *  - chunks: built ON DEMAND for relevant files only, reconciled (not rebuilt) when files change;
 *  - semantics/embeddings: content-addressed caches, generated in a staging phase that never touches live chunk rows.
 * Everything reads committed content from git objects, so uncommitted user changes are never read or modified.
 */
@Injectable()
export class IndexerService {
  private extractor = new TsExtractor();
  constructor(private prisma: PrismaService, private git: GitService, private source: GitSource, private semantic: SemanticService, private store: ContextStore,
    private embeddings: EmbeddingService, private branches: BranchService, @Inject(CONFIG) private cfg: AppConfig) {}

  get gen() { return this.cfg.CONTEXT_GENERATION_VERSION; }

  // ================================================================== inventory (structural, atomic)

  /** Brings the branch inventory to `sha` (bootstrap, external-change repair, branch creation). One atomic snapshot activation. */
  async reconcileInventory(repo: Repository, branch: Branch, sha: string, ctx: JobCtx) {
    const snapshot = await this.prisma.repositorySnapshot.create({ data: { repoId: repo.id, branchId: branch.id, commitSha: sha, kind: branch.lastIndexedSha ? 'incremental' : 'bootstrap', parentSnapshotId: branch.activeSnapshotId } });
    try {
      const { entries, skipped } = await this.source.list(repo.localPath, sha);
      const db = await this.prisma.file.findMany({ where: { branchId: branch.id, active: true } });
      const dbMap = new Map(db.map((f) => [f.path, f]));
      const blobOf = (f: (typeof db)[number]) => (f.facts as any)?.blobSha as string | undefined;
      const toRead = entries.filter((e) => { const d = dbMap.get(e.path); return !d || blobOf(d) !== e.blob || d.freshness === 'FAILED'; });
      const present = new Set(entries.map((e) => e.path));
      const deletes = db.filter((d) => !present.has(d.path)).map((d) => d.path);
      await ctx.progress(`Inventory @ ${sha.slice(0, 8)} on ${branch.name}: ${entries.length} indexable files, ${toRead.length} new/changed, ${deletes.length} deleted, ${entries.length - toRead.length} unchanged (${skipped.length} skipped)`);
      const { files } = await this.source.read(repo.localPath, toRead);
      const staged = files.map((f) => this.stage(f));
      const hashChanged = staged.filter((s) => dbMap.get(s.input.path)?.contentHash !== s.input.hash || dbMap.get(s.input.path)?.freshness === 'FAILED');
      const failed = staged.filter((s) => s.extractError).map((s) => ({ path: s.input.path, error: s.extractError! }));
      ctx.stats.failed.push(...failed);
      await this.prisma.$transaction(async (tx) => {
        const old = await this.oldForChange(tx, branch.id, staged);
        for (const s of staged) await this.applyStructural(tx, repo, branch, sha, s);
        await this.applyDeletes(tx, branch.id, deletes);
        await this.store.relink(repo.id, branch.id, tx);
        ctx.stats.change = await this.classify(tx, branch.id, staged, old);
        await tx.file.updateMany({ where: { branchId: branch.id, active: true, freshness: 'FRESH' }, data: { indexedCommitSha: sha } });
        if (!failed.length) await this.activate(tx, repo, branch, sha, snapshot.id);
        await tx.repositorySnapshot.update({ where: { id: snapshot.id }, data: { status: failed.length ? 'FAILED' : 'VERIFIED', fileCount: entries.length, completedAt: new Date(), error: failed.length ? `${failed.length} file(s) failed to parse` : null, stats: { files: entries.length, changed: hashChanged.length, deleted: deletes.length, skipped: skipped.length, failed } as any } });
      }, { timeout: 300_000, maxWait: 20_000 });
      ctx.stats.filesStructured += toRead.length; ctx.stats.filesDeleted += deletes.length;
      if (failed.length) throw new Error(`${failed.length} file(s) failed structural extraction: ${failed[0].path}: ${failed[0].error}`);
      return { snapshotId: snapshot.id, files: entries.length, changed: toRead.length, deleted: deletes.length };
    } catch (e: any) {
      await this.prisma.repositorySnapshot.updateMany({ where: { id: snapshot.id, status: 'BUILDING' }, data: { status: 'FAILED', error: e.message.slice(0, 500), completedAt: new Date() } });
      throw e;
    }
  }

  // ================================================================== on-demand chunks

  /** Which of the given paths already have valid, fresh chunks at `sha`? (No LLM, no embedding, no file reads except the tree listing.) */
  async coverage(repo: Repository, branch: Branch, sha: string, paths: string[]): Promise<{ fresh: string[]; needs: TreeEntry[]; missing: string[] }> {
    const { entries } = await this.source.list(repo.localPath, sha);
    const byPath = new Map(entries.map((e) => [e.path, e]));
    const files = await this.prisma.file.findMany({ where: { branchId: branch.id, path: { in: paths }, active: true }, select: { path: true, contentHash: true, facts: true, freshness: true } });
    const fileMap = new Map(files.map((f) => [f.path, f]));
    const chunks = await this.prisma.codeChunk.findMany({ where: { branchId: branch.id, filePath: { in: paths } }, select: { filePath: true, kind: true, fileHash: true, extractionVersion: true, semantic: { select: { version: true } }, embedding: { select: { model: true, modelVersion: true } } } });
    const byFile = new Map<string, typeof chunks>();
    for (const c of chunks) (byFile.get(c.filePath) ?? byFile.set(c.filePath, []).get(c.filePath)!).push(c);
    const fresh: string[] = []; const needs: TreeEntry[] = []; const missing: string[] = [];
    for (const p of paths) {
      const e = byPath.get(p); if (!e) { missing.push(p); continue; }
      const f = fileMap.get(p); const cs = byFile.get(p) ?? [];
      const ok = !!f && f.freshness === 'FRESH' && (f.facts as any)?.blobSha === e.blob && cs.length > 0 && cs.some((c) => c.kind === 'module')
        && cs.every((c) => c.fileHash === f.contentHash && c.extractionVersion === EXTRACTION_VERSION && c.semantic?.version === this.gen && c.embedding?.model === this.embeddings.model && c.embedding?.modelVersion === this.embeddings.version);
      (ok ? fresh : needs).push(ok ? (p as any) : e);
    }
    return { fresh, needs, missing };
  }

  /** Builds/reconciles chunks (and refreshes structure) for the given tree entries. Failure leaves live data untouched. */
  async indexFiles(repo: Repository, branch: Branch, sha: string, entries: TreeEntry[], ctx: JobCtx, renames: Record<string, string> = {}) {
    if (!entries.length) return;
    const { files } = await this.source.read(repo.localPath, entries);
    const staged = files.map((f) => this.stage({ ...f, renamedFrom: renames[f.path] }));
    const bad = staged.filter((s) => s.extractError);
    ctx.stats.failed.push(...bad.map((s) => ({ path: s.input.path, error: s.extractError! })));
    const good = staged.filter((s) => !s.extractError);
    const plan = await this.stageChunks(repo, branch, sha, good, [], ctx);          // LLM + embeddings: may throw → nothing applied
    await this.prisma.$transaction(async (tx) => {
      const old = await this.oldForChange(tx, branch.id, good);
      const ids = new Map<string, string>();
      for (const s of staged) ids.set(s.input.path, await this.applyStructural(tx, repo, branch, sha, s));
      await this.applyChunks(tx, repo, branch, sha, plan, ids, good);
      await this.store.relink(repo.id, branch.id, tx);
      const ch = await this.classify(tx, branch.id, good, old);
      ctx.stats.change.direct.push(...ch.direct); ctx.stats.change.structural.push(...ch.structural); ctx.stats.change.semanticOnly.push(...ch.semanticOnly);
    }, { timeout: 300_000, maxWait: 20_000 });
    ctx.stats.filesChunked += good.length; ctx.stats.filesStructured += good.length;
    if (bad.length) throw new Error(`${bad.length} file(s) failed extraction: ${bad[0].input.path}: ${bad[0].extractError}`);
  }

  /**
   * Publisher-triggered incremental update for exactly the pushed diff. Stage everything first; one transaction applies structure,
   * chunk reconciliation (only for files that already had chunks) and snapshot activation — or nothing at all.
   */
  async pushSync(repo: Repository, branch: Branch, baseSha: string, sha: string, changes: Array<{ status: string; path: string; oldPath?: string }>, ctx: JobCtx) {
    const snapshot = await this.prisma.repositorySnapshot.create({ data: { repoId: repo.id, branchId: branch.id, commitSha: sha, kind: 'sync', parentSnapshotId: branch.activeSnapshotId } });
    try {
      const { entries } = await this.source.list(repo.localPath, sha);
      const byPath = new Map(entries.map((e) => [e.path, e]));
      const upsertPaths = changes.filter((c) => c.status !== 'D').map((c) => c.path).filter((p) => byPath.has(p));
      const deletes = [...changes.filter((c) => c.status === 'D').map((c) => c.path), ...changes.filter((c) => c.status === 'R' && c.oldPath).map((c) => c.oldPath!)];
      const renames: Record<string, string> = Object.fromEntries(changes.filter((c) => c.status === 'R' && c.oldPath).map((c) => [c.path, c.oldPath!]));
      const { files } = await this.source.read(repo.localPath, upsertPaths.map((p) => byPath.get(p)!));
      const staged = files.map((f) => this.stage({ ...f, renamedFrom: renames[f.path] }));
      const failedExtract = staged.filter((s) => s.extractError);
      if (failedExtract.length) throw new Error(`extraction failed: ${failedExtract[0].input.path}: ${failedExtract[0].extractError}`);
      // lazy coverage rule: reconcile chunks only for files that were already indexed (new/uncovered files stay inventory-only until relevant)
      const covered = new Set((await this.prisma.codeChunk.findMany({ where: { branchId: branch.id, filePath: { in: [...upsertPaths, ...Object.values(renames), ...deletes] } }, select: { filePath: true }, distinct: ['filePath'] })).map((c) => c.filePath));
      const toChunk = staged.filter((s) => !s.extractError && (covered.has(s.input.path) || (s.input.renamedFrom && covered.has(s.input.renamedFrom))));
      await ctx.progress(`Push sync ${baseSha.slice(0, 8)}..${sha.slice(0, 8)}: ${upsertPaths.length} files upserted, ${deletes.length} removed/renamed; ${toChunk.length} had chunks and will be reconciled`);
      const plan = await this.stageChunks(repo, branch, sha, toChunk, deletes, ctx);
      await this.prisma.$transaction(async (tx) => {
        const old = await this.oldForChange(tx, branch.id, staged);
        const ids = new Map<string, string>();
        for (const s of staged) ids.set(s.input.path, await this.applyStructural(tx, repo, branch, sha, s));
        await this.applyChunks(tx, repo, branch, sha, plan, ids, toChunk);
        await this.applyDeletes(tx, branch.id, deletes);
        await this.store.relink(repo.id, branch.id, tx);
        ctx.stats.change = await this.classify(tx, branch.id, staged, old);
        await tx.file.updateMany({ where: { branchId: branch.id, active: true, freshness: 'FRESH' }, data: { indexedCommitSha: sha } });
        await this.activate(tx, repo, branch, sha, snapshot.id);
        await tx.repositorySnapshot.update({ where: { id: snapshot.id }, data: { status: 'VERIFIED', fileCount: upsertPaths.length, completedAt: new Date(), stats: { upserted: upsertPaths.length, deleted: deletes.length, chunked: toChunk.length, change: ctx.stats.change } as any } });
      }, { timeout: 300_000, maxWait: 20_000 });
      ctx.stats.filesStructured += staged.length; ctx.stats.filesChunked += toChunk.length; ctx.stats.filesDeleted += deletes.length;
      return { snapshotId: snapshot.id };
    } catch (e: any) {
      await this.prisma.repositorySnapshot.updateMany({ where: { id: snapshot.id, status: 'BUILDING' }, data: { status: 'FAILED', error: e.message.slice(0, 500), completedAt: new Date() } });
      throw e;      // last-known-good snapshot stays active; the job decides retry vs failed
    }
  }

  // ================================================================== staging (no live rows are touched)

  stage(input: FileInput): StageFile {
    try { return { input, extracted: AST_LANGUAGES.has(input.language) ? this.extractor.extract(input.path, input.content) : null }; }
    catch (e: any) { return { input, extracted: null, extractError: `extract: ${e.message}` }; }
  }

  private async stageChunks(repo: Repository, branch: Branch, sha: string, staged: StageFile[], extraOldPaths: string[], ctx: JobCtx): Promise<ChunkPlan> {
    const gen = this.gen;
    const oldPaths = [...new Set([...staged.map((s) => s.input.path), ...staged.flatMap((s) => (s.input.renamedFrom ? [s.input.renamedFrom] : [])), ...extraOldPaths])];
    const old = (await this.prisma.codeChunk.findMany({ where: { branchId: branch.id, filePath: { in: oldPaths } } })) as unknown as OldChunk[];
    const plans = staged.map((s) => ({ path: s.input.path, renamedFrom: s.input.renamedFrom, chunks: s.extracted ? buildChunks(s.extracted) : [moduleOnly(s.input)] }));
    const { matched, deleted } = reconcile(plans, old);
    for (const m of matched) { if (m.op === 'unchanged') ctx.stats.chunksUnchanged++; else if (m.op === 'modified') ctx.stats.chunksModified++; else if (m.op === 'added') ctx.stats.chunksAdded++; else ctx.stats.chunksRenamed++; }
    ctx.stats.chunksDeleted += deleted.length;

    // semantics: content-addressed lookup, LLM only for misses
    const keyOf = (m: Matched) => semanticKeyOf(m.n.sourceHash, gen, m.n.kind);
    const keys = [...new Set(matched.map(keyOf))];
    const have = new Map((await this.prisma.semanticContext.findMany({ where: { key: { in: keys } } })).map((r) => [r.key, r.data as Record<string, any>]));
    const stagedByPath = new Map(staged.map((s) => [s.input.path, s]));
    const missingByFile = new Map<string, Matched[]>();
    for (const m of matched) if (!have.has(keyOf(m))) (missingByFile.get(m.path) ?? missingByFile.set(m.path, []).get(m.path)!).push(m);
    ctx.stats.semanticReused += matched.filter((m) => have.has(keyOf(m))).length;
    await pMap([...missingByFile.entries()], this.cfg.LLM_CONCURRENCY, async ([p, ms]) => {
      const s = stagedByPath.get(p)!;
      const wantModule = ms.some((m) => m.n.kind === 'module');
      const symbols = [...new Set(ms.filter((m) => m.n.kind !== 'module').map((m) => m.n.qualifiedName))];
      const sem: FileSemantics = await this.semantic.describeFile({ repoName: repo.name, frameworks: [], file: { path: p, language: s.input.language, hash: s.input.hash, sizeBytes: s.input.sizeBytes, content: s.input.content }, extracted: s.extracted, targets: { module: wantModule, symbols } });
      ctx.stats.llmCalls++;
      const rows: Array<{ key: string; sourceHash: string; version: number; kind: string; data: any }> = [];
      for (const m of ms) {
        let data: Record<string, any>;
        if (m.n.kind === 'module') { const { symbols: _s, ...mod } = sem; data = mod; }
        else { const d = sem.symbols.find((x) => x.qualifiedName === m.n.qualifiedName); if (d) { const { qualifiedName: _q, ...rest } = d; data = rest; } else { data = { unavailable: true }; ctx.stats.semanticUnavailable++; } }
        const key = keyOf(m); have.set(key, data);
        rows.push({ key, sourceHash: m.n.sourceHash, version: gen, kind: m.n.kind, data });
        ctx.stats.semanticGenerated++;
      }
      // staged in the content-addressed cache: invisible to retrieval until a chunk row references it inside the activation transaction
      await this.prisma.semanticContext.createMany({ data: rows.map((r) => ({ ...r, llmModel: null })), skipDuplicates: true });
      await ctx.progress(`Described ${p} (${ms.length} chunk${ms.length > 1 ? 's' : ''})`);
    });

    // embeddings: content-addressed; only unseen text is embedded
    const texts = matched.map((m) => embeddingText({ kind: m.n.kind, qualifiedName: m.n.qualifiedName, path: m.path, signature: m.n.signature }, have.get(keyOf(m)) ?? null));
    const emb = await this.embeddings.ensure(texts);
    ctx.stats.embeddingsComputed += emb.stats.computed; ctx.stats.embeddingsReused += emb.stats.reused; ctx.stats.embeddingMs += emb.stats.ms;
    return { matched: matched.map((m, i) => ({ ...m, semanticKey: keyOf(m), embeddingKey: emb.keys[i] })), deleted };
  }

  // ================================================================== apply (inside a transaction)

  private async applyStructural(tx: Tx, repo: Repository, branch: Branch, sha: string, s: StageFile): Promise<string> {
    const { input: f, extracted: x } = s;
    const data = {
      language: f.language, contentHash: f.hash, sizeBytes: f.sizeBytes, imports: (x?.imports ?? []) as any, exports: (x?.exports ?? []) as any, exportsHash: x?.exportsHash ?? null,
      facts: { ...(x?.facts ?? { refs: [], interactions: { db: [], api: [], external: [] } }), blobSha: f.blobSha } as any,
      indexedCommitSha: sha, freshness: s.extractError ? ('FAILED' as const) : ('FRESH' as const), lastError: s.extractError ?? null, active: true, lastIndexedAt: new Date(),
    };
    const file = await tx.file.upsert({ where: { branchId_path: { branchId: branch.id, path: f.path } }, create: { repoId: repo.id, branchId: branch.id, path: f.path, ...data }, update: data });
    const present = new Set<string>();
    for (const sym of x?.symbols ?? []) {
      present.add(sym.qualifiedName);
      const sd = { name: sym.name, kind: sym.kind, signature: sym.signature, params: sym.params as any, returnType: sym.returnType, startLine: sym.startLine, endLine: sym.endLine, exported: sym.exported, parentName: sym.parentName, signatureHash: sym.signatureHash, bodyHash: sym.bodyHash, decorators: sym.decorators as any, active: true, lastIndexedAt: new Date() };
      await tx.symbol.upsert({ where: { fileId_qualifiedName: { fileId: file.id, qualifiedName: sym.qualifiedName } }, create: { repoId: repo.id, branchId: branch.id, fileId: file.id, qualifiedName: sym.qualifiedName, ...sd }, update: sd });
    }
    await tx.symbol.updateMany({ where: { fileId: file.id, active: true, qualifiedName: { notIn: [...present] } }, data: { active: false } });
    return file.id;
  }

  private async applyChunks(tx: Tx, repo: Repository, branch: Branch, sha: string, plan: ChunkPlan, fileIds: Map<string, string>, staged: StageFile[]) {
    const hashOf = new Map(staged.map((s) => [s.input.path, s.input.hash]));
    const stats = { n: 0 };
    // 1) remove vanished chunks first so renamed/added rows can take their identities
    if (plan.deleted.length) await tx.codeChunk.deleteMany({ where: { id: { in: plan.deleted.map((d) => d.id) } } });
    // 2) update in place: unchanged (positions/hash only), modified, renamed/moved (identity continues)
    const added = plan.matched.filter((m) => m.op === 'added');
    for (const m of plan.matched.filter((m) => m.op !== 'added')) {
      await tx.codeChunk.update({ where: { id: m.old!.id }, data: {
        fileId: fileIds.get(m.path)!, filePath: m.path, kind: m.n.kind, symbolName: m.n.symbolName, qualifiedName: m.n.qualifiedName, parentQualifiedName: m.n.parentQualifiedName, signature: m.n.signature,
        startLine: m.n.startLine, endLine: m.n.endLine, startOffset: m.n.startOffset, endOffset: m.n.endOffset, sourceHash: m.n.sourceHash, fileHash: hashOf.get(m.path)!,
        semanticKey: m.semanticKey, embeddingKey: m.embeddingKey, commitSha: sha, extractionVersion: EXTRACTION_VERSION, renamedFrom: m.op === 'renamed' ? `${m.old!.filePath}#${m.old!.qualifiedName}` : undefined,
      } });
      stats.n++;
    }
    // 3) create new chunks with deterministic stable identities
    const takenStable = new Set((await tx.codeChunk.findMany({ where: { branchId: branch.id }, select: { stableId: true } })).map((c) => c.stableId));
    for (const m of added) {
      let stableId = stableIdOf(repo.id, m.path, m.n.kind, m.n.qualifiedName);
      if (takenStable.has(stableId)) stableId = sha256(`${stableId}|${m.n.sourceHash}`).slice(0, 40);
      takenStable.add(stableId);
      await tx.codeChunk.create({ data: {
        repoId: repo.id, branchId: branch.id, fileId: fileIds.get(m.path)!, filePath: m.path, kind: m.n.kind, symbolName: m.n.symbolName, qualifiedName: m.n.qualifiedName, parentQualifiedName: m.n.parentQualifiedName, stableId, signature: m.n.signature,
        startLine: m.n.startLine, endLine: m.n.endLine, startOffset: m.n.startOffset, endOffset: m.n.endOffset, sourceHash: m.n.sourceHash, fileHash: hashOf.get(m.path)!, semanticKey: m.semanticKey, embeddingKey: m.embeddingKey, commitSha: sha, extractionVersion: EXTRACTION_VERSION,
      } });
    }
  }

  private async applyDeletes(tx: Tx, branchId: string, paths: string[]) {
    if (!paths.length) return;
    const files = await tx.file.findMany({ where: { branchId, path: { in: paths }, active: true }, select: { id: true } });
    const ids = files.map((f) => f.id);
    if (!ids.length) return;
    await tx.codeChunk.deleteMany({ where: { fileId: { in: ids } } });
    await tx.dependency.deleteMany({ where: { OR: [{ fromFileId: { in: ids } }, { toFileId: { in: ids } }] } });
    await tx.symbol.updateMany({ where: { fileId: { in: ids } }, data: { active: false } });
    await tx.file.updateMany({ where: { id: { in: ids } }, data: { active: false } });
  }

  private async activate(tx: Tx, repo: Repository, branch: Branch, sha: string, snapshotId: string) {
    await tx.branch.update({ where: { id: branch.id }, data: { lastIndexedSha: sha, activeSnapshotId: snapshotId, headSha: sha } });
    if (branch.name === repo.defaultBranch) await tx.repository.update({ where: { id: repo.id }, data: { latestIndexedSha: sha } });
  }

  /** Counterpart of the old dependency-aware invalidation: reports (does not force) which files are directly / structurally / only-body impacted. */
  private async oldForChange(tx: Tx, branchId: string, staged: StageFile[]) {
    const rows = await tx.file.findMany({ where: { branchId, path: { in: staged.map((s) => s.input.path) } }, include: { symbols: { where: { active: true } } } });
    return new Map(rows.map((r) => [r.path, r]));
  }
  private async classify(tx: Tx, branchId: string, staged: StageFile[], old: Awaited<ReturnType<IndexerService['oldForChange']>>): Promise<ChangeSet> {
    const res: ChangeSet = { direct: [], structural: [], semanticOnly: [] };
    const publicChanged: Array<{ path: string; names: Set<string> }> = [];
    for (const s of staged) {
      const o = old.get(s.input.path);
      if (!o || o.contentHash === s.input.hash) continue;
      res.direct.push(s.input.path);
      if (!s.extracted) continue;
      if (o.exportsHash !== s.extracted.exportsHash) {
        const names = new Set<string>();
        const oldS = new Map(o.symbols.map((x) => [x.qualifiedName, x.signatureHash])); const newS = new Map(s.extracted.symbols.map((x) => [x.qualifiedName, x.signatureHash]));
        for (const [q, h] of oldS) if (newS.get(q) !== h) names.add(q.split('.')[0]);
        for (const [q, h] of newS) if (oldS.get(q) !== h) names.add(q.split('.')[0]);
        publicChanged.push({ path: s.input.path, names });
      } else res.semanticOnly.push(s.input.path);
    }
    if (publicChanged.length) {
      const files = await tx.file.findMany({ where: { branchId, path: { in: publicChanged.map((c) => c.path) } }, select: { id: true, path: true } });
      const names = new Map(files.map((f) => [f.id, publicChanged.find((c) => c.path === f.path)!.names]));
      const deps = await tx.dependency.findMany({ where: { branchId, toFileId: { in: files.map((f) => f.id) }, fromFile: { active: true, path: { notIn: res.direct } } }, include: { fromFile: { select: { path: true } }, toSymbol: { select: { qualifiedName: true } } } });
      const hit = new Set<string>();
      for (const d of deps) {
        const n = names.get(d.toFileId!)!;
        if (d.kind === 'imports') { const im = (d.detail ?? '').split(',').filter(Boolean); if (!im.length || im.some((x) => x === '*' || x === 'default' || x === 're-export' || n.has(x))) hit.add(d.fromFile.path); }
        else if (!d.toSymbol || n.has(d.toSymbol.qualifiedName.split('.')[0]) || (d.detail ?? '').startsWith('unresolved')) hit.add(d.fromFile.path);
      }
      res.structural = [...hit];
    }
    return res;
  }

  // ================================================================== architecture summary (from module-level chunk semantics)

  async refreshArchitecture(repo: Repository, branch: Branch, sha: string) {
    const mods = await this.prisma.codeChunk.findMany({ where: { branchId: branch.id, kind: 'module', file: { active: true } }, include: { semantic: true, file: { select: { path: true, exports: true } } } });
    const allFiles = await this.prisma.file.findMany({ where: { branchId: branch.id, active: true }, select: { path: true, exports: true } });
    if (!allFiles.length) return;
    const purposes = new Map(mods.map((m) => [m.filePath, (m.semantic?.data as any)?.purpose as string | undefined]));
    const profile = profileRepo('/nonexistent', allFiles.map((f) => ({ path: f.path, language: 'x' })));
    const arch = await this.semantic.describeArchitecture({ repoName: repo.name, frameworks: [], scripts: {}, files: allFiles.map((f) => ({ path: f.path, purpose: purposes.get(f.path) ?? `exports: ${((f.exports as any[]) ?? []).map((e) => e.name).slice(0, 6).join(', ')}` })) });
    const hash = sha256(allFiles.map((f) => f.path).sort().join('\n'));
    await this.prisma.contextEntry.deleteMany({ where: { branchId: branch.id, scope: 'REPO', contextType: 'repo_architecture' } });
    await this.prisma.contextEntry.create({ data: { repoId: repo.id, branchId: branch.id, scope: 'REPO', contextType: 'repo_architecture', contentHash: hash, commitSha: sha, generationVersion: this.gen, data: { ...arch, profile } as any } });
  }
}
