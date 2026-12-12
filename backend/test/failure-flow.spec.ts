import * as fs from 'fs';
import * as path from 'path';
import { makeApp, makeOrchRepo } from './support/orch';

process.env.PUBLISH_MODE = 'direct'; process.env.INSTALL_DEPS = 'false'; process.env.AGENT_MODE = 'pipeline';   // these suites cover the staged JSON pipeline; agent mode is covered in agent-mode.spec.ts
process.env.MAX_CODER_RETRIES = '3';
jest.setTimeout(180_000);

const CHECK_ENV = `try { require('left-pad'); } catch (e) { console.error(e.message); process.exit(1); }\nconsole.log('ok');\n`;
const CHECK_ARTIFACT = `require('fs').writeFileSync('tsconfig.tsbuildinfo', '{}'); require('fs').mkdirSync('coverage', { recursive: true }); require('fs').writeFileSync('coverage/x.json', '{}');\nconst m = /FLAG = '(\\w+)'/.exec(require('fs').readFileSync(__dirname + '/../src/flag.ts', 'utf8'));\nif (!m || m[1] !== 'ok') process.exit(1);\n`;
const CHECK_KILLED = `process.kill(process.pid, 'SIGKILL');\n`;
const CHECK_BROKEN = `console.error('FAIL old/legacy.test.js'); process.exit(1);\n`;      // identical before and after any change
const pkgWith = (extra: any) => JSON.stringify({ name: 'f', version: '1.0.0', scripts: { test: 'node test/check.js' }, ...extra });

describe('Failures are diagnosed, not blindly retried', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  const cleanups: Array<() => void> = [];
  beforeAll(async () => { t = await makeApp(); });
  afterAll(async () => { await t.close(); cleanups.forEach((c) => c()); });
  beforeEach(() => { t.llm.reset(); });
  const fixture = async (name: string, files: Record<string, string>) => { const r = makeOrchRepo(name, { remote: true, files }); cleanups.push(r.cleanup);
    // node_modules exists but lacks the declared module, like an unbuilt git dependency
    fs.mkdirSync(path.join(r.dir, 'node_modules'));
    return { ...r, repo: await t.register(r.dir, `${name}-${Date.now()}`) }; };
  const coderCalls = () => t.llm.calls.filter((c) => c.purpose.startsWith('coder')).length;

  it('a repo whose commands cannot work is caught at repo sync, BEFORE any model call; "continue anyway" proceeds without validation', async () => {
    const f = await fixture('env1', { 'package.json': pkgWith({ dependencies: { 'left-pad': '^1.3.0' } }), 'test/check.js': CHECK_ENV });
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const a = await t.pendingApproval(task.id);
    expect(a.kind).toBe('env_blocked'); expect(a.reason).toMatch(/not ready to work on.*left-pad/);
    expect((await t.prisma.task.findUniqueOrThrow({ where: { id: task.id } })).currentStage).toBe('repo_sync');
    expect(t.llm.calls.length).toBe(0);                                        // zero tokens spent on a broken setup
    await t.approvals.decide(a.id, 'APPROVED', 'continue anyway');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('COMPLETED'); expect(done.retryCount).toBe(0); expect(coderCalls()).toBe(1);
    const rep: any = (await t.prisma.executionReport.findUniqueOrThrow({ where: { taskId: task.id } })).data;
    expect(rep.tests.status).toBe('BLOCKED');                                  // reported honestly: never "passed"
  });

  it('a repository whose LINT cannot run is not blocked: lint is skipped everywhere and the task completes', async () => {
    const lint = `node -e "console.error('ESLint couldn\\\\'t find an eslint.config.(js|mjs|cjs) file.');process.exit(2)"`;
    const f = await fixture('lint1', { 'package.json': pkgWith({ scripts: { test: 'node test/check.js', lint } }), 'test/check.js': "const m = /FLAG = '(\\w+)'/.exec(require('fs').readFileSync(__dirname + '/../src/flag.ts', 'utf8')); if (!m || m[1] !== 'ok') { console.error('FLAG IS ' + (m && m[1])); process.exit(1); }\n" });
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('COMPLETED');
    expect(await t.prisma.approval.count({ where: { taskId: task.id } })).toBe(0);          // nobody had to be asked
    const rep: any = (await t.prisma.executionReport.findUniqueOrThrow({ where: { taskId: task.id } })).data;
    expect(rep.tests.status).toBe('PASSED');
    expect(rep.tests.checks.find((c: any) => c.command === 'npm run lint')).toMatchObject({ status: 'skipped' });
    expect((await t.events(task.id)).some((e) => /lint will be skipped, not blocking/.test(e.message))).toBe(true);
  });

  it('rejecting a not-ready repository stops the task before the Researcher and spends nothing', async () => {
    const f = await fixture('env2', { 'package.json': pkgWith({ dependencies: { 'left-pad': '^1.3.0' } }), 'test/check.js': CHECK_ENV });
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const a = await t.pendingApproval(task.id);
    await t.approvals.decide(a.id, 'REJECTED', 'will fix the registry first');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('FAILED'); expect(done.error).toMatch(/not ready/); expect(done.commitSha).toBeNull();
    expect(t.llm.calls.length).toBe(0); expect((done.stages as any).researcher.status).toBe('PENDING');
  });

  it('a check that already fails identically on the base commit is pre-existing: reported, not retried, does not block', async () => {
    const f = await fixture('pre1', { 'package.json': pkgWith({}), 'test/check.js': CHECK_BROKEN });
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('COMPLETED'); expect(done.retryCount).toBe(0); expect(coderCalls()).toBe(1);
    const rep: any = (await t.prisma.executionReport.findUniqueOrThrow({ where: { taskId: task.id } })).data;
    expect(rep.tests.status).toBe('PASSED'); expect(rep.tests.summary).toMatch(/already failing before this change \(test\)/);
    expect((await t.events(task.id)).some((e) => /Repository ready.*already fail on the clean source/.test(e.message))).toBe(true);   // measured once at repo sync, reused by the Tester
  });

  it('files generated by a check (tsbuildinfo, coverage) never end up in the commit or the Coder\'s edit list', async () => {
    const f = await fixture('art1', { 'package.json': pkgWith({}), 'test/check.js': CHECK_ARTIFACT });
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('COMPLETED');
    const { git } = await import('./support/fixture-repo');
    expect(git(f.dir, 'show', '--name-only', '--format=', done.commitSha!).split('\n').filter(Boolean)).toEqual(['src/flag.ts']);
    expect(fs.existsSync(path.join(f.dir, 'tsconfig.tsbuildinfo'))).toBe(false);
    expect((await t.events(task.id)).some((e) => /generated file/.test(e.message))).toBe(true);
  });

  it('a check killed by a signal (e.g. out of memory) is an environment problem, not a reason to loop the Coder', async () => {
    const f = await fixture('kill1', { 'package.json': pkgWith({}), 'test/check.js': CHECK_KILLED });
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const a = await t.pendingApproval(task.id);
    expect(a.kind).toBe('env_blocked'); expect(a.reason).toMatch(/killed by a signal/);
    expect(coderCalls()).toBe(0);
    await t.approvals.decide(a.id, 'REJECTED');
    expect((await t.waitFor(task.id, t.terminal)).status).toBe('FAILED');
  });

  it('the same failure repeating after a correction attempt stops retrying and asks the human (not after all 3 retries)', async () => {
    const f = await fixture('stag1', {});
    t.llm.handlers['coder.*'] = () => ({ summary: 'wrong again', edits: [{ path: 'src/flag.ts', action: 'write', content: "export const FLAG = 'bad';\n" }] });
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const a = await t.pendingApproval(task.id);
    expect(a.kind).toBe('intervention'); expect(a.reason).toMatch(/same failure came back unchanged/);
    expect(coderCalls()).toBe(2);                                              // one attempt + one correction, not 4
    await t.approvals.decide(a.id, 'REJECTED');
    expect((await t.waitFor(task.id, t.terminal)).status).toBe('FAILED');
  });

  it('when the same failure survives a correction, ONE troubleshooter call re-routes it with a precise brief and the task still completes', async () => {
    const f = await fixture('diag1', {});
    let n = 0; const briefs: string[] = [];
    t.llm.handlers['coder.*'] = (req) => { n++; briefs.push(req.prompt); return { summary: 'try', edits: [{ path: 'src/flag.ts', action: 'write', content: `export const FLAG = '${n >= 3 ? 'ok' : 'bad'}';\n` }] }; };
    t.llm.handlers['diagnoser'] = () => ({ cause: 'code_defect', owner: 'coder', headline: 'flag value is wrong', instruction: 'WHAT FAILED: FLAG is not ok\nDO: set FLAG to the string ok in src/flag.ts', repair: 'none' });
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('COMPLETED'); expect(t.llm.count('diagnoser')).toBe(1); expect(coderCalls()).toBe(3);
    expect(briefs[1]).toMatch(/WHAT FAILED/);                                  // the rule-based brief after the first failure
    expect(briefs[2]).toMatch(/set FLAG to the string ok/);                    // the troubleshooter's brief after the second
    expect(await t.prisma.approval.count({ where: { taskId: task.id } })).toBe(0);
  });

  it('the troubleshooter can say only a human can decide: that becomes one concrete question', async () => {
    const f = await fixture('diag2', {});
    t.llm.handlers['coder.*'] = () => ({ summary: 'wrong', edits: [{ path: 'src/flag.ts', action: 'write', content: "export const FLAG = 'bad';\n" }] });
    t.llm.handlers['diagnoser'] = () => ({ cause: 'needs_human', owner: 'human', headline: 'ambiguous', instruction: 'x', question: 'Should the flag be "ok" or "OK"?', repair: 'none' });
    const task = await t.runner.submit(f.repo.id, 'Set the flag');
    const a = await t.pendingApproval(task.id);
    expect(a.kind).toBe('intervention'); expect(a.reason).toMatch(/Should the flag be "ok" or "OK"\?/);
    await t.approvals.decide(a.id, 'REJECTED');
    expect((await t.waitFor(task.id, t.terminal)).status).toBe('FAILED');
  });
});
