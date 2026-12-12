import * as fs from 'fs';
import * as path from 'path';
import { Inject, Injectable } from '@nestjs/common';
import { AppConfig, CONFIG } from '../config/config';
import { PrismaService } from '../database/prisma.service';
import { EventBus } from '../events/event-bus.service';
import { GitService } from '../git/git.service';
import { validateRepoPath } from '../git/path-safety';

export interface RegisterInput { name?: string; localPath?: string; remoteUrl?: string; branch?: string }
const REMOTE_RE = /^(https?:\/\/|ssh:\/\/|git@[\w.-]+:|git:\/\/)[^\s]+$/;

@Injectable()
export class RepositoryService {
  constructor(private prisma: PrismaService, private git: GitService, private bus: EventBus, @Inject(CONFIG) private cfg: AppConfig) {}

  async register(input: RegisterInput) {
    let localPath = input.localPath?.trim();
    const remoteUrl = input.remoteUrl?.trim();
    if (!localPath && !remoteUrl) throw new Error('Provide a local path, a remote URL, or both');
    if (remoteUrl && !REMOTE_RE.test(remoteUrl)) throw new Error('Remote URL must be http(s)://, ssh:// or git@host:path');
    if (!localPath) {
      const slug = (input.name ?? path.basename(remoteUrl!).replace(/\.git$/, '')).replace(/[^\w.-]+/g, '-').slice(0, 40);
      localPath = path.join(this.cfg.workdir, 'repos', `${slug}-${Date.now().toString(36)}`);
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      await this.git.clone(remoteUrl!, localPath);
    }
    const real = validateRepoPath(localPath, [...this.cfg.allowedRoots, this.cfg.workdir]);
    if (!(await this.git.isRepo(real))) throw new Error('Path is not a git repository');
    if (fs.realpathSync(await this.git.topLevel(real)) !== real) throw new Error('Path must be the root of the git repository');
    if (await this.prisma.repository.findUnique({ where: { localPath: real } })) throw new Error('This repository is already registered');
    const detectedRemote = await this.git.remoteUrl(real);
    const activeBranch = await this.git.currentBranch(real);
    if (activeBranch === 'HEAD') throw new Error('Repository is in detached HEAD state; check out a branch first');
    const defaultBranch = input.branch?.trim() || (await this.git.detectDefaultBranch(real));
    const repo = await this.prisma.repository.create({ data: { name: input.name?.trim() || path.basename(real), localPath: real, remoteUrl: detectedRemote ?? remoteUrl ?? null, defaultBranch, activeBranch } });
    await this.bus.emit({ type: 'repo.updated', repoId: repo.id, message: `Repository ${repo.name} registered` });
    return repo;
  }

  /** Unregisters a repository and deletes its stored history and index. The code folder on disk is NEVER touched. */
  async remove(id: string) {
    const repo = await this.prisma.repository.findUniqueOrThrow({ where: { id } });
    const active = await this.prisma.task.count({ where: { repoId: id, status: { in: ['QUEUED', 'RUNNING', 'AWAITING_APPROVAL', 'AWAITING_INTERVENTION'] } } });
    if (active) throw new Error(`Cannot remove: ${active} task(s) are still active for this repository. Cancel them first`);
    await this.prisma.repository.delete({ where: { id } });   // cascades: branches, files, symbols, chunks, snapshots, jobs, tasks, reports
    await this.bus.emit({ type: 'repo.updated', repoId: id, message: `Repository ${repo.name} removed` });
    return { ok: true, name: repo.name, localPath: repo.localPath };
  }

  async list() {
    const repos = await this.prisma.repository.findMany({ orderBy: { registeredAt: 'asc' } });
    const active = await this.prisma.task.findMany({ where: { status: { in: ['QUEUED', 'RUNNING', 'AWAITING_APPROVAL', 'AWAITING_INTERVENTION'] } }, select: { id: true, repoId: true, status: true, currentStage: true } });
    return Promise.all(repos.map(async (r) => {
      const mine = active.filter((t) => t.repoId === r.id);
      const running = mine.find((t) => t.status !== 'QUEUED');
      return { ...r, processing: running ? { taskId: running.id, status: running.status, stage: running.currentStage } : null, queued: mine.filter((t) => t.status === 'QUEUED').length, status: await this.statusOf(r) };
    }));
  }

  /** Cheap, read-only git/index status. Never mutates the checkout. */
  async statusOf(r: { id: string; localPath: string; latestIndexedSha: string | null }) {
    try {
      const [head, dirty] = await Promise.all([this.git.headSha(r.localPath), this.git.dirtyFiles(r.localPath)]);
      const indexState = !r.latestIndexedSha ? 'not_indexed' : r.latestIndexedSha === head ? 'indexed' : 'behind';
      return { state: dirty.length ? 'dirty' : 'clean', head, dirtyFiles: dirty.slice(0, 20), indexState };
    } catch (e: any) { return { state: 'unavailable', error: e.message, head: null, dirtyFiles: [], indexState: 'unknown' }; }
  }

  async get(id: string) {
    const r = await this.prisma.repository.findUniqueOrThrow({ where: { id } });
    return { ...r, status: await this.statusOf(r) };
  }

  async contextSummary(id: string, branchName?: string) {
    const repo = await this.prisma.repository.findUniqueOrThrow({ where: { id } });
    const branches = await this.prisma.branch.findMany({ where: { repoId: id }, orderBy: { createdAt: 'asc' } });
    const branch = branches.find((b) => b.name === (branchName ?? repo.defaultBranch)) ?? branches[0];
    if (!branch) return { branch: null, branches: [], counts: { files: 0, symbols: 0, chunks: 0, embeddings: 0, dependencies: 0, indexedFiles: 0 }, snapshots: [], jobs: [], files: [] };
    const [files, symbols, chunks, deps, snapshots, jobs, emb] = await Promise.all([
      this.prisma.file.findMany({ where: { branchId: branch.id, active: true }, select: { path: true, language: true, freshness: true, contentHash: true, indexedCommitSha: true, lastError: true, _count: { select: { symbols: { where: { active: true } } } } }, orderBy: { path: 'asc' } }),
      this.prisma.symbol.count({ where: { branchId: branch.id, active: true } }),
      this.prisma.codeChunk.findMany({ where: { branchId: branch.id }, select: { filePath: true, kind: true, fileHash: true, embeddingKey: true, semantic: { select: { data: true } } } }),
      this.prisma.dependency.count({ where: { branchId: branch.id } }),
      this.prisma.repositorySnapshot.findMany({ where: { branchId: branch.id }, orderBy: { createdAt: 'desc' }, take: 12 }),
      this.prisma.indexingJob.findMany({ where: { branchId: branch.id }, orderBy: { createdAt: 'desc' }, take: 10 }),
      this.prisma.embedding.count(),
    ]);
    const byFile = new Map<string, typeof chunks>();
    for (const c of chunks) (byFile.get(c.filePath) ?? byFile.set(c.filePath, []).get(c.filePath)!).push(c);
    const rows = files.map((f) => { const cs = byFile.get(f.path) ?? []; const fresh = cs.length > 0 && cs.every((c) => c.fileHash === f.contentHash); const mod = cs.find((c) => c.kind === 'module'); return { path: f.path, language: f.language, freshness: f.freshness, hash: f.contentHash.slice(0, 12), commit: f.indexedCommitSha?.slice(0, 8) ?? null, symbols: f._count.symbols, chunks: cs.length, indexed: fresh, stale: cs.length > 0 && !fresh, purpose: fresh ? (mod?.semantic?.data as any)?.purpose ?? null : null, error: f.lastError }; });
    return { branch: { id: branch.id, name: branch.name, lastIndexedSha: branch.lastIndexedSha, remoteSha: branch.remoteSha }, branches: branches.map((b) => ({ name: b.name, lastIndexedSha: b.lastIndexedSha })),
      counts: { files: files.length, symbols, chunks: chunks.length, embeddings: emb, dependencies: deps, indexedFiles: rows.filter((r) => r.indexed).length }, snapshots, jobs: jobs.map((j) => ({ id: j.id, kind: j.kind, status: j.status, attempts: j.attempts, commitSha: j.commitSha, error: j.error, stats: j.stats, createdAt: j.createdAt })), files: rows };
  }
}
