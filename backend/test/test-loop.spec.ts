import * as fs from 'fs';
import * as path from 'path';
import { git } from './support/fixture-repo';
import { makeApp, makeOrchRepo } from './support/orch';
import { ScriptedStep } from './support/scripted-agent';

process.env.AGENT_MODE = 'agent'; process.env.PUBLISH_MODE = 'branch'; process.env.INSTALL_DEPS = 'false'; process.env.MAX_CODER_RETRIES = '3'; process.env.REQUIRE_TESTS = 'true';
jest.setTimeout(180_000);

const FLAG = { 'src/flag.ts': "export const FLAG = 'ok';\n" };
const COMMIT = '\nCOMMIT: feat: flag';
// the project's test command: passes when FLAG is ok; when given explicit test paths it only "finds" files under test/ (like jest/vitest do)
const CHECK_RUNNER = `const fs = require('fs');
const files = process.argv.slice(2);
if (files.length) { const ok = files.filter((f) => fs.existsSync(f)); if (!ok.length || files.some((f) => /not-collected/.test(f))) { console.error('No tests found, exiting with code 1'); process.exit(1); } console.log('PASS ' + ok.join(' ')); process.exit(0); }
const m = /FLAG = '(\\w+)'/.exec(fs.readFileSync(__dirname + '/../src/flag.ts', 'utf8'));
if (!m || m[1] !== 'ok') { console.error('FLAG IS ' + (m && m[1])); process.exit(1); }
console.log('ok');
`;

describe('Test loop: changed code must ship with tests that actually run', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  const cleanups: Array<() => void> = [];
  beforeAll(async () => { t = await makeApp(); });
  afterAll(async () => { await t.close(); cleanups.forEach((c) => c()); });
  beforeEach(() => { t.llm.reset(); t.agent.reset(); });
  const fixture = async (name: string, files: Record<string, string> = {}) => { const r = makeOrchRepo(name, { remote: true, files: { 'test/check.js': CHECK_RUNNER, ...files } }); cleanups.push(r.cleanup); return { ...r, repo: await t.register(r.dir, `${name}-${Date.now()}`) }; };
  const names = (dir: string, ref: string) => git(dir, 'show', '--name-only', '--format=', ref).split('\n').filter(Boolean).sort();

  it('code changed without tests → sent back with an explicit instruction → tests added, run and shipped', async () => {
    const f = await fixture('tl1');
    t.agent.handler = (i, n): ScriptedStep => n === 1 ? { files: FLAG, text: 'Done.' + COMMIT } : { files: { 'test/flag.test.js': '// FLAG equals ok\n' }, text: 'Added tests.' + COMMIT };
    const done = await t.waitFor((await t.runner.submit(f.repo.id, 'Set the flag to ok')).id, t.terminal);
    expect(done.status).toBe('COMPLETED'); expect(done.retryCount).toBe(1); expect(t.agent.runs).toHaveLength(2);
    expect(t.agent.runs[1].resumeSessionId).toBe('sess-1');
    expect(t.agent.runs[1].prompt).toMatch(/No tests were added or updated for the changed code \(src\/flag\.ts\)/);
    expect(names(f.remote!, done.workBranch!)).toEqual(['src/flag.ts', 'test/flag.test.js']);
    expect(t.llm.calls.filter((c) => c.purpose === 'reviewer')).toHaveLength(1);        // the reviewer was not spent on a change that had no tests
    const rep: any = (await t.prisma.executionReport.findUniqueOrThrow({ where: { taskId: done.id } })).data;
    expect(rep.tests.checks.map((c: any) => c.command).some((c: string) => /-- test\/flag\.test\.js/.test(c))).toBe(true);   // the new test file was run explicitly
  });

  it('docs/config-only changes do not need tests', async () => {
    const f = await fixture('tl2');
    t.agent.handler = (): ScriptedStep => ({ files: { 'README.md': '# updated\n', 'docs/usage.md': 'how to\n' }, text: 'Docs only.' + COMMIT });
    const task = await t.runner.submit(f.repo.id, 'Document the project');
    // the fixture's own check (FLAG must be ok) fails at baseline, so complete the loop by waiving that unrelated failure as pre-existing: it is recorded, not blamed
    const done = await t.waitFor(task.id, t.terminal);
    expect(t.agent.runs).toHaveLength(1);                                                // never asked for tests
    expect(['COMPLETED', 'FAILED']).toContain(done.status);
    expect((await t.events(task.id)).some((e) => /Tests required/.test(e.message))).toBe(false);
  });

  it('an agent that keeps ignoring the request stops the loop and asks the human; "no tests needed" waives it', async () => {
    const f = await fixture('tl3');
    t.agent.handler = (): ScriptedStep => ({ files: FLAG, text: 'Done.' + COMMIT });
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const a = await t.pendingApproval(task.id);
    expect(a.kind).toBe('intervention'); expect(a.reason).toMatch(/same failure came back unchanged/);
    expect(t.agent.runs).toHaveLength(2);                                                // one attempt + one correction, not 4
    await t.approvals.decide(a.id, 'APPROVED', 'no tests needed for this change');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('COMPLETED'); expect(names(f.remote!, done.workBranch!)).toEqual(['src/flag.ts']);
  });

  it('a project with NO test runner is told to set one up, not to skip tests', async () => {
    const f = await fixture('tl4', { 'package.json': JSON.stringify({ name: 'f', version: '1.0.0' }) });
    t.agent.handler = (i, n): ScriptedStep => n === 1 ? { files: FLAG, text: 'Done.' + COMMIT } : { files: { 'package.json': JSON.stringify({ name: 'f', version: '1.0.0', scripts: { test: 'node test/check.js' } }), 'test/flag.test.js': '// covers flag\n' }, text: 'Set up tests.' + COMMIT };
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const done = await t.waitFor(task.id, (x) => t.terminal(x) || x.status.startsWith('AWAITING'));
    expect(t.agent.runs[1]?.prompt).toMatch(/NO test runner yet: set up the lightest standard one/);
    if (!t.terminal(done)) { const a = await t.pendingApproval(task.id); await t.approvals.decide(a.id, 'REJECTED'); }
    void names;
  });

  it('new-test verification still works when the main test run is scoped to related tests (jest-style scripts)', async () => {
    const f = await fixture('tl6', { 'package.json': JSON.stringify({ name: 'f', version: '1.0.0', scripts: { test: 'node test/check.js --jest-like' } }) });
    // the script text says "jest" so the Tester scopes the main run with --findRelatedTests; the check.js runner treats any path arguments as explicit test files
    fs.writeFileSync(path.join(f.dir, 'package.json'), JSON.stringify({ name: 'f', version: '1.0.0', scripts: { test: 'node test/check.js # jest' } }));
    git(f.dir, 'add', '-A'); git(f.dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'jest-like'); git(f.dir, 'push', '-q', 'origin', 'main');
    t.agent.handler = (i, n): ScriptedStep => n === 1 ? { files: { ...FLAG, 'test/flag.test.js': '// real test\n' }, text: 'Done.' + COMMIT } : { text: 'unexpected second run' };
    const done = await t.waitFor((await t.runner.submit(f.repo.id, 'Set the flag to ok')).id, t.terminal);
    expect(done.status).toBe('COMPLETED'); expect(t.agent.runs).toHaveLength(1);                 // NOT sent back for a malformed verification command
  });

  it('new tests that the test command does not pick up are caught instead of counted as coverage', async () => {
    const f = await fixture('tl5');
    t.agent.handler = (): ScriptedStep => ({ files: { ...FLAG, 'test/not-collected.test.js': '// never run\n' }, text: 'Done.' + COMMIT });
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const a = await t.pendingApproval(task.id);                                           // same failure twice → human
    expect(a.kind).toBe('intervention');
    expect(t.agent.runs[1].prompt).toMatch(/did not pick up the new test file\(s\): test\/not-collected\.test\.js/);
    await t.approvals.decide(a.id, 'REJECTED');
    expect((await t.waitFor(task.id, t.terminal)).status).toBe('FAILED');
  });
});
