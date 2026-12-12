import { ChecklistItem, unmetItems, checklistForPrompt, vacuousTests } from '../src/agents/completeness';
import { ChecklistAgent } from '../src/agents/checklist.agent';
import { LlmService } from '../src/llm/llm.service';
import { ScriptedLlm } from './support/scripted-llm';
import { loadConfig } from '../src/config/config';

const items: ChecklistItem[] = [
  { id: '1', title: 'Planner logic', kind: 'backend', literals: [] },
  { id: '2', title: 'Plan table and migration', kind: 'db', literals: [] },
  { id: '3', title: 'Auto plan tab with buttons', kind: 'ui', literals: ['Auto plan', 'Generate plan', 'Approve plan'] },
  { id: '4', title: 'Tests', kind: 'tests', literals: [] },
  { id: '5', title: 'README', kind: 'docs', literals: [] },
];
const files = (m: Record<string, string>) => [Object.keys(m), (p: string) => m[p] ?? null] as const;

describe('finish gate: deterministic completeness check', () => {
  it('nothing built yet: every deliverable is reported missing, with the reason', () => {
    const [c, r] = files({});
    expect(unmetItems(items, c, r)).toHaveLength(5);
  });
  it('a schema-only first pass is NOT complete (this is the pattern that wasted correction cycles)', () => {
    const [c, r] = files({ 'apps/api/src/db/schema.ts': 'export const t = 1;', 'apps/api/drizzle/0001_x.sql': 'CREATE TABLE x();' });
    const u = unmetItems(items, c, r);
    expect(u.join('\n')).toMatch(/\[backend\] Planner logic/); expect(u.join('\n')).toMatch(/\[ui\]/); expect(u.join('\n')).toMatch(/\[tests\]/); expect(u.join('\n')).toMatch(/\[docs\]/);
    expect(u.join('\n')).not.toMatch(/\[db\]/);                                                      // the migration IS there
  });
  it('backend + db + tests + docs but a UI that lacks the exact labels is still incomplete', () => {
    const [c, r] = files({ 'apps/api/src/lib/planner.ts': 'x', 'apps/api/drizzle/0001.sql': 'x', 'apps/api/test/planner.test.ts': 'x', 'README.md': '# x', 'apps/web/src/pages/Plan.tsx': '<button>Generate plan</button>' });
    const u = unmetItems(items, c, r);
    expect(u).toHaveLength(1); expect(u[0]).toMatch(/\[ui\].*"Auto plan".*"Approve plan"/); expect(u[0]).not.toMatch(/Generate plan/);
  });
  it('complete work passes (case-insensitive text match; generated files and logs never count as evidence)', () => {
    const [c, r] = files({ 'apps/api/src/lib/planner.ts': 'x', 'apps/api/src/db/schema.ts': 'x', 'apps/api/test/planner.test.ts': 'x', 'README.md': '# x', 'apps/web/src/pages/Plan.tsx': 'AUTO PLAN <b>generate plan</b> Approve Plan', 'factory-logs/t/events.log': 'noise', 'FACTORY.md': 'noise' });
    expect(unmetItems(items, c, r)).toEqual([]);
    const [c2, r2] = files({ 'factory-logs/t/events.log': 'x', 'FACTORY.md': 'x', 'pnpm-lock.yaml': 'x' });
    expect(unmetItems([items[0]], c2, r2)).toHaveLength(1);                                          // evidence files do not satisfy "backend"
  });
  it('lists the deliverables for the agent prompt', () => {
    expect(checklistForPrompt(items)).toMatch(/^1\. \[backend\] Planner logic\n2\. \[db\]/); expect(checklistForPrompt(items)).toMatch(/must contain the exact text: "Auto plan", "Generate plan"/);
  });
});

describe('ChecklistAgent', () => {
  const mk = () => { const prov = new ScriptedLlm(); return { prov, agent: new ChecklistAgent(new LlmService(prov, loadConfig({ ...process.env } as any))) }; };
  it('turns the model\'s list into items, always adds tests, trims literals', async () => {
    const { prov, agent } = mk(); prov.handlers.checklist = () => ({ items: [{ title: 'Planner', kind: 'backend', literals: [] }, { title: 'Tab', kind: 'ui', literals: [' Auto plan ', ''] }] });
    const out = await agent.run('Build Auto plan');
    expect(out.map((i) => i.kind)).toEqual(['backend', 'ui', 'tests']); expect(out[1].literals).toEqual(['Auto plan']);
  });
  it('falls back to "implement + tests" when the model fails: the gate still demands code and tests', async () => {
    const { agent } = mk();                                                                        // no handler: the scripted model throws
    const out = await agent.run('anything');
    expect(out.map((i) => i.kind)).toEqual(['backend', 'tests']);
  });
});

describe('vacuous tests are rejected before the tester (no model)', () => {
  const run = (src: string) => vacuousTests(['apps/api/test/x.test.ts'], () => src);
  it('flags the exact pattern that slipped through: a literal asserted against itself', () => {
    expect(run('it("rejects", () => { expect("tank already holds another cargo").toContain("tank already holds another cargo"); });').join()).toMatch(/against itself/);
    expect(run('it("x", () => { expect(true).toBe(true); });').join()).toMatch(/proves nothing/);
  });
  it('flags tests that silently return when data is missing, skipped tests and empty bodies', () => {
    expect(run('it("x", async () => {\n  const voyage = await find();\n  if (!voyage) return;\n  expect(voyage.id).toBe(1);\n});').join()).toMatch(/returns early/);
    expect(run('it.skip("x", () => {});').join()).toMatch(/skipped/);
    expect(run('it("x", async () => { });').join()).toMatch(/empty test body/);
  });
  it('flags always-true assertions and tests that accept both success and failure', () => {
    expect(run('it("x", () => { expect(body.violations.length).toBeGreaterThanOrEqual(0); });').join()).toMatch(/always true/);
    expect(run('it("x", () => { expect([200, 400]).toContain(res.statusCode); });').join()).toMatch(/both success and failure/);
  });
  it('does not flag a real test, and ignores non-test files', () => {
    expect(run('it("rejects", async () => { const res = await app.inject({ url: "/x" }); expect(res.statusCode).toBe(400); expect(res.json().error).toContain("tank already holds"); });')).toEqual([]);
    expect(vacuousTests(['src/a.ts'], () => 'expect(true).toBe(true)')).toEqual([]);
  });
  it('is part of the finish gate: complete work with a fake test is still refused', () => {
    const files = { 'src/a.ts': 'x', 'test/a.test.ts': 'it("a", () => { expect("done").toBe("done"); });' };
    const u = unmetItems([{ id: '1', title: 'Code', kind: 'backend', literals: [] }, { id: '2', title: 'Tests', kind: 'tests', literals: [] }], Object.keys(files), (p) => (files as any)[p] ?? null);
    expect(u).toHaveLength(1); expect(u[0]).toMatch(/\[tests quality\]/);
  });
});

