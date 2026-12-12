import * as fs from 'fs';
import * as path from 'path';
import { git } from './support/fixture-repo';
import { makeApp, makeOrchRepo } from './support/orch';

process.env.PUBLISH_MODE = 'branch';
process.env.AGENT_MODE = 'pipeline';   // these suites cover the staged JSON pipeline; agent mode is covered in agent-mode.spec.ts
process.env.MAX_CODER_RETRIES = '1';
jest.setTimeout(180_000);

describe('Branch flow: new work branch per task, source branch untouched, AI-resolved cross-branch sync', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  const cleanups: Array<() => void> = [];
  beforeAll(async () => { t = await makeApp(); });
  afterAll(async () => { await t.close(); cleanups.forEach((c) => c()); });

  const setup = async (name: string) => {
    const r = makeOrchRepo(name, { remote: true }); cleanups.push(r.cleanup);
    git(r.dir, 'branch', 'qa'); git(r.dir, 'push', '-q', 'origin', 'qa');
    git(r.dir, 'checkout', '-q', '-b', 'preprod');
    fs.writeFileSync(path.join(r.dir, 'src/flag.ts'), "export const FLAG = 'pre';\n"); git(r.dir, 'add', '-A'); git(r.dir, 'commit', '-q', '-m', 'preprod flag'); git(r.dir, 'push', '-q', 'origin', 'preprod');
    git(r.dir, 'checkout', '-q', '-b', 'done', 'main');
    fs.writeFileSync(path.join(r.dir, 'src/flag.ts'), "export const FLAG = 'ok';\n"); git(r.dir, 'add', '-A'); git(r.dir, 'commit', '-q', '-m', 'already ok'); git(r.dir, 'push', '-q', 'origin', 'done');
    git(r.dir, 'checkout', '-q', 'main');
    const repo = await t.register(r.dir, `${name}-${Date.now()}`);
    return { ...r, repo };
  };
  const remoteHeads = (remote: string) => Object.fromEntries(git(remote, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/').split('\n').map((l) => l.split(' ')));
  const lastEvents = async (id: string) => (await t.events(id)).map((e) => e.message);
  beforeEach(() => { t.llm.reset(); });

  it('a change task pushes a NEW branch; the source branch (local and remote) is not modified', async () => {
    const f = await setup('bf1');
    const before = remoteHeads(f.remote!); const localMain = git(f.dir, 'rev-parse', 'main');
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('COMPLETED');
    expect(done.workBranch).toMatch(/^factory\/[a-z0-9-]+-[a-z0-9]{6}$/);
    const after = remoteHeads(f.remote!);
    expect(after[done.workBranch!]).toBe(done.commitSha);                      // new branch pushed, tip is our commit
    expect(after.main).toBe(before.main); expect(git(f.dir, 'rev-parse', 'main')).toBe(localMain);
    expect(git(f.remote!, 'show', `${done.workBranch}:src/flag.ts`)).toContain("'ok'");
    expect((done.stages as any).context_sync.status).toBe('SKIPPED');
    const parentOf = git(f.remote!, 'rev-parse', `${done.workBranch}^`); expect(parentOf).toBe(before.main);
  });

  it('the source branch can be chosen: work starts from that branch\'s fresh remote head', async () => {
    const f = await setup('bf2');
    const qaTip = git(f.remote!, 'rev-parse', 'qa');
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok', 'qa');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('COMPLETED');
    expect(git(f.remote!, 'rev-parse', `${done.workBranch}^`)).toBe(qaTip);
    expect(remoteHeads(f.remote!).qa).toBe(qaTip);
    expect((await t.prisma.repository.findUniqueOrThrow({ where: { id: f.repo.id } })).defaultBranch).toBe('main');   // default is untouched
  });

  it('apply to other branches: clean apply, AI-resolved conflict, tests + review before push; targets never modified', async () => {
    const f = await setup('bf3');
    const parent = await t.waitFor((await t.runner.submit(f.repo.id, 'Set the flag to ok')).id, t.terminal);
    expect(parent.status).toBe('COMPLETED');
    const heads = remoteHeads(f.remote!);
    t.llm.handlers['conflict.resolve'] = () => ({ content: "export const FLAG = 'ok';\n", notes: 'kept the incoming value' });
    const kids = await t.runner.propagate(parent.id, ['qa', 'preprod']);
    const done = await Promise.all(kids.map((k) => t.waitFor(k.id, t.terminal)));
    expect(done.map((d) => d.status)).toEqual(['COMPLETED', 'COMPLETED']);
    const after = remoteHeads(f.remote!);
    const qaBranch = done[0].workBranch!; const preBranch = done[1].workBranch!;
    expect(qaBranch).toBe(`${parent.workBranch}-to-qa`); expect(preBranch).toBe(`${parent.workBranch}-to-preprod`);
    expect(git(f.remote!, 'show', `${qaBranch}:src/flag.ts`)).toContain("'ok'");
    const resolved = git(f.remote!, 'show', `${preBranch}:src/flag.ts`);
    expect(resolved).toContain("'ok'"); expect(resolved).not.toMatch(/<<<<<<<|>>>>>>>/);
    expect(after.qa).toBe(heads.qa); expect(after.preprod).toBe(heads.preprod);            // targets untouched
    expect(t.llm.count('conflict.resolve')).toBe(1);                                       // only the conflicting target needed the model
    expect((await lastEvents(done[1].id)).some((m) => /conflict\(s\) in src\/flag\.ts/.test(m))).toBe(true);
    expect((await lastEvents(done[0].id)).some((m) => /conflict/.test(m))).toBe(false);
    for (const d of done) { expect((d.stages as any).researcher.status).toBe('SKIPPED'); expect((d.stages as any).tester.status).toBe('COMPLETED'); expect(d.parentTaskId).toBe(parent.id); }
  });

  it('a conflict the model cannot resolve cleanly is never pushed', async () => {
    const f = await setup('bf4');
    const parent = await t.waitFor((await t.runner.submit(f.repo.id, 'Set the flag to ok')).id, t.terminal);
    t.llm.handlers['conflict.resolve'] = () => ({ content: "<<<<<<< HEAD\nexport const FLAG = 'pre';\n=======\nexport const FLAG = 'ok';\n>>>>>>> x\n" });
    const [kid] = await t.runner.propagate(parent.id, ['preprod']);
    const done = await t.waitFor(kid.id, t.terminal);
    expect(done.status).toBe('FAILED'); expect(done.error).toMatch(/conflict-free|conflict markers/i);
    expect(remoteHeads(f.remote!)[`${parent.workBranch}-to-preprod`]).toBeUndefined();
  });

  it('a change that the target already contains is reported, not pushed', async () => {
    const f = await setup('bf5');
    const parent = await t.waitFor((await t.runner.submit(f.repo.id, 'Set the flag to ok')).id, t.terminal);
    const [kid] = await t.runner.propagate(parent.id, ['done']);
    const done = await t.waitFor(kid.id, t.terminal);
    expect(done.status).toBe('FAILED'); expect(done.error).toMatch(/already contains/);
    expect(remoteHeads(f.remote!)[`${parent.workBranch}-to-done`]).toBeUndefined();
  });

  it('lists remote branches for the UI selector; sync targets exclude the source', async () => {
    const f = await setup('bf6');
    const { GitService } = await import('../src/git/git.service');
    const list = await new GitService().remoteBranches(f.dir);
    expect(list).toEqual(expect.arrayContaining(['main', 'qa', 'preprod', 'done']));
    const parent = await t.waitFor((await t.runner.submit(f.repo.id, 'Set the flag to ok')).id, t.terminal);
    await expect(t.runner.propagate(parent.id, ['main'])).rejects.toThrow(/at least one target/);
  });
});
