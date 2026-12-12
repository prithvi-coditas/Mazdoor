import * as fs from 'fs';
import * as path from 'path';
import { git } from './support/fixture-repo';
import { installDefaults, makeApp, makeOrchRepo } from './support/orch';
import { STAGES } from '../src/common/types';
import { ImpactSchema } from '../src/agents/schemas';
import { buildImpactReport } from '../src/agents/risk-policy';
import { CoderAgent } from '../src/agents/coder.agent';

process.env.AGENT_MODE = 'pipeline';   // these suites cover the staged JSON pipeline; agent mode is covered in agent-mode.spec.ts
process.env.MAX_CODER_RETRIES = '1';
process.env.PUBLISH_MODE = 'direct';   // this suite covers the legacy fast-forward flow; branch mode is covered in branch-flow.spec.ts
jest.setTimeout(120_000);

describe('Orchestration (real git, real DB, real test processes, scripted model)', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  const cleanups: Array<() => void> = [];
  beforeAll(async () => { t = await makeApp(); });
  afterAll(async () => { await t.close(); cleanups.forEach((c) => c()); });
  beforeEach(() => { t.llm.reset(); t.llm.handlers = {}; installDefaults(t.llm); });
  const fixture = async (name: string, o?: any) => { const r = makeOrchRepo(name, o); cleanups.push(r.cleanup); const repo = await t.register(r.dir, `${name}-${Date.now()}`); return { ...r, repo }; };
  const worktrees = () => { const d = path.join(t.app.get('APP_CONFIG').workdir, 'worktrees'); return fs.existsSync(d) ? fs.readdirSync(d) : []; };

  it('happy path: all 10 stages run in order, commit is pushed, worktree removed, lock released, index advanced', async () => {
    const f = await fixture('happy');
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('COMPLETED');
    const started = (await t.events(task.id)).filter((e) => e.type === 'stage.started').map((e) => e.stage);
    expect([...new Set(started)]).toEqual([...STAGES]);
    const remoteHead = git(f.remote!, 'rev-parse', 'main');
    expect(remoteHead).toBe(done.commitSha);
    expect(git(f.dir, 'rev-parse', 'HEAD')).toBe(done.commitSha);
    expect(fs.readFileSync(path.join(f.dir, 'src/flag.ts'), 'utf8')).toContain("'ok'");
    expect(git(f.dir, 'branch', '--list', 'factory/*')).toBe('');
    expect(worktrees()).not.toContain(task.id);
    await t.lockFree();
    await t.lockFree();
    const repo = await t.prisma.repository.findUniqueOrThrow({ where: { id: f.repo.id } });
    expect(repo.latestIndexedSha).toBe(done.commitSha);
    const rep: any = (await t.prisma.executionReport.findUniqueOrThrow({ where: { taskId: task.id } })).data;
    expect(rep.tests.status).toBe('PASSED'); expect(rep.filesChanged.map((x: any) => x.path)).toEqual(['src/flag.ts']);
    expect(rep.symbolsChanged).toEqual([{ file: 'src/flag.ts', symbol: 'FLAG', change: 'modified' }]);
    expect(rep.context.initialIndexing).not.toBeNull();
    expect(rep.context.reusedFiles).toBe(0);                       // first task: nothing pre-existed, so nothing counts as reused

    // 2nd request on the same repo: no bootstrap, context reused, only the changed file is re-described after publish
    t.llm.reset();
    t.llm.handlers['coder.*'] = () => ({ summary: 'v2', edits: [{ path: 'src/flag.ts', action: 'write', content: "export const FLAG = 'ok';\nexport const EXTRA = 1;\n" }] });
    const t2 = await t.runner.submit(f.repo.id, 'Set the flag to ok again with a v2 marker');
    const d2 = await t.waitFor(t2.id, t.terminal);
    expect(d2.status).toBe('COMPLETED');
    const rep2: any = (await t.prisma.executionReport.findUniqueOrThrow({ where: { taskId: t2.id } })).data;
    expect(rep2.context.initialIndexing).toBeNull();
    expect(rep2.context.reusedFiles).toBeGreaterThan(0);
    expect(t.llm.count('index.file')).toBe(1);                      // only the file changed by this very task (post-publish sync)
  });

  it('tester failure → detailed feedback to Coder → bounded retry → success', async () => {
    const f = await fixture('retry');
    t.llm.handlers['coder.*'] = (req) => req.prompt.includes('FLAG IS bad')
      ? { summary: 'fixed', edits: [{ path: 'src/flag.ts', action: 'write', content: "export const FLAG = 'ok';\n" }] }
      : { summary: 'first try', edits: [{ path: 'src/flag.ts', action: 'write', content: "export const FLAG = 'bad';\n" }] };
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('COMPLETED'); expect(done.retryCount).toBe(1);
    const runs = await t.prisma.agentRun.findMany({ where: { taskId: task.id, agent: 'tester' }, orderBy: { startedAt: 'asc' } });
    expect(runs.map((r) => (r.output as any).status)).toEqual(['FAILED', 'PASSED']);
    expect(runs.length).toBe(2);
  });

  it('retries exhausted → human intervention; rejecting stops the task, publishes nothing, cleans up', async () => {
    const f = await fixture('exhaust');
    const before = git(f.dir, 'rev-parse', 'HEAD');
    t.llm.handlers['coder.*'] = () => ({ summary: 'always wrong', edits: [{ path: 'src/flag.ts', action: 'write', content: "export const FLAG = 'bad';\n" }] });
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const a = await t.pendingApproval(task.id);
    expect(a.kind).toBe('intervention');
    expect((await t.prisma.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe('AWAITING_INTERVENTION');
    await t.approvals.decide(a.id, 'REJECTED', 'give up');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('FAILED'); expect(done.commitSha).toBeNull();
    expect(git(f.dir, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(f.remote!, 'rev-parse', 'main')).toBe(before);
    expect(fs.readFileSync(path.join(f.dir, 'src/flag.ts'), 'utf8')).toContain("'init'");
    expect(git(f.dir, 'branch', '--list', 'factory/*')).toBe('');
    await t.lockFree();
  });

  it('risky plan blocks the Coder until a human approves', async () => {
    const f = await fixture('risk');
    t.llm.handlers['impact'] = () => ({ riskLevel: 'high', destructiveDatabaseOperation: true, rationale: 'drops a column' });
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const a = await t.pendingApproval(task.id);
    expect(a.kind).toBe('risk'); expect(a.reason).toMatch(/destructive database/i);
    await new Promise((r) => setTimeout(r, 800));
    expect(t.llm.calls.filter((c) => c.purpose.startsWith('coder')).length).toBe(0);      // Coder must not start while pending
    const mid = await t.prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(mid.status).toBe('AWAITING_APPROVAL'); expect((mid.stages as any).coder.status).toBe('PENDING');
    await t.approvals.decide(a.id, 'APPROVED', 'ok, reviewed');
    expect((await t.waitFor(task.id, t.terminal)).status).toBe('COMPLETED');
  });

  it('rejected approval stops the task before any code is written', async () => {
    const f = await fixture('reject');
    t.llm.handlers['impact'] = () => ({ riskLevel: 'high', breakingPublicApi: true });
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const a = await t.pendingApproval(task.id);
    await t.approvals.decide(a.id, 'REJECTED', 'too risky');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('FAILED'); expect(done.error).toMatch(/rejected/i);
    expect(t.llm.calls.filter((c) => c.purpose.startsWith('coder')).length).toBe(0);
  });

  it('infrastructure files force approval even if the model says low risk (deterministic policy floor)', () => {
    const r = buildImpactReport(ImpactSchema.parse({ riskLevel: 'low' }), { summary: 'x', files: [{ path: 'Dockerfile', action: 'modify', reason: '', symbols: [] }, { path: 'src/a.ts', action: 'modify', reason: '', symbols: [] }], apiChanges: [], tests: [], sequence: [], newDependencies: [] } as any, { dependents: [], testsImporting: [] });
    expect(r.approvalRequired).toBe(true); expect(r.approvalReasons.join()).toMatch(/Dockerfile/);
  });

  it('dirty working tree: stops for intervention, never touches the user’s changes, resumes after they are resolved', async () => {
    const f = await fixture('dirty');
    fs.writeFileSync(path.join(f.dir, 'notes.txt'), 'my uncommitted work');
    fs.appendFileSync(path.join(f.dir, 'src/app.ts'), '// wip\n');
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const a = await t.pendingApproval(task.id);
    expect(a.kind).toBe('intervention'); expect(JSON.stringify(a.details)).toContain('notes.txt');
    expect(fs.readFileSync(path.join(f.dir, 'notes.txt'), 'utf8')).toBe('my uncommitted work');
    expect(worktrees()).not.toContain(task.id);
    git(f.dir, 'checkout', '--', 'src/app.ts'); fs.rmSync(path.join(f.dir, 'notes.txt'));   // the human resolves it
    await t.approvals.decide(a.id, 'APPROVED', 'cleaned');
    expect((await t.waitFor(task.id, t.terminal)).status).toBe('COMPLETED');
  });

  it('publishing failure: remote rejects the push → local commit retained, failure reported, context still synced', async () => {
    const f = await fixture('pushfail', { remote: true, rejectPush: true });
    const remoteBefore = git(f.remote!, 'rev-parse', 'main');
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('FAILED'); expect(done.error).toMatch(/Publishing incomplete/);
    expect(done.commitSha).toBeTruthy();
    expect(git(f.dir, 'rev-parse', 'HEAD')).toBe(done.commitSha);               // retained locally
    expect(git(f.remote!, 'rev-parse', 'main')).toBe(remoteBefore);            // remote untouched
    const stages: any = done.stages; expect(stages.publisher.status).toBe('FAILED'); expect(stages.context_sync.status).toBe('COMPLETED');
    const rep: any = (await t.prisma.executionReport.findUniqueOrThrow({ where: { taskId: task.id } })).data;
    expect(rep.publishing.status).toBe('COMMITTED_NOT_PUSHED'); expect(rep.remainingRisks.join()).toMatch(/Not pushed/);
  });

  it('global lock: tasks on two repositories run strictly one after the other', async () => {
    const a = await fixture('lockA'), b = await fixture('lockB');
    const ta = await t.runner.submit(a.repo.id, 'Set the flag to ok');
    const tb = await t.runner.submit(b.repo.id, 'Set the flag to ok');
    expect((await t.prisma.task.findUniqueOrThrow({ where: { id: tb.id } })).status).toBe('QUEUED');
    const da = await t.waitFor(ta.id, t.terminal), db = await t.waitFor(tb.id, t.terminal);
    expect([da.status, db.status]).toEqual(['COMPLETED', 'COMPLETED']);
    expect(db.startedAt!.getTime()).toBeGreaterThanOrEqual(da.endedAt!.getTime());
    const evA = await t.events(ta.id), evB = await t.events(tb.id);
    expect(evB.find((e) => e.type === 'task.status' && e.message === 'Task RUNNING')!.id).toBeGreaterThan(evA.find((e) => e.message === 'Task COMPLETED')!.id);
  });

  it('cancellation while awaiting approval: task CANCELLED, lock released, worktree & branch removed, repo untouched', async () => {
    const f = await fixture('cancel');
    t.llm.handlers['impact'] = () => ({ riskLevel: 'high', destructiveDatabaseOperation: true });
    const before = git(f.dir, 'rev-parse', 'HEAD');
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    await t.pendingApproval(task.id);
    await t.runner.cancel(task.id);
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('CANCELLED');
    await t.lockFree();
    expect(worktrees()).not.toContain(task.id);
    expect(git(f.dir, 'branch', '--list', 'factory/*')).toBe('');
    expect(git(f.dir, 'status', '--porcelain')).toBe(''); expect(git(f.dir, 'rev-parse', 'HEAD')).toBe(before);
    // a queued task behind it is cancelled without ever running
    const q1 = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    await t.waitFor(q1.id, (x) => x.status !== 'QUEUED');
    t.llm.handlers['impact'] = () => ({ riskLevel: 'high', destructiveDatabaseOperation: true });
    const q2 = await t.runner.submit(f.repo.id, 'Another one');
    await t.runner.cancel(q2.id);
    expect((await t.prisma.task.findUniqueOrThrow({ where: { id: q2.id } })).status).toBe('CANCELLED');
    await t.pendingApproval(q1.id); await t.runner.cancel(q1.id); await t.waitFor(q1.id, t.terminal);
  });

  it('zombie guard: a task marked FAILED in the DB while running stops and never publishes', async () => {
    const f = await fixture('zombie');
    t.llm.handlers['impact'] = () => ({ riskLevel: 'high', destructiveDatabaseOperation: true });
    const before = git(f.remote!, 'rev-parse', 'main');
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    await t.pendingApproval(task.id);
    await t.prisma.task.update({ where: { id: task.id }, data: { status: 'FAILED', error: 'marked failed by recovery', endedAt: new Date() } });
    await t.lockFree();
    expect((await t.prisma.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe('FAILED');
    expect(git(f.remote!, 'rev-parse', 'main')).toBe(before);
    expect(worktrees()).not.toContain(task.id);
  });

  it('external git changes are detected at repo sync and context is reconciled by hash (only what changed)', async () => {
    const f = await fixture('external');
    const first = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    await t.waitFor(first.id, t.terminal);
    // somebody else pushes a change to src/app.ts outside the factory
    fs.writeFileSync(path.join(f.dir, 'src/app.ts'), `import { FLAG } from './flag';\nexport function status(): string { return 'flag=' + FLAG; }\nexport function extra(): number { return 42; }\n`);
    git(f.dir, 'add', '-A'); git(f.dir, 'commit', '-m', 'external change'); git(f.dir, 'push', 'origin', 'main');
    t.llm.reset();
    const second = await t.runner.submit(f.repo.id, 'Set the flag to ok once more');
    t.llm.handlers['coder.*'] = () => ({ summary: 'v3', edits: [{ path: 'src/flag.ts', action: 'write', content: "export const FLAG = 'ok'; // v3\n" }] });
    const d = await t.waitFor(second.id, t.terminal);
    expect(d.status).toBe('COMPLETED');
    const logs = (await t.events(second.id)).map((e) => e.message);
    expect(logs.some((m) => /1 file\(s\) changed outside the factory/.test(m))).toBe(true);
    expect(logs.some((m) => /reconciling by content hash/.test(m))).toBe(true);
    const app = await t.prisma.file.findFirstOrThrow({ where: { repoId: f.repo.id, path: 'src/app.ts' } });
    expect(app.contentHash).toBe(require('crypto').createHash('sha256').update(fs.readFileSync(path.join(f.dir, 'src/app.ts'))).digest('hex'));
    const syms = await t.prisma.symbol.findMany({ where: { fileId: app.id, active: true } });
    expect(syms.map((s) => s.name).sort()).toEqual(['extra', 'status']);
  });

  it('a decision made before the Coordinator starts waiting is not lost (approval race)', async () => {
    const f = await fixture('race');
    const task = await t.prisma.task.create({ data: { repoId: f.repo.id, requirement: 'race test', status: 'RUNNING' } });
    const a = await t.approvals.request(task, 'risk', 'decide-before-wait');
    await t.approvals.decide(a.id, 'APPROVED', 'fast human');             // no waiter registered yet
    await expect(t.approvals.wait(a.id)).resolves.toEqual({ status: 'APPROVED', comment: 'fast human' });
  });

  it('removing a repository deletes its index/history, refuses while a task is active, and never touches the code folder', async () => {
    const f = await fixture('remove');
    await t.runner.submit(f.repo.id, 'Set the flag to ok').then((x) => t.waitFor(x.id, t.terminal));
    await t.lockFree();
    expect(await t.prisma.codeChunk.count({ where: { repoId: f.repo.id } })).toBeGreaterThan(0);
    const busy = await t.prisma.task.create({ data: { repoId: f.repo.id, requirement: 'x', status: 'RUNNING' } });
    await expect(t.repos.remove(f.repo.id)).rejects.toThrow(/Cannot remove/);
    await t.prisma.task.delete({ where: { id: busy.id } });
    const before = git(f.dir, 'rev-parse', 'HEAD');
    await t.repos.remove(f.repo.id);
    for (const n of ['task', 'file', 'codeChunk', 'branch', 'indexingJob'] as const) expect(await (t.prisma[n] as any).count({ where: { repoId: f.repo.id } })).toBe(0);
    expect(git(f.dir, 'rev-parse', 'HEAD')).toBe(before); expect(fs.existsSync(path.join(f.dir, 'src/flag.ts'))).toBe(true);
  });

  it('Planner can ask a blocking question: the Coder waits, and the human answer reaches the re-plan', async () => {
    const f = await fixture('planask');
    const plans: string[] = [];
    t.llm.handlers['planner'] = (req) => {
      plans.push(req.prompt);
      if (req.prompt.includes('Answers the human already gave')) return { summary: 'Set the flag', files: [{ path: 'src/flag.ts', action: 'modify', reason: 'flag', symbols: ['FLAG'] }], tests: [], sequence: ['edit'], newDependencies: [], clarifications: [] };
      return { summary: 'need a decision', files: [], tests: [], sequence: [], newDependencies: [], clarifications: [{ question: 'Which value should the flag take?', options: ['ok', 'no'], blocking: true }] };
    };
    const task = await t.runner.submit(f.repo.id, 'Set the flag');
    const a = await t.pendingApproval(task.id);
    expect(a.kind).toBe('clarification'); expect(a.reason).toMatch(/Which value/);
    expect(JSON.stringify(a.details)).toContain('planner');
    await new Promise((r) => setTimeout(r, 500));
    expect(t.llm.calls.filter((c) => c.purpose.startsWith('coder')).length).toBe(0);
    await t.approvals.decide(a.id, 'APPROVED', 'use ok');
    expect((await t.waitFor(task.id, t.terminal)).status).toBe('COMPLETED');
    expect(plans.length).toBe(2); expect(plans[1]).toContain('use ok');
  });

  it('Coder edit validator rejects traversal, out-of-scope files, secrets and ambiguous replacements', () => {
    const wt = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wt-')); fs.writeFileSync(path.join(wt, 'a.ts'), 'x\nx\n');
    const coder = new CoderAgent(null as any, null as any);
    const allowed = new Set(['a.ts', '.env']);
    const v = coder.validate(wt, allowed, { summary: '', edits: [
      { path: '../escape.ts', action: 'write', content: 'x' }, { path: 'other.ts', action: 'write', content: 'x' }, { path: '.env', action: 'write', content: 'S=1' },
      { path: 'a.ts', action: 'replace', search: 'x', replace: 'y' }, { path: '.git/config', action: 'write', content: 'x' }, { path: '/etc/passwd', action: 'write', content: 'x' } ] });
    expect(v.errors.length).toBe(6); expect(v.writes.size).toBe(0);
    fs.rmSync(wt, { recursive: true, force: true });
  });
});
