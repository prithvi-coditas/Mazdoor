import { splitDiff, mergeReviews, ReviewerAgent } from '../src/agents/reviewer.agent';
import { LlmService } from '../src/llm/llm.service';
import { ScriptedLlm } from './support/scripted-llm';
import { loadConfig } from '../src/config/config';
import { LlmToolAgentRunner } from '../src/agents/llm-agent.runner';
import { makeApp, makeOrchRepo } from './support/orch';
import { PlanSchema, ImpactSchema } from '../src/agents/schemas';
import { buildImpactReport } from '../src/agents/risk-policy';

process.env.AGENT_MODE = 'agent'; process.env.REQUIRE_TESTS = 'false';
jest.setTimeout(180_000);

describe('a dropped connection does not end a long agent run', () => {
  it('the same turn is retried after a pause; the failed attempts do not count as turns; a trace line records the wait', async () => {
    const runner = new LlmToolAgentRunner(loadConfig({ ...process.env, LLM_NET_PAUSE_MS: '5' } as any));
    let calls = 0;
    (runner as any)._client = { chat: async () => { calls++; if (calls <= 3) throw new TypeError('fetch failed'); return { content: 'Done.\nCOMMIT: feat: x', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'stop' }; } };
    const r = await runner.run({ worktree: process.cwd(), prompt: 'x', systemAppend: 'S', env: process.env, allowedBash: [] });
    expect(r.isError).toBe(false); expect(r.turns).toBe(1); expect(calls).toBe(4);
    expect(r.trace!.filter((t) => /model unreachable/.test(t))).toHaveLength(3);
  });
  it('gives up after 8 waits (it does not hang forever)', async () => {
    const runner = new LlmToolAgentRunner(loadConfig({ ...process.env, LLM_NET_PAUSE_MS: '1' } as any));
    (runner as any)._client = { chat: async () => { throw new TypeError('fetch failed'); } };
    await expect(runner.run({ worktree: process.cwd(), prompt: 'x', systemAppend: 'S', env: process.env, allowedBash: [] })).rejects.toThrow(/fetch failed/);
  });
});

describe('the reviewer sees ALL of a large diff', () => {
  const file = (n: string, kb: number) => `diff --git a/${n} b/${n}\n--- a/${n}\n+++ b/${n}\n${'+const x = 1;\n'.repeat(Math.ceil((kb * 1000) / 13))}`;
  it('splitDiff groups whole files into chunks under the limit', () => {
    const big = [file('a.ts', 30), file('b.ts', 30), file('c.ts', 30), file('d.ts', 10)].join('');
    const parts = splitDiff(big, 50_000);
    expect(parts.length).toBe(3); for (const p of parts) expect(p.startsWith('diff --git ')).toBe(true);
    expect(parts.join('')).toBe(big);                                                              // nothing lost, nothing cut inside a file
    expect(splitDiff('small', 50_000)).toEqual(['small']);
  });
  it('a big diff costs one review call per part, and the findings are merged (a rejection in ANY part rejects)', async () => {
    const prov = new ScriptedLlm(); let n = 0;
    prov.handlers.reviewer = () => (++n === 2 ? { verdict: 'reject', summary: 'part 2 bad', issues: [{ severity: 'major', category: 'breaks_functionality', file: 'b.ts', description: 'wrong result in b' }], testAdequacy: 'adequate', testGaps: [], checks: {} } : { verdict: 'approve', summary: 'fine', issues: [], testAdequacy: 'adequate', testGaps: [], checks: {} });
    const reviewer = new ReviewerAgent(new LlmService(prov, loadConfig({ ...process.env } as any)));
    const plan = PlanSchema.parse({ summary: 's', files: ['a.ts', 'b.ts', 'c.ts'].map((p) => ({ path: p, action: 'modify', reason: 'r', symbols: [] })), sequence: ['s'] });
    const big = [file('a.ts', 40), file('b.ts', 40), file('c.ts', 40)].join('');
    const out = await reviewer.run({ requirements: { functional: ['x'], technical: [], acceptanceCriteria: [], constraints: [], assumptions: [], clarifications: [] } as any, plan, impact: buildImpactReport(ImpactSchema.parse({}), plan, { dependents: [], testsImporting: [] }), diff: big, changedFiles: ['a.ts', 'b.ts', 'c.ts'], tests: { status: 'PASSED', checks: [], acceptance: [], relevantTests: [], summary: 'ok', executed: 1, passedCount: 1, failedCount: 0 } as any });
    expect(prov.count('reviewer')).toBe(3); expect(out.approved).toBe(false); expect(out.issues.map((i) => i.file)).toEqual(['b.ts']);
    expect(mergeReviews([{ issues: [], summary: 'a', testGaps: [], testAdequacy: 'adequate' }, { issues: [], summary: 'b', testGaps: ['g'], testAdequacy: 'gaps' }] as any).testAdequacy).toBe('gaps');
  });
});

describe('purely additive database changes are decided by the factory; anything destructive still asks', () => {
  const mig = (sql: string) => (i: any): any => ({ files: { 'migrations/0001_add.sql': sql, 'src/flag.ts': "export const FLAG = 'ok';\n" }, text: 'Added.\nCOMMIT: feat: add table' });
  it('CREATE TABLE / ADD COLUMN: auto-approved, recorded as a factory decision, no human needed', async () => {
    const t = await makeApp(); const r = makeOrchRepo('mig-ok', { remote: true });
    try {
      t.llm.reset(); t.agent.reset(); t.agent.handler = mig('CREATE TABLE plans (id serial primary key);\nALTER TABLE voyages ADD COLUMN note text;\nCREATE INDEX plans_idx ON plans (id);\n');
      const repo = await t.register(r.dir, `migok-${Date.now()}`);
      const done = await t.waitFor((await t.runner.submit(repo.id, 'Add the plans table')).id, t.terminal);
      expect(done.status).toBe('COMPLETED');
      expect((await t.events(done.id)).some((e) => /^Auto-approved: the database change is additive only/.test(e.message))).toBe(true);
      expect((await t.prisma.approval.findMany({ where: { taskId: done.id } })).filter((a) => a.kind === 'risk')).toHaveLength(0);
    } finally { await t.close(); r.cleanup(); }
  });
  it('DROP / TRUNCATE / RENAME / column type change still need a human', async () => {
    const t = await makeApp(); const r = makeOrchRepo('mig-bad', { remote: true });
    try {
      t.llm.reset(); t.agent.reset(); t.agent.handler = mig('CREATE TABLE plans (id serial primary key);\nDROP TABLE old_things;\n');
      const repo = await t.register(r.dir, `migbad-${Date.now()}`);
      const task = await t.runner.submit(repo.id, 'Add the plans table');
      const a = await t.pendingApproval(task.id);
      expect(a.kind).toBe('risk'); expect(a.reason).toMatch(/Database schema\/migration file touched/);
      await t.runner.cancel(task.id); await t.waitFor(task.id, t.terminal);
    } finally { await t.close(); r.cleanup(); }
  });
});

describe('scratch files the agent leaves behind are not committed', () => {
  it('an unreferenced debug script is removed; a file that other code uses, and real tests, are kept', async () => {
    const t = await makeApp(); const r = makeOrchRepo('scratch1', { remote: true });
    try {
      t.llm.reset(); t.agent.reset();
      t.agent.handler = (): any => ({ files: {
        'src/flag.ts': "import './debug-panel';\nexport const FLAG = 'ok';\n", 'src/debug-panel.ts': 'export const panel = 1;\n',          // referenced by flag.ts: part of the change
        'tmp-check.js': "console.log('scratch');\n", 'src/scratch_notes.txt': 'notes\n', 'notes.bak': 'old\n',                                // not referenced: scratch
        'test/tmp-values.test.js': "require('assert').ok(true);\n",                                                                       // a real test: never removed
      }, text: 'Done.\nCOMMIT: feat: flag' });
      const repo = await t.register(r.dir, `scratch-${Date.now()}`);
      const done = await t.waitFor((await t.runner.submit(repo.id, 'Set the flag to ok')).id, t.terminal);
      expect(done.status).toBe('COMPLETED');
      const names = require('child_process').execFileSync('git', ['show', '--name-only', '--format=', done.workBranch!], { cwd: r.remote, encoding: 'utf8' }).split('\n');
      for (const kept of ['src/flag.ts', 'src/debug-panel.ts', 'test/tmp-values.test.js']) expect(names).toContain(kept);
      for (const gone of ['tmp-check.js', 'src/scratch_notes.txt', 'notes.bak']) expect(names).not.toContain(gone);
      expect((await t.events(done.id)).filter((e) => /^Removed scratch file/.test(e.message))).toHaveLength(3);
    } finally { await t.close(); r.cleanup(); }
  });
});

