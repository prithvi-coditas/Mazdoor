import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { makeFixtureRepo, git } from './support/fixture-repo';
import { makeHarness } from './support/harness';
import { maskName } from '../src/context-engine/extractor/ts-extractor';

jest.setTimeout(180_000);

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

describe('On-demand, branch-aware chunk index (real Postgres + pgvector, real embedding model)', () => {
  let h: Awaited<ReturnType<typeof makeHarness>>;
  let fx: ReturnType<typeof makeFixtureRepo>;
  let repo: any; let main: any;
  const write = (rel: string, content: string) => { fs.mkdirSync(path.dirname(path.join(fx.dir, rel)), { recursive: true }); fs.writeFileSync(path.join(fx.dir, rel), content); };
  const read = (rel: string) => fs.readFileSync(path.join(fx.dir, rel), 'utf8');
  const commit = (msg: string) => { git(fx.dir, 'add', '-A'); git(fx.dir, 'commit', '-m', msg); return git(fx.dir, 'rev-parse', 'HEAD'); };
  const head = () => git(fx.dir, 'rev-parse', 'HEAD');
  const embCount = () => h.prisma.embedding.count();
  const chunks = (branchId = main.id, p?: string) => h.prisma.codeChunk.findMany({ where: { branchId, ...(p ? { filePath: p } : {}) }, orderBy: [{ filePath: 'asc' }, { startLine: 'asc' }, { kind: 'asc' }, { qualifiedName: 'asc' }] });
  const reconcile = (branch = main, sha = head()) => h.jobs.run({ repoId: repo.id, branchId: branch.id, kind: 'reconcile', commitSha: sha });
  const ensure = (paths: string[], branch = main, sha = head()) => h.jobs.run({ repoId: repo.id, branchId: branch.id, kind: 'ensure_chunks', commitSha: sha, payload: { paths } });
  const pushSync = (base: string, sha: string, branch = main) => h.sync.syncAfterPublish(repo, branch.name, base, sha);
  const refreshMain = async () => (main = await h.branches.get(main.id));

  beforeEach(() => { h.flaky.failures = 0; h.llmProvider.failFor.clear(); });
  beforeAll(async () => {
    h = await makeHarness();
    fx = makeFixtureRepo();
    repo = await h.prisma.repository.create({ data: { name: 'fixture', localPath: fx.dir, defaultBranch: 'main', activeBranch: 'main' } });
    main = await h.branches.ensure(repo.id, 'main');
  });
  afterAll(async () => { await h.prisma.repository.delete({ where: { id: repo.id } }); fx.cleanup(); await h.close(); });

  it('initial inventory is lightweight: files, symbols, graph — and NO chunks, semantics or embeddings', async () => {
    const embBefore = await embCount();
    const job = await reconcile();
    expect(job.status).toBe('SUCCEEDED');
    const files = await h.prisma.file.findMany({ where: { branchId: main.id, active: true }, orderBy: { path: 'asc' } });
    expect(files.map((f) => f.path)).toEqual(['src/auth/auth.controller.ts', 'src/auth/auth.service.spec.ts', 'src/auth/auth.service.ts', 'src/auth/password.service.ts', 'src/users/user.repository.ts', 'src/util/format.ts', 'src/util/math.ts', 'test/run.js']);
    for (const f of files) expect(f.contentHash).toBe(sha256(fs.readFileSync(path.join(fx.dir, f.path))));   // Node crypto SHA-256 of the committed bytes
    expect((await h.prisma.symbol.count({ where: { branchId: main.id, active: true } }))).toBeGreaterThan(10);
    const edges = (await h.prisma.dependency.findMany({ where: { branchId: main.id, kind: 'calls' }, include: { fromSymbol: true, toSymbol: true } })).map((d) => `${d.fromSymbol?.qualifiedName}->${d.toSymbol?.qualifiedName}`);
    expect(edges).toEqual(expect.arrayContaining(['AuthController.login->AuthService.login', 'AuthService.login->UserRepository.findByEmail', 'AuthService.login->PasswordService.compare']));
    expect(await chunks()).toHaveLength(0);
    expect(await embCount()).toBe(embBefore);
    expect(h.llmProvider.calls.length).toBe(0);
    await refreshMain(); expect(main.lastIndexedSha).toBe(head()); expect(main.activeSnapshotId).toBeTruthy();
    expect((await h.prisma.repositorySnapshot.findUniqueOrThrow({ where: { id: main.activeSnapshotId } })).status).toBe('VERIFIED');
  });

  let firstPkg: any;
  it('first requirement indexes ONLY the relevant files; chunks carry full source references', async () => {
    h.llmProvider.reset();
    firstPkg = await h.retrieval.retrieve(repo, main, 'change how auth login compares password', head());
    const indexed = [...new Set((await chunks()).map((c) => c.filePath))];
    expect(indexed.length).toBeGreaterThan(0); expect(indexed.length).toBeLessThan(8);
    expect(indexed).not.toContain('src/util/format.ts'); expect(indexed).not.toContain('src/util/math.ts');
    expect(h.llmProvider.count('index.file')).toBeLessThanOrEqual(indexed.length);   // one call per newly indexed file, never per repo
    for (const c of await chunks()) {
      const src = read(c.filePath);
      expect(c.branchId).toBe(main.id); expect(c.commitSha).toBe(head()); expect(c.stableId).toHaveLength(40);
      expect(c.sourceHash).toMatch(/^[0-9a-f]{64}$/); expect(c.embeddingKey).toBeTruthy(); expect(c.semanticKey).toBeTruthy();
      if (c.kind === 'function' || c.kind === 'method') expect(sha256(maskName(src.slice(c.startOffset, c.endOffset), c.symbolName))).toBe(c.sourceHash);   // offsets map to the real source slice
      expect(src.slice(0, c.startOffset).split('\n').length).toBe(c.startLine);
    }
    expect(firstPkg.chunks.length).toBeGreaterThan(0); expect(firstPkg.chunks.length).toBeLessThanOrEqual(20);
    for (const k of firstPkg.chunks) { expect(k.path).toBeTruthy(); expect(k.lines[0]).toBeLessThanOrEqual(k.lines[1]); expect(k.why.length).toBeGreaterThan(0); expect(k.sourceHash).toMatch(/^[0-9a-f]{64}$/); expect(k.branch).toBe('main'); }
    expect(new Set(firstPkg.chunks.map((k: any) => k.class))).toContain('direct');
    expect(firstPkg.retrieval.estimatedTokens).toBeLessThanOrEqual(firstPkg.retrieval.limits.tokenBudget);
    expect(firstPkg.retrieval.ms).toBeGreaterThan(0); expect(firstPkg.indexing.embeddingsComputed).toBeGreaterThan(0);
  });

  it('a second request reuses existing chunks and embeddings: zero LLM calls, zero new embeddings', async () => {
    h.llmProvider.reset();
    const embBefore = await embCount(); const computedBefore = h.embeddings.totals.computed; const idsBefore = (await chunks()).map((c) => c.id);
    const pkg = await h.retrieval.retrieve(repo, main, 'auth login password comparison should use a pepper', head());
    expect(h.llmProvider.count('index.file')).toBe(0);
    expect(h.embeddings.totals.computed).toBe(computedBefore);       // only the query itself is embedded, and queries are never stored
    expect(await embCount()).toBe(embBefore);
    expect((await chunks()).map((c) => c.id)).toEqual(idsBefore);
    expect(pkg.indexing.jobs).toHaveLength(0); expect(pkg.freshness.reused.length).toBeGreaterThan(0);
    expect(pkg.chunks.map((c: any) => c.id)).toEqual(expect.arrayContaining(firstPkg.chunks.filter((c: any) => c.class === 'direct').map((c: any) => c.id)));
  });

  it('a new requirement touching previously unindexed code indexes just that code and leaves the rest alone', async () => {
    h.llmProvider.reset();
    const before = new Map((await chunks()).map((c) => [c.id, c.updatedAt.getTime()]));
    const pkg = await h.retrieval.retrieve(repo, main, 'math utilities: add and divide numbers', head());
    expect((await chunks(main.id, 'src/util/math.ts')).length).toBeGreaterThan(3);
    expect(pkg.freshness.created).toContain('src/util/math.ts');
    expect(pkg.chunks.some((c: any) => c.path === 'src/util/math.ts' && c.class === 'direct')).toBe(true);
    for (const c of await chunks()) if (before.has(c.id)) expect(c.updatedAt.getTime()).toBe(before.get(c.id));   // untouched
    expect(h.llmProvider.count('index.file')).toBe(1);
  });

  it('push sync reconciles chunks: one function modified, one added, one deleted, one renamed; the rest untouched', async () => {
    const base = head();
    const prior = new Map((await chunks(main.id, 'src/util/math.ts')).map((c) => [c.qualifiedName, c]));
    h.llmProvider.reset();
    let m = read('src/util/math.ts');
    m = m.replace('return a + b;', 'return a + b + 0; // modified')                         // modified
      .replace(/export function mod[\s\S]*$/, '')                                            // deleted (mod)
      .replace('export function div(', 'export function divide(')                           // renamed (same body)
      + `export function pow(a: number, b: number): number {\n  return a ** b;\n}\n`;         // added
    write('src/util/math.ts', m);
    const sha = commit('math changes');
    const out = await pushSync(base, sha);
    expect(out.status).toBe('VERIFIED'); expect(out.mode).toBe('incremental');
    expect(out.chunks).toMatchObject({ added: 1, modified: 2, deleted: 1, renamed: 1 });      // modified = add() + the module chunk (its export list changed)
    expect(out.chunks.unchanged).toBeGreaterThanOrEqual(2);
    const now = new Map((await chunks(main.id, 'src/util/math.ts')).map((c) => [c.qualifiedName, c]));
    expect([...now.keys()].sort()).toEqual(['<module>', 'add', 'divide', 'mul', 'pow', 'sub']);
    expect(now.has('mod')).toBe(false);
    expect(now.get('divide')!.stableId).toBe(prior.get('div')!.stableId);                    // identity survives the rename
    expect(now.get('divide')!.semanticKey).toBe(prior.get('div')!.semanticKey);               // LLM semantics are reused for a pure rename (no LLM call)
    expect(now.get('divide')!.renamedFrom).toContain('div');
    expect(now.get('sub')!.embeddingKey).toBe(prior.get('sub')!.embeddingKey); expect(now.get('mul')!.semanticKey).toBe(prior.get('mul')!.semanticKey);
    expect(now.get('add')!.sourceHash).not.toBe(prior.get('add')!.sourceHash);
    expect(out.llmCalls).toBe(1);                                                             // one call describes the modified+added chunks of the file
    expect(out.embeddings.computed).toBe(4);                                                  // add (changed) + pow (new) + module shell + divide (new NAME is part of the embedded text) — nothing else
    for (const c of now.values()) { expect(c.commitSha).toBe(sha); expect(c.fileHash).toBe(sha256(read('src/util/math.ts'))); }
    await refreshMain(); expect(main.lastIndexedSha).toBe(sha);
  });

  it('line numbers shifting (no logic change) updates locations without any LLM call or embedding', async () => {
    const base = head(); const prior = new Map((await chunks(main.id, 'src/util/math.ts')).map((c) => [c.qualifiedName, c]));
    h.llmProvider.reset(); const computed = h.embeddings.totals.computed;
    write('src/util/math.ts', `// header comment\n// another line\n// and another\n` + read('src/util/math.ts'));
    const sha = commit('shift lines');
    const out = await pushSync(base, sha);
    expect(out.status).toBe('VERIFIED');
    expect(out.llmCalls).toBe(0); expect(out.embeddings.computed).toBe(0); expect(h.embeddings.totals.computed).toBe(computed);
    expect(out.chunks).toMatchObject({ added: 0, modified: 0, deleted: 0, renamed: 0 });
    const now = new Map((await chunks(main.id, 'src/util/math.ts')).map((c) => [c.qualifiedName, c]));
    for (const [q, c] of now) {
      const p = prior.get(q)!;
      expect(c.id).toBe(p.id); expect(c.embeddingKey).toBe(p.embeddingKey);
      if (q !== '<module>') { expect(c.startLine).toBe(p.startLine + 3); expect(c.startOffset).toBeGreaterThan(p.startOffset); }
      expect(c.fileHash).toBe(sha256(read('src/util/math.ts')));                              // re-validated against the new file hash
    }
  });

  it('unrelated changes (a file with no chunks) preserve every existing embedding', async () => {
    const base = head(); const before = (await chunks()).map((c) => `${c.id}:${c.embeddingKey}:${c.updatedAt.getTime()}`);
    h.llmProvider.reset();
    write('src/util/format.ts', `export const slug = (s: string): string => s.toLowerCase().replace(/\\s+/g, '_');\n`);
    const sha = commit('unrelated');
    const out = await pushSync(base, sha);
    expect(out.status).toBe('VERIFIED'); expect(out.llmCalls).toBe(0); expect(out.embeddings.computed).toBe(0);
    expect((await chunks()).map((c) => `${c.id}:${c.embeddingKey}:${c.updatedAt.getTime()}`)).toEqual(before);
    expect(await chunks(main.id, 'src/util/format.ts')).toHaveLength(0);                       // lazily indexed only when relevant
  });

  it('retrieval never returns stale or deleted chunks', async () => {
    // 1) a modified-but-not-yet-reindexed file: reconcile only (external change), embedder AND llm down → file excluded, not served stale
    const base = head();
    write('src/auth/password.service.ts', read('src/auth/password.service.ts').replace("return 'h:' + plain;", "return 'H:' + plain;"));
    const sha = commit('external edit');
    expect((await reconcile(main, sha)).status).toBe('SUCCEEDED');
    h.flaky.failures = 99; h.llmProvider.failFor.add('src/auth/password.service.ts');
    const pkg = await h.retrieval.retrieve(repo, (await h.branches.get(main.id)), 'password hashing for auth', sha);
    expect(pkg.chunks.some((c) => c.path === 'src/auth/password.service.ts')).toBe(false);
    expect(pkg.excluded.some((e) => e.path === 'src/auth/password.service.ts')).toBe(true);
    expect(pkg.freshness.status).toBe('DEGRADED');
    h.flaky.failures = 0; h.llmProvider.failFor.clear();
    // 2) recovered: refreshed on demand, and what is served has the CURRENT hash
    const pkg2 = await h.retrieval.retrieve(repo, (await h.branches.get(main.id)), 'password hashing for auth', sha);
    const pw = pkg2.chunks.filter((c) => c.path === 'src/auth/password.service.ts');
    expect(pw.length).toBeGreaterThan(0);
    const fileSrc = read('src/auth/password.service.ts');
    for (const c of pw) if (c.kind === 'method') expect(sha256(maskName(fileSrc.slice(c.offsets[0], c.offsets[1]), c.qualifiedName.split('.').pop()!))).toBe(c.sourceHash);
    // 3) deleted symbol never comes back
    expect(pkg2.chunks.some((c) => c.qualifiedName === 'mod')).toBe(false);
    void base;
  });

  it('embedding failure keeps the last known-good snapshot; the durable job retries and the staged semantics are reused', async () => {
    const base = head(); await refreshMain(); const lastGood = main.lastIndexedSha;
    // make sure the base is the active snapshot
    await reconcile(main, base); await refreshMain();
    const goodChunks = (await chunks(main.id, 'src/util/math.ts')).map((c) => `${c.id}:${c.sourceHash}`);
    write('src/util/math.ts', read('src/util/math.ts').replace('return a - b;', 'return a - b - 0;'));
    const sha = commit('edit sub');
    h.llmProvider.reset(); h.flaky.failures = 99;
    const out = await pushSync(base, sha);
    expect(out.status).toBe('FAILED'); expect(out.attempts).toBe(2);
    const job = await h.prisma.indexingJob.findUniqueOrThrow({ where: { id: out.jobId } });
    expect(job.status).toBe('FAILED'); expect(job.error).toMatch(/embedding/);
    await refreshMain(); expect(main.lastIndexedSha).toBe(base); expect(lastGood).toBeTruthy();              // commit NOT considered indexed
    expect((await chunks(main.id, 'src/util/math.ts')).map((c) => `${c.id}:${c.sourceHash}`)).toEqual(goodChunks);   // live chunks untouched
    const snap = await h.prisma.repositorySnapshot.findFirstOrThrow({ where: { branchId: main.id, commitSha: sha, kind: 'sync' } });
    expect(snap.status).toBe('FAILED');
    const llmDuring = h.llmProvider.count('index.file');
    // provider recovers; the same request re-enqueues the SAME job (idempotent) and succeeds without re-describing
    h.flaky.failures = 0; h.llmProvider.reset();
    const retry = await pushSync(base, sha);
    expect(retry.status).toBe('VERIFIED'); expect(retry.jobId).toBe(out.jobId);
    expect(h.llmProvider.count('index.file')).toBe(0);                                                       // semantic results were staged in the content-addressed cache
    expect(llmDuring).toBeGreaterThan(0);
    await refreshMain(); expect(main.lastIndexedSha).toBe(sha);
  });

  it('application restart: a job abandoned mid-run (expired lease) is recovered and completed by a new worker', async () => {
    const base = head(); write('src/util/math.ts', read('src/util/math.ts').replace('return a * b;', 'return b * a;'));
    const sha = commit('edit mul');
    const raw = await h.git.changedFiles(fx.dir, base, sha);
    const job = await h.jobs.enqueue({ repoId: repo.id, branchId: main.id, kind: 'push_sync', commitSha: sha, baseSha: base, payload: { changes: raw } });
    // simulate a worker that claimed the job and died
    await h.prisma.indexingJob.update({ where: { id: job.id }, data: { status: 'RUNNING', lockedBy: 'dead-worker', lockExpiresAt: new Date(Date.now() - 5000), attempts: 1 } });
    const restarted = h.mkJobs();                         // a fresh process
    expect(await restarted.recover()).toBe(1);
    const done = await restarted.waitFor(job.id);
    expect(done.status).toBe('SUCCEEDED'); expect(done.attempts).toBe(2);
    await refreshMain(); expect(main.lastIndexedSha).toBe(sha);
  });

  it('duplicate jobs collapse into one, and concurrent workers never process the same job twice', async () => {
    const base = head(); write('src/util/math.ts', read('src/util/math.ts') + '\n// trailing note\n');
    const sha = commit('trailing'); const changes = await h.git.changedFiles(fx.dir, base, sha);
    const req = { repoId: repo.id, branchId: main.id, kind: 'push_sync' as const, commitSha: sha, baseSha: base, payload: { changes } };
    const [a, b, c] = await Promise.all([h.jobs.enqueue(req), h.jobs.enqueue(req), h.jobs.enqueue(req)]);
    expect(new Set([a.id, b.id, c.id]).size).toBe(1);
    const w2 = h.mkJobs();
    await Promise.all([h.jobs.tick(), w2.tick(), h.jobs.tick(), w2.tick()]);
    const done = await h.jobs.waitFor(a.id);
    expect(done.status).toBe('SUCCEEDED'); expect(done.attempts).toBe(1);
    expect(await h.prisma.indexingEvent.count({ where: { jobId: a.id, type: 'started' } })).toBe(1);
    expect(await h.prisma.indexingJob.count({ where: { dedupeKey: a.dedupeKey } })).toBe(1);
  });

  it('branch isolation + divergence + merge: contexts never contaminate each other; identical content shares embeddings safely', async () => {
    const base = head(); await refreshMain(); expect(main.lastIndexedSha).toBe(base);
    git(fx.dir, 'checkout', '-q', '-b', 'feature');
    write('src/auth/password.service.ts', `export class PasswordService {\n  async compare(plain: string, hash: string): Promise<boolean> { return 'f:' + plain === hash; }\n  hash(plain: string): string { return 'f:' + plain; }\n  extraFeatureOnly(): number { return 7; }\n}\n`);
    write('src/util/math.ts', read('src/util/math.ts').replace(/export function sub[\s\S]*?\n}\n\n/, ''));      // feature deletes sub()
    const featSha = commit('feature work');
    git(fx.dir, 'checkout', '-q', 'main');
    const feature = await h.branches.ensure(repo.id, 'feature');
    expect((await reconcile(feature, featSha)).status).toBe('SUCCEEDED');
    h.llmProvider.reset(); const computed = h.embeddings.totals.computed;
    const ej = await ensure(['src/auth/password.service.ts', 'src/util/math.ts', 'src/auth/auth.service.ts'], feature, featSha);
    expect([ej.status, ej.error]).toEqual(['SUCCEEDED', null]);
    const fMath = await chunks(feature.id, 'src/util/math.ts'); const mMath = await chunks(main.id, 'src/util/math.ts');
    expect(fMath.some((c) => c.qualifiedName === 'sub')).toBe(false); expect(mMath.some((c) => c.qualifiedName === 'sub')).toBe(true);   // no contamination
    expect(new Set([...fMath, ...mMath].map((c) => c.branchId))).toEqual(new Set([feature.id, main.id]));
    // unchanged function bodies on the feature branch reuse main's semantics + embeddings (content-addressed; safe because the key IS the content)
    const fMul = fMath.find((c) => c.qualifiedName === 'mul')!; const mMul = mMath.find((c) => c.qualifiedName === 'mul')!;
    expect(fMul.embeddingKey).toBe(mMul.embeddingKey); expect(fMul.semanticKey).toBe(mMul.semanticKey); expect(fMul.id).not.toBe(mMul.id); expect(fMul.stableId).toBe(mMul.stableId);
    // retrieval per branch returns that branch's code only
    const pf = await h.retrieval.retrieve(repo, feature, 'password hashing compare for auth', featSha);
    const pm = await h.retrieval.retrieve(repo, await h.branches.get(main.id), 'password hashing compare for auth', base);
    const pwHash = (p: any) => p.chunks.filter((c: any) => c.path === 'src/auth/password.service.ts' && c.kind === 'method').map((c: any) => c.sourceHash);
    expect(pwHash(pf).length).toBeGreaterThan(0); expect(pwHash(pm).length).toBeGreaterThan(0);
    expect(pwHash(pf).some((x: string) => pwHash(pm).includes(x))).toBe(false);
    expect(pf.chunks.every((c) => c.branch === 'feature')).toBe(true); expect(pm.chunks.every((c) => c.branch === 'main')).toBe(true);
    expect(pf.chunks.some((c) => c.qualifiedName === 'PasswordService.extraFeatureOnly')).toBe(true);
    expect(pm.chunks.some((c) => c.qualifiedName === 'PasswordService.extraFeatureOnly')).toBe(false);
    expect(h.embeddings.totals.computed - computed).toBeLessThan(fMath.length + 10);

    // divergence: main moves on independently
    write('src/util/format.ts', `export const slug = (s: string): string => s.trim();\n`);
    const mainSha = commit('main diverges');
    expect((await pushSync(base, mainSha)).status).toBe('VERIFIED');
    expect((await h.branches.get(feature.id)).lastIndexedSha).toBe(featSha);                     // feature untouched by main's push

    // merge feature into main → push sync on main brings the feature's chunks over, feature stays as is
    git(fx.dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--no-edit', 'feature');
    const mergeSha = head();
    const merged = await pushSync(mainSha, mergeSha);
    expect(merged.status).toBe('VERIFIED');
    const mPw = await chunks(main.id, 'src/auth/password.service.ts');
    expect(mPw.some((c) => c.qualifiedName === 'PasswordService.extraFeatureOnly')).toBe(true);
    expect((await chunks(main.id, 'src/util/math.ts')).some((c) => c.qualifiedName === 'sub')).toBe(false);   // feature's deletion arrived with the merge
    expect((await chunks(feature.id, 'src/util/math.ts')).some((c) => c.qualifiedName === 'sub')).toBe(false);
    expect((await h.branches.get(main.id)).lastIndexedSha).toBe(mergeSha);
  });

  it('external remote changes are detected before a task by a lightweight ls-remote probe (no fetch, no webhook)', async () => {
    const r = makeFixtureRepo({ remote: true });
    try {
      const probe = await h.git.remoteHead(r.dir, 'main');
      expect(probe).toBe(git(r.dir, 'rev-parse', 'HEAD'));
      const other = path.join(path.dirname(r.dir), 'other'); git(path.dirname(r.dir), 'clone', '-q', r.remote!, other);
      fs.writeFileSync(path.join(other, 'src/util/format.ts'), 'export const slug = (s: string) => s;\n'); git(other, 'add', '-A'); git(other, 'commit', '-m', 'outside'); git(other, 'push', 'origin', 'main');
      const after = await h.git.remoteHead(r.dir, 'main');
      expect(after).not.toBe(probe);                                           // detected without fetching…
      expect(git(r.dir, 'rev-parse', 'HEAD')).toBe(probe);                     // …and without touching the checkout
      expect(await h.git.remoteHead(r.dir, 'does-not-exist')).toBeNull();
    } finally { r.cleanup(); }
  });
});
