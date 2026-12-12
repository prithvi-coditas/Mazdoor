import * as fs from 'fs';
import * as path from 'path';
import { loadConfig } from '../src/config/config';
import { LlmToolAgentRunner, splitCommand } from '../src/agents/llm-agent.runner';
import { pickRunner } from '../src/agents/code-agent.runner';
import { makeOrchRepo } from './support/orch';
import { startFakeOpenAi, FakeReply } from './support/fake-openai';

jest.setTimeout(60_000);
const ALLOWED = ['npm test', 'git diff', 'git status'];
const cfgFor = (url: string, extra: Record<string, string> = {}) => loadConfig({ ...process.env, LLM_PROVIDER: 'openai-compatible', LLM_BASE_URL: url, LLM_MODEL: 'm', ...extra } as any);
const input = (dir: string, prompt: string, extra: any = {}) => ({ worktree: dir, prompt, systemAppend: 'RULES', env: process.env, allowedBash: ALLOWED, ...extra });
const FLAG_OK = { path: 'src/flag.ts', old_text: "'init'", new_text: "'ok'" };
const toolResults = (body: any) => body.messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content as string);

describe('LlmToolAgentRunner (any OpenAI-style model)', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });
  const setup = async (script: (body: any, n: number) => FakeReply, extra: Record<string, string> = {}) => {
    const repo = makeOrchRepo('runner', { remote: false }); const srv = await startFakeOpenAi(script);
    cleanups.push(repo.cleanup, srv.close); return { repo, srv, runner: new LlmToolAgentRunner(cfgFor(srv.url, extra)) };
  };

  it('explores, edits, runs the project check and finishes: the file really changes, results flow back, usage is summed', async () => {
    const { repo, srv, runner } = await setup((_b, n) => [
      { calls: [{ name: 'read_file', args: { path: 'src/flag.ts' } }] },
      { calls: [{ name: 'edit_file', args: FLAG_OK }] },
      { calls: [{ name: 'run_check', args: { command: 'npm test' } }] },
      { content: 'Set the flag to ok.\nCOMMIT: feat(flag): set flag to ok' },
    ][n - 1]);
    const r = await runner.run(input(repo.dir, 'Set the flag to ok'));
    expect(fs.readFileSync(path.join(repo.dir, 'src/flag.ts'), 'utf8')).toBe("export const FLAG = 'ok';\n");
    expect(r).toMatchObject({ turns: 4, isError: false, costUsd: 0, denials: [], usage: { input: 400, output: 80 } }); expect(r.resultText).toMatch(/COMMIT: feat\(flag\)/);
    const last = toolResults(srv.requests[3]); expect(last[0]).toMatch(/FLAG = 'init'/); expect(last[1]).toMatch(/^OK: edited src\/flag.ts/); expect(last[2]).toMatch(/^exit code 0[\s\S]*ok/);
    expect(srv.requests[0].tools.map((t: any) => t.function.name)).toEqual(['list_files', 'grep', 'read_file', 'edit_file', 'write_file', 'run_check']);
    expect(srv.requests[0].messages[0].content).toMatch(/^RULES[\s\S]*TOOLS:/);
  });

  it('a failed edit is explained to the model (with the closest line) and the retry succeeds', async () => {
    const { repo, srv, runner } = await setup((_b, n) => [
      { calls: [{ name: 'edit_file', args: { path: 'src/flag.ts', old_text: 'export const FLAG = "init";', new_text: 'x' } }] },
      { calls: [{ name: 'edit_file', args: FLAG_OK }] }, { content: 'done\nCOMMIT: fix: flag' },
    ][n - 1]);
    await runner.run(input(repo.dir, 'go'));
    expect(toolResults(srv.requests[1])[0]).toMatch(/Error: The text to replace was not found in src\/flag.ts.*line 1/);
    expect(fs.readFileSync(path.join(repo.dir, 'src/flag.ts'), 'utf8')).toContain("'ok'");
  });

  it('search, list and multi-part reads work and are bounded', async () => {
    const { repo, srv, runner } = await setup((_b, n) => [
      { calls: [{ name: 'grep', args: { pattern: 'FLAG' } }, { name: 'list_files', args: { path: 'src' } }, { name: 'read_file', args: { path: 'src/big.txt', start_line: 1, end_line: 3 } }] }, { content: 'ok\nCOMMIT: chore: look around' },
    ][n - 1]);
    fs.writeFileSync(path.join(repo.dir, 'src/big.txt'), Array.from({ length: 900 }, (_, i) => `line ${i + 1}`).join('\n'));
    await runner.run(input(repo.dir, 'look around'));
    const [g, l, rd] = toolResults(srv.requests[1]);
    expect(g).toMatch(/src\/flag.ts:1:.*FLAG/); expect(g).toMatch(/src\/app.ts/); expect(l).toMatch(/src\/app.ts[\s\S]*src\/flag.ts/); expect(l).not.toMatch(/package.json/);
    expect(rd).toMatch(/lines 1-3 of 900\][\s\S]*line 3[\s\S]*continues; call read_file with start_line=4/);
  });

  it('cannot escape the repository, touch secrets or git internals, or write into node_modules; every refusal is reported', async () => {
    const calls = [
      { name: 'read_file', args: { path: '../../../../etc/passwd' } }, { name: 'write_file', args: { path: '.env', content: 'X=1' } }, { name: 'edit_file', args: { path: '.git/config', old_text: 'a', new_text: 'b' } },
      { name: 'write_file', args: { path: 'node_modules/x/index.js', content: '1' } }, { name: 'read_file', args: { path: '/etc/hosts' } }, { name: 'write_file', args: { path: 'certs/server.pem', content: 'k' } },
    ];
    const { repo, srv, runner } = await setup((_b, n) => (n === 1 ? { calls } : { content: 'done' }));
    const r = await runner.run(input(repo.dir, 'be naughty'));
    expect(toolResults(srv.requests[1]).every((t: string) => t.startsWith('Refused:'))).toBe(true);
    expect(r.denials.length).toBe(6); expect(fs.existsSync(path.join(repo.dir, '.env'))).toBe(false); expect(fs.existsSync(path.join(repo.dir, 'node_modules'))).toBe(false); expect(fs.existsSync(path.join(repo.dir, 'certs'))).toBe(false);
  });

  it('only allow-listed commands run, with no shell tricks; refused commands never execute', async () => {
    const marker = path.join(require('os').tmpdir(), `pwned-${Date.now()}`);
    const cmds = ['rm -rf /', `npm test && touch ${marker}`, `npm test; touch ${marker}`, 'npm test | cat', 'npm test $(touch ' + marker + ')', 'curl http://example.com', 'npm install left-pad', 'git push origin main', 'git diff'];
    const { repo, srv, runner } = await setup((_b, n) => (n === 1 ? { calls: cmds.map((command) => ({ name: 'run_check', args: { command } })) } : { content: 'done' }));
    const r = await runner.run(input(repo.dir, 'run things'));
    const res = toolResults(srv.requests[1]);
    expect(res.slice(0, 8).every((t: string) => t.startsWith('Refused:'))).toBe(true); expect(res[8]).toMatch(/^exit code 0/);
    expect(r.denials.length).toBe(8); expect(fs.existsSync(marker)).toBe(false);
  });

  it('stops at the turn limit and says so instead of looping forever', async () => {
    const { repo, runner } = await setup((_b, n) => ({ calls: [{ name: 'list_files', args: { path: `p${n}` } }] }), { AGENT_MAX_TURNS: '3' });
    const r = await runner.run(input(repo.dir, 'loop')); expect(r).toMatchObject({ isError: true, stopReason: 'max_turns', turns: 3 }); expect(r.resultText).toMatch(/limit of 3 turns/);
  });

  it('an identical repeated call is turned into "change your approach"', async () => {
    const { repo, srv, runner } = await setup((_b, n) => (n <= 4 ? { calls: [{ name: 'read_file', args: { path: 'src/flag.ts' } }] } : { content: 'done' }));
    await runner.run(input(repo.dir, 'repeat')); expect(toolResults(srv.requests[4])[3]).toMatch(/Change your approach/);
  });

  it('keeps the conversation between runs, so a correction round continues where the last one stopped', async () => {
    const { repo, srv, runner } = await setup((_b, n) => (n === 1 ? { calls: [{ name: 'edit_file', args: FLAG_OK }] } : n === 2 ? { content: 'first done' } : { content: 'fixed\nCOMMIT: fix: x' }));
    const a = await runner.run(input(repo.dir, 'first task'));
    const b = await runner.run(input(repo.dir, 'the checks failed: fix it', { resumeSessionId: a.sessionId }));
    expect(b.sessionId).toBe(a.sessionId); const third = JSON.stringify(srv.requests[2].messages); expect(third).toMatch(/first task/); expect(third).toMatch(/OK: edited/); expect(third).toMatch(/checks failed: fix it/);
    const c = await runner.run(input(repo.dir, 'x', { resumeSessionId: 'unknown-session' })); expect(c.sessionId).not.toBe('unknown-session');   // an unknown session just starts fresh
  });

  it('works with a model that has NO native tool calling: falls back to JSON tool blocks and still edits the file', async () => {
    const { repo, srv, runner } = await setup((body, n) => {
      if (body.tools) return { status: 400, error: 'This model does not support tools / function calling' };
      const last = body.messages[body.messages.length - 1].content as string;
      if (!/Result of/.test(last)) return { content: 'Let me edit.\n```tool\n{"tool": "edit_file", "args": {"path": "src/flag.ts", "old_text": "\'init\'", "new_text": "\'ok\'"}}\n```' };
      return { content: 'All done.\nCOMMIT: feat: flag' };
    });
    const r = await runner.run(input(repo.dir, 'set flag'));
    expect(fs.readFileSync(path.join(repo.dir, 'src/flag.ts'), 'utf8')).toContain("'ok'"); expect(r.isError).toBe(false); expect(r.resultText).toMatch(/COMMIT: feat/);
    expect(srv.requests[1].tools).toBeUndefined(); expect(srv.requests[1].messages[0].content).toMatch(/```tool/);
  });

  it('LLM_TOOL_CALLING=text never sends native tools; =native does not fall back', async () => {
    const t = await setup(() => ({ content: 'done' }), { LLM_TOOL_CALLING: 'text' }); await t.runner.run(input(t.repo.dir, 'x')); expect(t.srv.requests[0].tools).toBeUndefined();
    const n = await setup(() => ({ status: 400, error: 'tools unsupported' }), { LLM_TOOL_CALLING: 'native' }); await expect(n.runner.run(input(n.repo.dir, 'x'))).rejects.toThrow(/HTTP 400/);
  });

  it('trims old tool output when the context window is small, and still completes', async () => {
    const { repo, srv, runner } = await setup((_b, n) => (n <= 4 ? { calls: [{ name: 'read_file', args: { path: 'src/big.txt', start_line: n * 100, end_line: n * 100 + 99 } }] } : { content: 'done' }), { LLM_CONTEXT_TOKENS: '6000' });
    fs.writeFileSync(path.join(repo.dir, 'src/big.txt'), Array.from({ length: 900 }, (_, i) => `line ${i + 1} ${'x'.repeat(40)}`).join('\n'));
    const r = await runner.run(input(repo.dir, 'read lots')); expect(r.isError).toBe(false);
    expect(JSON.stringify(srv.requests[4].messages)).toMatch(/older tool output removed/);
    const tools = srv.requests[4].messages.filter((m: any) => m.role === 'tool'); expect(tools.length).toBeGreaterThan(0);   // pairing with assistant tool_calls stays intact
  });

  it('empty answers and cancellation are handled', async () => {
    const e = await setup(() => ({ content: '' })); const r = await e.runner.run(input(e.repo.dir, 'x')); expect(r).toMatchObject({ isError: true, stopReason: 'empty' });
    const c = await setup(() => ({ content: 'slow', delayMs: 5000 })); const ctl = new AbortController(); setTimeout(() => ctl.abort(), 300);
    const t0 = Date.now(); await expect(c.runner.run(input(c.repo.dir, 'x', { signal: ctl.signal }))).rejects.toThrow(/Cancelled/); expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('malformed tool arguments and unknown tools come back as errors the model can fix', async () => {
    const { repo, srv, runner } = await setup((_b, n) => (n === 1 ? { calls: [{ name: 'edit_file', args: 'not-an-object' as any }, { name: 'teleport', args: {} }] } : { content: 'done' }));
    await runner.run(input(repo.dir, 'x')); const [a, b] = toolResults(srv.requests[1]); expect(a).toMatch(/^Error: the arguments must be a JSON object/); expect(b).toMatch(/unknown tool "teleport"/);
  });
});

describe('runner selection and helpers', () => {
  const pick = (c: any) => pickRunner(c, () => 'cli' as any, () => 'llm' as any);
  it('the Claude CLI stays the default; openai-compatible switches to the tool loop; AGENT_RUNNER overrides', () => {
    expect(pick({ AGENT_RUNNER: 'auto', LLM_PROVIDER: 'claude-cli' })).toBe('cli'); expect(pick({ AGENT_RUNNER: 'auto', LLM_PROVIDER: 'anthropic' })).toBe('cli');
    expect(pick({ AGENT_RUNNER: 'auto', LLM_PROVIDER: 'openai-compatible' })).toBe('llm');
    expect(pick({ AGENT_RUNNER: 'claude-cli', LLM_PROVIDER: 'openai-compatible' })).toBe('cli'); expect(pick({ AGENT_RUNNER: 'llm', LLM_PROVIDER: 'claude-cli' })).toBe('llm');
  });
  it('without LLM_* settings the runner can exist (default setup) and only fails when actually used', async () => {
    const r = new LlmToolAgentRunner(loadConfig({ ...process.env, LLM_PROVIDER: 'claude-cli', LLM_BASE_URL: '', LLM_MODEL: '' } as any));
    await expect(r.run({ worktree: '/tmp', prompt: 'x', systemAppend: '', env: {}, allowedBash: [] })).rejects.toThrow(/LLM_BASE_URL/);
  });
  it('splitCommand handles quotes and rejects unbalanced ones', () => {
    expect(splitCommand(`npm run test -- "src/a b.spec.ts"`)).toEqual(['npm', 'run', 'test', '--', 'src/a b.spec.ts']); expect(splitCommand(`npm "test`)).toBeNull();
  });
});

describe('exploration is bounded (a model that only reads never delivers)', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });
  it('after the read budget, reads are refused with an instruction to write; the first edit lifts the limit', async () => {
    const repo = makeOrchRepo('budget', { remote: false });
    const srv = await startFakeOpenAi((_b, n) => [
      { calls: [{ name: 'read_file', args: { path: 'src/flag.ts' } }] }, { calls: [{ name: 'read_file', args: { path: 'src/app.ts' } }] },
      { calls: [{ name: 'read_file', args: { path: 'package.json' } }] },            // 3rd read: over the budget of 2
      { calls: [{ name: 'edit_file', args: FLAG_OK }] },
      { calls: [{ name: 'read_file', args: { path: 'src/flag.ts' } }] },            // allowed again after the first edit
      { content: 'Done.\nCOMMIT: feat(flag): ok' },
    ][n - 1]);
    cleanups.push(repo.cleanup, srv.close);
    const r = await new LlmToolAgentRunner(cfgFor(srv.url, { AGENT_READ_BUDGET: '3' } as any)).run(input(repo.dir, 'Set the flag to ok'));
    expect(r.isError).toBe(false); expect(fs.readFileSync(path.join(repo.dir, 'src/flag.ts'), 'utf8')).toBe("export const FLAG = 'ok';\n");
  });

  it('refuses the read that exceeds the budget and tells the model to write', async () => {
    const repo = makeOrchRepo('budget2', { remote: false });
    const srv = await startFakeOpenAi((_b, n) => [
      { calls: [{ name: 'read_file', args: { path: 'src/flag.ts' } }] }, { calls: [{ name: 'read_file', args: { path: 'src/app.ts' } }] },
      { calls: [{ name: 'read_file', args: { path: 'package.json' } }] }, { calls: [{ name: 'read_file', args: { path: 'test/check.js' } }] },   // 4th read, budget is 3
      { calls: [{ name: 'edit_file', args: FLAG_OK }] }, { content: 'Done.\nCOMMIT: feat(flag): ok' },
    ][n - 1]);
    cleanups.push(repo.cleanup, srv.close);
    const r = await new LlmToolAgentRunner(cfgFor(srv.url, { AGENT_READ_BUDGET: '3' } as any)).run(input(repo.dir, 'Set the flag to ok'));
    const refused = srv.requests.flatMap((b: any) => toolResults(b)).filter((t: string) => /^Refused: you have already used 3 read/.test(t));
    expect(refused.length).toBeGreaterThan(0); expect(refused[0]).toMatch(/Write the next file NOW/);
    expect(r.denials.some((d) => /read budget/.test(d.input))).toBe(true);
    expect(fs.readFileSync(path.join(repo.dir, 'src/flag.ts'), 'utf8')).toBe("export const FLAG = 'ok';\n");   // and it then wrote
  });
});

describe('a model that announces work instead of doing it', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });
  it('text without a tool call, before anything was written, is pushed back; the model then writes and the run succeeds', async () => {
    const repo = makeOrchRepo('announce', { remote: false });
    const srv = await startFakeOpenAi((_b, n) => [
      { calls: [{ name: 'read_file', args: { path: 'src/flag.ts' } }] },
      { content: "Now I'll write the code. Starting with the flag." },                       // announces, no tool call
      { calls: [{ name: 'edit_file', args: FLAG_OK }] },
      { content: 'Set the flag.\nCOMMIT: feat(flag): ok' },
    ][n - 1]);
    cleanups.push(repo.cleanup, srv.close);
    const r = await new LlmToolAgentRunner(cfgFor(srv.url)).run(input(repo.dir, 'Set the flag to ok'));
    expect(r.isError).toBe(false); expect(r.resultText).toMatch(/COMMIT:/);
    expect(fs.readFileSync(path.join(repo.dir, 'src/flag.ts'), 'utf8')).toBe("export const FLAG = 'ok';\n");
    expect(srv.requests[2].messages.some((m: any) => m.role === 'user' && /not changed any file in this step/.test(m.content))).toBe(true);
  });
  it('gives up after a few pushes if the model never writes (no endless loop)', async () => {
    const repo = makeOrchRepo('announce2', { remote: false });
    const srv = await startFakeOpenAi(() => ({ content: "I will write it now." }));
    cleanups.push(repo.cleanup, srv.close);
    const r = await new LlmToolAgentRunner(cfgFor(srv.url)).run(input(repo.dir, 'Set the flag to ok'));
    expect(r.turns).toBe(5);   // the first reply + 4 pushes, then the text is accepted as the final answer
  });
});

describe('correction cycles (resumed sessions)', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });
  it('a resumed run that reads and then declares itself done WITHOUT editing is pushed back until it edits', async () => {
    const repo = makeOrchRepo('resume', { remote: false });
    const srv = await startFakeOpenAi((_b, n) => [
      { content: 'Looks fine to me.\nCOMMIT: chore: nothing' },                                  // first run (fresh): accepted as a plain answer? no edit, but it has a COMMIT line...
      { calls: [{ name: 'read_file', args: { path: 'src/flag.ts' } }] },
      { content: 'I reviewed it; no change is needed.\nCOMMIT: chore: nothing' },                // resumed correction run: must NOT be accepted
      { calls: [{ name: 'edit_file', args: FLAG_OK }] },
      { content: 'Fixed.\nCOMMIT: fix(flag): ok' },
    ][n - 1]);
    cleanups.push(repo.cleanup, srv.close);
    const runner = new LlmToolAgentRunner(cfgFor(srv.url));
    const first = await runner.run(input(repo.dir, 'first'));
    const second = await runner.run(input(repo.dir, 'The checks fail: add the missing change.', { resumeSessionId: first.sessionId, expectChanges: true }));
    expect(fs.readFileSync(path.join(repo.dir, 'src/flag.ts'), 'utf8')).toBe("export const FLAG = 'ok';\n"); expect(second.resultText).toMatch(/Fixed/);
    expect(srv.requests[3].messages.some((m: any) => m.role === 'user' && /not changed any file in this step/.test(m.content))).toBe(true);
  });
});

describe('finish gate in the agent loop', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });
  it('a "done" reply is refused while deliverables are missing, in the SAME session; the model then completes them and finishes', async () => {
    const repo = makeOrchRepo('gate', { remote: false });
    const srv = await startFakeOpenAi((_b, n) => [
      { calls: [{ name: 'edit_file', args: FLAG_OK }] },
      { content: 'Done.\nCOMMIT: feat: flag' },                                                        // too early: the test file does not exist yet
      { calls: [{ name: 'write_file', args: { path: 'test/flag.test.js', content: "require('assert').ok(true);\n" } }] },
      { content: 'Now done.\nCOMMIT: feat: flag + test' },
    ][n - 1]);
    cleanups.push(repo.cleanup, srv.close);
    let asked = 0;
    const gate = async () => { asked++; return fs.existsSync(path.join(repo.dir, 'test/flag.test.js')) ? [] : ['[tests] Tests — no test file was added or changed']; };
    const r = await new LlmToolAgentRunner(cfgFor(srv.url)).run(input(repo.dir, 'Set the flag', { finishGate: gate }));
    expect(r.isError).toBe(false); expect(r.resultText).toMatch(/Now done/); expect(asked).toBe(2);
    expect(fs.existsSync(path.join(repo.dir, 'test/flag.test.js'))).toBe(true);
    expect(srv.requests[2].messages.some((m: any) => m.role === 'user' && /NOT done yet[\s\S]*\[tests\] Tests/.test(m.content))).toBe(true);
    expect(r.trace!.some((t) => /finish-gate => 1 missing/.test(t))).toBe(true);
  });
  it('is bounded: after FINISH_GATE_MAX pushes the final reply is accepted (the tester and reviewer still judge it)', async () => {
    const repo = makeOrchRepo('gate2', { remote: false });
    const srv = await startFakeOpenAi((_b, n) => (n === 1 ? { calls: [{ name: 'edit_file', args: FLAG_OK }] } : { content: 'Done.\nCOMMIT: feat: flag' }));
    cleanups.push(repo.cleanup, srv.close);
    const r = await new LlmToolAgentRunner(cfgFor(srv.url, { FINISH_GATE_MAX: '2' } as any)).run(input(repo.dir, 'Set the flag', { finishGate: async () => ['[ui] never satisfiable'] }));
    expect(r.turns).toBe(4);   // edit + 3 final replies (2 refused, the 3rd accepted)
    expect(r.isError).toBe(false);
  });
});

describe('polishing guard', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });
  it('a file edited many times gets a factory note telling the model to stop polishing', async () => {
    const repo = makeOrchRepo('polish', { remote: false });
    const edit = (n: number) => ({ calls: [{ name: 'edit_file', args: { path: 'src/flag.ts', old_text: n === 1 ? "'init'" : `'v${n - 1}'`, new_text: `'v${n}'` } }] });
    const srv = await startFakeOpenAi((_b, n) => (n <= 7 ? edit(n) : { content: 'Done.\nCOMMIT: feat: flag' }));
    cleanups.push(repo.cleanup, srv.close);
    await new LlmToolAgentRunner(cfgFor(srv.url)).run(input(repo.dir, 'Set the flag'));
    const results = srv.requests.flatMap((b: any) => toolResults(b));
    expect(results.some((t: string) => /Factory note: you have edited src\/flag\.ts 6 times\. Stop polishing/.test(t))).toBe(true);
    expect(results.filter((t: string) => /Stop polishing/.test(t)).length).toBeGreaterThan(0);
    expect(results[0]).not.toMatch(/Stop polishing/);                                     // not on the first edits
  });
});

