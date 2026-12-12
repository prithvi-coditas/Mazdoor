import { execFileSync } from 'child_process';
import { makeOrchRepo } from './support/orch';
import { makeLlmApp, last } from './support/llm-app';
import { FakeReply } from './support/fake-openai';

jest.setTimeout(240_000);
const FLAG = (v: string) => `export const FLAG = '${v}';\n`;
const remoteFile = (remote: string, branch: string, file: string) => execFileSync('git', ['--git-dir', remote, 'show', `${branch}:${file}`], { encoding: 'utf8' });
const branches = (remote: string) => execFileSync('git', ['--git-dir', remote, 'branch', '--format=%(refname:short)'], { encoding: 'utf8' }).split('\n').filter(Boolean);

const TEST_FILE = { path: 'test/flag.test.js', content: "const assert = require('assert');\nassert.ok(true);\n" };
/** A model that behaves like a tool-using agent: first edit uses `firstValue`; when sent back it fixes the flag or adds the missing test; then it finishes. */
const agentModel = (firstValue: string) => (b: any): FakeReply => {
  const l = last(b); const text = String(l.content ?? '');
  if (l.role === 'user' && /^Task:/.test(text)) return { calls: [{ name: 'edit_file', args: { path: 'src/flag.ts', old_text: "'init'", new_text: `'${firstValue}'` } }] };
  if (l.role === 'user' && /NOT done yet[\s\S]*\[tests\]/.test(text)) return { calls: [{ name: 'write_file', args: TEST_FILE }] };   // the finish gate: deliverables still missing
  if (l.role === 'user' && /WHAT FAILED: No tests were added/.test(text)) return { calls: [{ name: 'write_file', args: TEST_FILE }] };
  if (l.role === 'user' && /WHAT FAILED/.test(text)) return { calls: [{ name: 'edit_file', args: { path: 'src/flag.ts', old_text: `'${firstValue}'`, new_text: "'ok'" } }] };
  if (l.role === 'tool' && /^OK: /.test(text)) return { content: 'Set the flag.\nCOMMIT: feat(flag): set the flag to ok' };
  return { status: 500, error: `unexpected conversation state: ${l.role} ${text.slice(0, 80)}` };
};
const finish = async (t: any, task: { id: string }) => {
  const done = await t.waitFor(task.id, t.terminal);
  if (done.status !== 'COMPLETED') console.log('TASK FAILED:', done.error, '\n', (await t.events(task.id)).map((e: any) => e.message).join('\n'));
  return done;
};

describe('agent mode on an OpenAI-compatible model (real app, real tool loop, fake model server)', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

  it('plain flow: the model edits through tools, the app tests/reviews, and a branch is pushed; the Claude CLI is never involved', async () => {
    const t = await makeLlmApp('agent', agentModel('ok')); cleanups.push(t.close);
    const f = makeOrchRepo('llm-agent-ok', { remote: true }); cleanups.push(f.cleanup);
    const repo = await t.register(f.dir, `agent-ok-${Date.now()}`);
    const task = await t.runner.submit(repo.id, 'Set the flag to ok');
    const done = await finish(t, task);
    expect(done.status).toBe('COMPLETED'); expect(done.retryCount).toBe(0);   // no correction cycle: the finish gate asked for the missing test inside the same agent run
    const branch = branches(f.remote!).find((b) => b.startsWith('factory/'))!; expect(branch).toBeTruthy();
    expect(remoteFile(f.remote!, branch, 'src/flag.ts')).toBe(FLAG('ok'));
    expect(execFileSync('git', ['--git-dir', f.remote!, 'log', '-1', '--format=%s', branch], { encoding: 'utf8' }).trim()).toBe('feat(flag): set the flag to ok');   // the COMMIT line from the model
    expect(remoteFile(f.remote!, 'main', 'src/flag.ts')).toBe(FLAG('init'));                                                                                 // the source branch is untouched
    const ev = (await t.events(task.id)).map((e) => e.message); expect(ev.some((m) => /^Agent: \d+ turns, \$0.000/.test(m))).toBe(true);
    expect(remoteFile(f.remote!, branch, 'test/flag.test.js')).toMatch(/assert/);   // the test the model wrote through write_file was committed too
    expect(t.srv.requests.some((r) => r.tools?.length === 6)).toBe(true);
  });

  it('a wrong first attempt is sent back with a structured brief, the same conversation continues, and the fix is pushed', async () => {
    const t = await makeLlmApp('agent', agentModel('bad')); cleanups.push(t.close);
    const f = makeOrchRepo('llm-agent-fix', { remote: true }); cleanups.push(f.cleanup);
    const repo = await t.register(f.dir, `agent-fix-${Date.now()}`);
    const task = await t.runner.submit(repo.id, 'Set the flag to ok');
    const done = await finish(t, task);
    expect(done.status).toBe('COMPLETED'); expect(done.retryCount).toBe(1);   // the missing test came from the finish gate in the same run; only the wrong value needed a correction cycle
    const branch = branches(f.remote!).find((b) => b.startsWith('factory/'))!; expect(remoteFile(f.remote!, branch, 'src/flag.ts')).toBe(FLAG('ok'));
    const agentReqs = t.srv.requests.filter((r) => r.tools); const resumed = JSON.stringify(agentReqs[agentReqs.length - 1].messages);
    expect(resumed).toMatch(/Task:\\nSet the flag to ok/); expect(resumed).toMatch(/WHAT FAILED[\s\S]*LIKELY CAUSE[\s\S]*DO:/);   // one continuous conversation + the triage brief
  });

  it('a model without native tool calling still completes (text protocol fallback), end to end', async () => {
    const textModel = (b: any): FakeReply => {
      if (b.tools) return { status: 400, error: 'tools are not supported by this model' };
      const l = last(b); const text = String(l.content ?? '');
      if (/^Task:/.test(text)) return { content: '```tool\n{"tool":"edit_file","args":{"path":"src/flag.ts","old_text":"\'init\'","new_text":"\'ok\'"}}\n```' };
      if (/NOT done yet[\s\S]*\[tests\]/.test(text) || /WHAT FAILED: No tests were added/.test(text)) return { content: '```tool\n{"tool":"write_file","args":{"path":"test/flag.test.js","content":"require(\'assert\').ok(true);\\n"}}\n```' };
      if (/^Result of (edit_file|write_file):\nOK/.test(text)) return { content: 'Done.\nCOMMIT: feat: flag ok' };
      return { status: 500, error: `unexpected: ${text.slice(0, 80)}` };
    };
    const t = await makeLlmApp('agent', textModel); cleanups.push(t.close);
    const f = makeOrchRepo('llm-agent-text', { remote: true }); cleanups.push(f.cleanup);
    const repo = await t.register(f.dir, `agent-text-${Date.now()}`);
    const done = await finish(t, await t.runner.submit(repo.id, 'Set the flag to ok'));
    expect(done.status).toBe('COMPLETED'); expect(remoteFile(f.remote!, branches(f.remote!).find((b) => b.startsWith('factory/'))!, 'src/flag.ts')).toBe(FLAG('ok'));
  });

  it('cancelling stops the run even while the model call is in flight', async () => {
    const t = await makeLlmApp('agent', (b) => (b.tools ? { content: 'thinking', delayMs: 20_000 } : { status: 500 })); cleanups.push(t.close);
    const f = makeOrchRepo('llm-agent-cancel', { remote: true }); cleanups.push(f.cleanup);
    const repo = await t.register(f.dir, `agent-cancel-${Date.now()}`);
    const task = await t.runner.submit(repo.id, 'Set the flag to ok');
    await t.waitFor(task.id, (x) => x.currentStage === 'coder' && x.status === 'RUNNING'); await new Promise((r) => setTimeout(r, 800));
    const t0 = Date.now(); await t.runner.cancel(task.id); const done = await t.waitFor(task.id, t.terminal, 30_000);
    expect(done.status).toBe('CANCELLED'); expect(Date.now() - t0).toBeLessThan(10_000); expect(branches(f.remote!).filter((b) => b.startsWith('factory/'))).toEqual([]);
  });
});
