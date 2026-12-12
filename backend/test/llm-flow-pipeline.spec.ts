import { execFileSync } from 'child_process';
import { makeOrchRepo } from './support/orch';
import { makeLlmApp, sys, last } from './support/llm-app';
import { FakeReply } from './support/fake-openai';

jest.setTimeout(240_000);
const remoteFile = (remote: string, branch: string, file: string) => execFileSync('git', ['--git-dir', remote, 'show', `${branch}:${file}`], { encoding: 'utf8' });
const factoryBranch = (remote: string) => execFileSync('git', ['--git-dir', remote, 'branch', '--format=%(refname:short)'], { encoding: 'utf8' }).split('\n').find((b) => b.startsWith('factory/'))!;

const BIG = Array.from({ length: 300 }, (_, i) => `export function helper${i}(x: number) {\n    return x + ${i};\n}\n`).join('\n') + `\nexport const FLAG = 'init';\n`;
const TEST = { path: 'test/flag.test.js', action: 'write', content: "require('assert').ok(true);\n" };

/** Pipeline stages answered by a model that returns SMALL patches (search/replace) instead of whole files. */
const pipelineModel = (coder: (prompt: string, attempt: number) => unknown) => { let coderCalls = 0; return (b: any): FakeReply => {
  const s = sys(b); const prompt = String(b.messages[1]?.content ?? '');
  if (/Requirements analyst/.test(s)) return { content: JSON.stringify({ functional: ['Set FLAG to ok'], technical: [], acceptanceCriteria: ['FLAG equals ok'], constraints: [], assumptions: [], clarifications: [] }) };
  if (/Role: Planner/.test(s)) return { content: JSON.stringify({ summary: 'Set the flag', files: [{ path: 'src/flag.ts', action: 'modify', reason: 'holds the flag', symbols: ['FLAG'] }], apiChanges: [], tests: [{ path: 'test/flag.test.js', description: 'covers the flag' }], sequence: ['edit'], newDependencies: [] }) };
  if (/Impact and risk analyst/.test(s)) return { content: JSON.stringify({ riskLevel: 'low', rationale: 'trivial' }) };
  if (/Role: Coder/.test(s)) return { content: JSON.stringify(coder(prompt, ++coderCalls)) };
  return { status: 500, error: `unrouted: ${s.slice(0, 80)}` };
}; };
void last;

describe('pipeline mode on an OpenAI-compatible model (real app, real provider, fake model server)', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
  const run = async (name: string, files: Record<string, string>, coder: (p: string, n: number) => unknown, expectFail = false) => {
    const t = await makeLlmApp('pipeline', pipelineModel(coder)); cleanups.push(t.close);
    const f = makeOrchRepo(name, { remote: true, files }); cleanups.push(f.cleanup);
    const repo = await t.register(f.dir, `${name}-${Date.now()}`);
    const task = await t.runner.submit(repo.id, 'Set the flag to ok'); const done = await t.waitFor(task.id, t.terminal);
    if (done.status !== 'COMPLETED' && !expectFail) console.log('TASK FAILED:', done.error, '\n', (await t.events(task.id)).map((e: any) => e.message).join('\n'));
    return { t, f, task, done };
  };

  it('a patch (not the whole file) changes only the targeted lines of a large file, and the branch is pushed', async () => {
    const { t, f, done } = await run('pipe-patch', { 'src/flag.ts': BIG }, () => ({ summary: 'set flag', edits: [{ path: 'src/flag.ts', action: 'replace', search: "export const FLAG = 'init';", replace: "export const FLAG = 'ok';" }, TEST] }));
    expect(done.status).toBe('COMPLETED'); const b = factoryBranch(f.remote!);
    const after = remoteFile(f.remote!, b, 'src/flag.ts'); expect(after).toBe(BIG.replace("'init'", "'ok'"));           // every other byte of the 300-function file is untouched
    const diff = execFileSync('git', ['--git-dir', f.remote!, 'diff', '--numstat', `main..${b}`, '--', 'src/flag.ts'], { encoding: 'utf8' }).trim(); expect(diff).toMatch(/^1\s+1\s+src\/flag.ts$/);
    expect(t.srv.requests.some((r) => /Role: Coder/.test(r.messages[0].content) && /replace" edits, never the whole file/.test(r.messages[0].content))).toBe(true);
  });

  it('a patch with drifted whitespace is still applied exactly once; an ambiguous one is sent back with the matching lines and then fixed', async () => {
    const src = "export function a() {\n    return 1;\n}\nexport function b() {\n    return 1;\n}\nexport const FLAG = 'init';\n";
    const { t, f, done } = await run('pipe-retry', { 'src/flag.ts': src }, (_p, n) => (n === 1
      ? { summary: 'ambiguous', edits: [{ path: 'src/flag.ts', action: 'replace', search: 'return 1;', replace: 'return 2;' }] }
      : { summary: 'fixed', edits: [{ path: 'src/flag.ts', action: 'replace', search: "export const FLAG = 'init';  ", replace: "export const FLAG = 'ok';" }, TEST] }));
    expect(done.status).toBe('COMPLETED'); expect(remoteFile(f.remote!, factoryBranch(f.remote!), 'src/flag.ts')).toBe(src.replace("'init'", "'ok'"));
    const second = t.srv.requests.filter((r) => /Role: Coder/.test(r.messages[0].content))[1].messages[1].content as string;
    expect(second).toMatch(/matches 2 places in src\/flag.ts \(lines 2, 5\)/);                                        // the model was told exactly why and where
  });

  it('a patch that cannot apply after the repair rounds fails the task cleanly: nothing is pushed', async () => {
    const { f, done } = await run('pipe-bad', {}, () => ({ summary: 'bad', edits: [{ path: 'src/flag.ts', action: 'replace', search: 'this text does not exist anywhere', replace: 'x' }] }), true);
    expect(done.status).toBe('FAILED'); expect(done.error).toMatch(/invalid edits.*not found/); expect(factoryBranch(f.remote!)).toBeUndefined();
  });
});
