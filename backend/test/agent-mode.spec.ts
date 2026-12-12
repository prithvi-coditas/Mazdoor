import * as fs from 'fs';
import * as path from 'path';
import { git } from './support/fixture-repo';
import { makeApp, makeOrchRepo } from './support/orch';
import { ScriptedStep } from './support/scripted-agent';
import { ReviewerAgent } from '../src/agents/reviewer.agent';
import { LlmService } from '../src/llm/llm.service';
import { ScriptedLlm } from './support/scripted-llm';
import { loadConfig } from '../src/config/config';
import { AGENT_DENY, agentArgs, allowedBashFor } from '../src/agents/code-agent.runner';

process.env.REVIEW_TEST_GAPS_BLOCK = 'true'; process.env.AGENT_MODE = 'agent'; process.env.REQUIRE_TESTS = 'false';   // other behaviours are tested here with minimal diffs; the test loop has its own suite process.env.PUBLISH_MODE = 'branch'; process.env.INSTALL_DEPS = 'true'; process.env.MAX_CODER_RETRIES = '3';
jest.setTimeout(180_000);

describe('Agent mode: one Claude Code–style loop inside the factory\'s gates', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  const cleanups: Array<() => void> = [];
  beforeAll(async () => { t = await makeApp(); });
  afterAll(async () => { await t.close(); cleanups.forEach((c) => c()); });
  beforeEach(() => { t.llm.reset(); t.agent.reset(); t.agent.handler = () => ({ files: { 'src/flag.ts': "export const FLAG = 'ok';\n" }, text: 'Set the flag to ok.\nCOMMIT: feat(flag): set the flag to ok' }); });
  const fixture = async (name: string, files: Record<string, string> = {}) => { const r = makeOrchRepo(name, { remote: true, files }); cleanups.push(r.cleanup); return { ...r, repo: await t.register(r.dir, `${name}-${Date.now()}`) }; };
  const remoteHeads = (remote: string) => Object.fromEntries(git(remote, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/').split('\n').map((l) => l.split(' ')));

  it('happy path: the only model call outside the agent is the review; planning stages are skipped; the agent\'s commit subject is used; a new branch is pushed', async () => {
    const f = await fixture('ag1');
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('COMPLETED');
    expect(new Set(t.llm.calls.map((c) => c.purpose))).toEqual(new Set(['checklist', 'reviewer']));           // no requirements/planner/impact/acceptance/commit-message/selection calls
    for (const s of ['requirements', 'planner', 'impact']) expect((done.stages as any)[s].status).toBe('SKIPPED');
    expect(t.agent.runs).toHaveLength(1);
    const run = t.agent.runs[0];
    expect(run.prompt).toContain('Set the flag to ok'); expect(run.prompt).toMatch(/Likely starting points[\s\S]*src\/flag\.ts/);
    expect(run.systemAppend).toMatch(/NEEDS_INPUT/); expect(run.allowedBash).toEqual(expect.arrayContaining(['npm test', 'git diff', 'npm run test']));
    expect(git(f.remote!, 'log', '-1', '--format=%s', done.workBranch!)).toBe('feat(flag): set the flag to ok');
    expect(remoteHeads(f.remote!)[done.workBranch!]).toBe(done.commitSha);
    const rep: any = (await t.prisma.executionReport.findUniqueOrThrow({ where: { taskId: task.id } })).data;
    expect(rep.tests.status).toBe('PASSED');
  });

  it('asks the human only when the agent cannot proceed safely, then resumes the SAME session with the answer', async () => {
    const f = await fixture('ag2');
    t.agent.handler = (i, n) => n === 1 ? { text: 'NEEDS_INPUT: Which value should the flag take?\nOPTIONS: ok | no' } : { files: { 'src/flag.ts': "export const FLAG = 'ok';\n" }, text: 'Done.\nCOMMIT: feat: set flag' };
    const task = await t.runner.submit(f.repo.id, 'Set the flag');
    const a = await t.pendingApproval(task.id);
    expect(a.kind).toBe('clarification'); expect(JSON.stringify(a.details)).toMatch(/"from":"agent".*ok.*no|ok.*no.*"from":"agent"/);
    expect(t.agent.runs).toHaveLength(1);
    await t.approvals.decide(a.id, 'APPROVED', 'ok');
    expect((await t.waitFor(task.id, t.terminal)).status).toBe('COMPLETED');
    expect(t.agent.runs).toHaveLength(2);
    expect(t.agent.runs[1].resumeSessionId).toBe('sess-1'); expect(t.agent.runs[1].prompt).toMatch(/Answer from the human.*ok/);
  });

  it('checks that fail because of the change resume the same session with only the NEW failures', async () => {
    const f = await fixture('ag3');
    t.agent.handler = (i, n) => n === 1 ? { files: { 'src/flag.ts': "export const FLAG = 'bad';\n" }, text: 'Tried.\nCOMMIT: feat: flag' } : { files: { 'src/flag.ts': "export const FLAG = 'ok';\n" }, text: 'Fixed.\nCOMMIT: feat: flag' };
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('COMPLETED'); expect(done.retryCount).toBe(1);
    expect(t.agent.runs[1].resumeSessionId).toBe('sess-1'); expect(t.agent.runs[1].prompt).toMatch(/CAUSED BY YOUR CHANGE[\s\S]*FLAG IS bad/);
  });

  it('risky changes are gated on the ACTUAL diff, before tests or publishing: reject stops everything', async () => {
    const f = await fixture('ag4');
    t.agent.handler = () => ({ files: { 'src/flag.ts': "export const FLAG = 'ok';\n", Dockerfile: 'FROM node:22\n' }, text: 'Done.\nCOMMIT: feat: flag + docker' });
    const heads = remoteHeads(f.remote!);
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok and containerise it');
    const a = await t.pendingApproval(task.id);
    expect(a.kind).toBe('risk'); expect(a.reason).toMatch(/Dockerfile/);
    expect(((await t.prisma.task.findUniqueOrThrow({ where: { id: task.id } })).stages as any).tester.status).toBe('PENDING');
    await t.approvals.decide(a.id, 'REJECTED', 'no containers');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('FAILED'); expect(done.error).toMatch(/rejected/i);
    expect(remoteHeads(f.remote!)).toEqual(heads);
  });

  it('a dependency added to package.json needs approval', async () => {
    const f = await fixture('ag5', { 'package.json': JSON.stringify({ name: 'f', version: '1.0.0', scripts: { test: 'node test/check.js' } }) });
    t.agent.handler = () => ({ files: { 'src/flag.ts': "export const FLAG = 'ok';\n", 'package.json': JSON.stringify({ name: 'f', version: '1.0.0', scripts: { test: 'node test/check.js' }, dependencies: { lodash: '^4.17.21' } }) }, text: 'Done.\nCOMMIT: feat: flag' });
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const a = await t.pendingApproval(task.id);
    expect(a.kind).toBe('risk'); expect(a.reason).toMatch(/new dependencies: lodash/i);
    await t.approvals.decide(a.id, 'REJECTED');
    expect((await t.waitFor(task.id, t.terminal)).status).toBe('FAILED');
  });

  it('an approved new dependency is installed into the work area, so the checks can actually run, and the lockfile ships with the change', async () => {
    const f = await fixture('ag9', {
      'package.json': JSON.stringify({ name: 'f', version: '1.0.0', scripts: { test: 'node test/check.js' } }),
      'vendor/dep-local/package.json': JSON.stringify({ name: 'dep-local', version: '1.0.0', main: 'index.js' }), 'vendor/dep-local/index.js': 'module.exports = 1;\n',
      'test/check.js': "require('dep-local');\nconst m = /FLAG = '(\\w+)'/.exec(require('fs').readFileSync(__dirname + '/../src/flag.ts', 'utf8'));\nif (!m || m[1] !== 'ok') { console.error('FLAG IS ' + (m && m[1])); process.exit(1); }\n",
    });
    t.agent.handler = () => ({ files: { 'src/flag.ts': "export const FLAG = 'ok';\n", 'package.json': JSON.stringify({ name: 'f', version: '1.0.0', scripts: { test: 'node test/check.js' }, dependencies: { 'dep-local': 'file:./vendor/dep-local' } }) }, text: 'Done.\nCOMMIT: feat: flag with dep' });
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok using dep-local');
    const a = await t.pendingApproval(task.id);
    expect(a.kind).toBe('risk'); expect(a.reason).toMatch(/new dependencies: dep-local/i);
    await t.approvals.decide(a.id, 'APPROVED');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('COMPLETED');                                       // the check requires dep-local: it only passes because the install happened
    expect(git(f.remote!, 'show', '--name-only', '--format=', done.workBranch!).split('\n').filter(Boolean).sort()).toEqual(['package-lock.json', 'package.json', 'src/flag.ts']);
    expect((await t.events(task.id)).some((e) => /Dependencies changed: running npm install/.test(e.message))).toBe(true);
  });

  it('secret files are removed from the change; credentials in the diff are caught and the agent is told to remove them', async () => {
    const f = await fixture('ag6');
    t.agent.handler = (i, n): ScriptedStep => n === 1
      ? { files: { 'src/flag.ts': "export const FLAG = 'ok';\n", '.env': 'TOKEN=abc', 'src/app.ts': "export const k = 'AKIAABCDEFGHIJKLMNOP';\n" }, text: 'Done.\nCOMMIT: feat: flag' }
      : { files: { 'src/app.ts': "export const k = process.env.KEY;\n" }, text: 'Removed the key.\nCOMMIT: feat: flag' };
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('COMPLETED');
    expect(t.agent.runs[1].prompt).toMatch(/Possible secret in the diff \(AWS access key\)/);
    expect(git(f.remote!, 'show', '--name-only', '--format=', done.workBranch!).split('\n').filter(Boolean).sort()).toEqual(['src/app.ts', 'src/flag.ts']);   // .env never committed
    expect((await t.events(task.id)).some((e) => /Removed \.env/.test(e.message))).toBe(true);
  });

  it('when the Reviewer finds that the changed behaviour has no test, the agent is told exactly which cases to add and the change only publishes once they exist', async () => {
    const f = await fixture('ag10');
    let reviews = 0;
    t.llm.handlers['reviewer'] = () => ++reviews === 1
      ? { verdict: 'approve', summary: 'code is fine', issues: [], checks: {}, testAdequacy: 'gaps', testGaps: ['FLAG must equal ok after set()', 'rejects non-string values'] }
      : { verdict: 'approve', summary: 'covered now', issues: [], checks: {}, testAdequacy: 'adequate', testGaps: [] };
    t.agent.handler = (i, n): ScriptedStep => n === 1
      ? { files: { 'src/flag.ts': "export const FLAG = 'ok';\n" }, text: 'Done.\nCOMMIT: feat: flag' }
      : { files: { 'test/flag.test.js': "// covers: FLAG equals ok; rejects non-string values\n" }, text: 'Added tests.\nCOMMIT: feat: flag with tests' };
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('COMPLETED'); expect(done.retryCount).toBe(1); expect(reviews).toBe(2);
    expect(t.agent.runs[1].resumeSessionId).toBe('sess-1');
    expect(t.agent.runs[1].prompt).toMatch(/Missing tests for the changed behaviour: FLAG must equal ok after set\(\); rejects non-string values/);
    expect(git(f.remote!, 'show', '--name-only', '--format=', done.workBranch!).split('\n').filter(Boolean).sort()).toEqual(['src/flag.ts', 'test/flag.test.js']);
  });

  it('Cancel while the agent is working stops it, removes the work area, releases the lock and publishes nothing', async () => {
    const f = await fixture('ag8');
    t.agent.handler = () => ({ text: 'never finishes', hold: true });
    const heads = remoteHeads(f.remote!);
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    await t.waitFor(task.id, (x) => (x.stages as any).coder?.status === 'RUNNING');
    const t0 = Date.now();
    await t.runner.cancel(task.id);
    const done = await t.waitFor(task.id, t.terminal, 15_000);
    expect(done.status).toBe('CANCELLED'); expect(Date.now() - t0).toBeLessThan(10_000);
    await t.lockFree();
    expect(remoteHeads(f.remote!)).toEqual(heads); expect(git(f.dir, 'branch', '--list', 'factory/*')).toBe('');
    expect(fs.existsSync(path.join(t.app.get('APP_CONFIG').workdir, 'worktrees', task.id))).toBe(false);
  });

  it('an agent that changes nothing and asks nothing fails clearly instead of publishing an empty change', async () => {
    const f = await fixture('ag7');
    t.agent.handler = () => ({ text: 'This is already implemented.' });
    const done = await t.waitFor((await t.runner.submit(f.repo.id, 'Set the flag to ok')).id, t.terminal);
    expect(done.status).toBe('FAILED'); expect(done.error).toMatch(/agent made no changes: This is already implemented/);
  });
});

describe('agent CLI arguments (what the real process is allowed to do)', () => {
  const cfg = { AGENT_MODEL: '', AGENT_MAX_BUDGET_USD: 3 };
  const input = { worktree: '/w', prompt: 'p', systemAppend: 'rules', env: {}, allowedBash: allowedBashFor(['test', 'lint', 'db:migrate', 'deploy', 'build']) };
  it('is lean and locked down', () => {
    const a = agentArgs(cfg, input, 'sid');
    expect(a).toEqual(expect.arrayContaining(['--setting-sources', '--strict-mcp-config', '--disable-slash-commands', '--no-chrome', '--session-id', 'sid', '--permission-mode', 'acceptEdits']));
    expect(a[a.indexOf('--setting-sources') + 1]).toBe('');                                  // no user/project settings: no hooks, no MCP, no skills
    expect(a[a.indexOf('--mcp-config') + 1]).toBe('{"mcpServers":{}}');
    const deny = a.slice(a.indexOf('--disallowedTools') + 1);
    for (const d of ['Read(~/.ssh/**)', 'Read(**/.env)', 'WebFetch', 'Edit(**/.git/**)']) expect(deny).toContain(d);
    expect(AGENT_DENY.length).toBeGreaterThan(10);
  });
  it('allows only read-only git and the project\'s check scripts — never arbitrary scripts or network tools', () => {
    expect(input.allowedBash).toEqual(expect.arrayContaining(['npm test', 'npm run test', 'npm run lint', 'npm run build', 'git diff', 'git status']));
    expect(input.allowedBash.join(' ')).not.toMatch(/db:migrate|deploy|curl|rm |git push|git commit|npm install/);
  });
  it('resumes an existing session instead of starting a new one', () => {
    const a = agentArgs(cfg, { ...input, resumeSessionId: 'abc' }, 'ignored');
    expect(a).toEqual(expect.arrayContaining(['--resume', 'abc'])); expect(a).not.toContain('--session-id');
  });
});

describe('Reviewer test-adequacy gate (unit)', () => {
  const mk = () => { const prov = new ScriptedLlm(); const llm = new LlmService(prov, loadConfig({ ...process.env } as any)); return { prov, reviewer: new ReviewerAgent(llm, loadConfig({ ...process.env, REVIEW_TEST_GAPS_BLOCK: 'true' } as any)) }; };
  const base = { requirements: { functional: ['x'], technical: [], acceptanceCriteria: [], constraints: [], assumptions: [], clarifications: [] }, plan: { summary: '', files: [{ path: 'src/a.ts', action: 'modify' as const, reason: '', symbols: [] }], apiChanges: [], tests: [], sequence: [], newDependencies: [], clarifications: [] },
    impact: { deterministic: { dependents: [], testsImporting: [], policyHits: [] }, regressionAreas: [] } as any, diff: '+x', changedFiles: ['src/a.ts'], tests: { summary: 'ok' } as any };
  const gaps = { verdict: 'approve', summary: 's', issues: [], testAdequacy: 'gaps', testGaps: ['negative amount'] };

  it('gaps block approval when the project can run tests, and are fed back as a policy finding', async () => {
    const { prov, reviewer } = mk(); prov.handlers.reviewer = () => gaps;
    const r = await reviewer.run({ ...base, canRunTests: true, relatedTests: [{ path: 'test/a.test.js', excerpt: "it('works')" }] });
    expect(r.approved).toBe(false); expect(r.guardIssues).toEqual(['Missing tests for the changed behaviour: negative amount']);
    expect(ReviewerAgent.feedbackFor(r)).toMatch(/Policy: Missing tests for the changed behaviour: negative amount/);
  });
  it('are NOT demanded when the project has no way to run tests', async () => {
    const { prov, reviewer } = mk(); prov.handlers.reviewer = () => gaps;
    expect((await reviewer.run({ ...base, canRunTests: false })).approved).toBe(true);
  });
  it('a style nitpick the model calls "major" is reported but does not reject; a functionality-breaking finding does, with its scenario', async () => {
    const { prov, reviewer } = mk();
    prov.handlers.reviewer = () => ({ verdict: 'reject', summary: 's', testAdequacy: 'adequate', testGaps: [], issues: [{ severity: 'major', category: 'style', file: 'src/a.ts', description: 'use const' }] });
    const nit = await reviewer.run({ ...base, canRunTests: true });
    expect(nit.approved).toBe(true); expect(ReviewerAgent.feedbackFor(nit)).toBe('');
    prov.handlers.reviewer = () => ({ verdict: 'approve', summary: 's', testAdequacy: 'adequate', testGaps: [], issues: [{ severity: 'major', category: 'breaks_functionality', file: 'src/a.ts', description: 'throws when list is empty', suggestion: 'guard the empty case' }] });
    const bad = await reviewer.run({ ...base, canRunTests: true });
    expect(bad.approved).toBe(false); expect(ReviewerAgent.feedbackFor(bad)).toMatch(/throws when list is empty.*guard the empty case/);
  });
  it('the existing related tests are shown to the Reviewer, so it judges real coverage rather than guessing', async () => {
    const { prov, reviewer } = mk(); let prompt = ''; prov.handlers.reviewer = (req) => { prompt = req.prompt; return { verdict: 'approve', summary: 's', issues: [], testAdequacy: 'adequate', testGaps: [] }; };
    await reviewer.run({ ...base, canRunTests: true, relatedTests: [{ path: 'test/a.test.js', excerpt: "it('handles negative amounts')" }] });
    expect(prompt).toMatch(/<related_tests>[\s\S]*test\/a\.test\.js[\s\S]*handles negative amounts/); expect(prompt).toMatch(/canRunTests: true/);
  });
});
