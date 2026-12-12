import { splitIntoSegments, buildHandoff } from '../src/agents/segments';
import { ChecklistItem } from '../src/agents/completeness';
import { git } from './support/fixture-repo';
import { makeApp, makeOrchRepo } from './support/orch';

process.env.AGENT_MODE = 'agent'; process.env.REQUIRE_TESTS = 'true';
jest.setTimeout(180_000);

const it_ = (id: string, kind: ChecklistItem['kind'], title: string, literals: string[] = []): ChecklistItem => ({ id, kind, title, literals });
const AUTO_PLAN = [
  it_('1', 'backend', 'Planner module assigning cargo to tanks'), it_('2', 'db', 'Plan tables and migration'), it_('3', 'backend', 'API routes: generate, edit, approve'),
  it_('4', 'tests', 'Tests for planner and API routes'),
  it_('5', 'ui', 'Auto plan tab on the voyage page', ['Auto plan']), it_('6', 'ui', 'Generate plan button and Plan summary section', ['Generate plan', 'Plan summary']),
  it_('7', 'tests', 'Component tests for the tab, buttons and tank accessible names'), it_('8', 'docs', 'README section'),
];

describe('splitIntoSegments (no model: grouped from the checklist)', () => {
  it('a full-stack checklist becomes backend first, then UI with its own tests and the docs', () => {
    const s = splitIntoSegments(AUTO_PLAN);
    expect(s.map((x) => `${x.index}/${x.total} ${x.title}`)).toEqual(['1/2 data and backend', '2/2 web UI']);
    expect(s[0].items.map((i) => i.id)).toEqual(['1', '2', '3', '4']);                 // backend, db, routes and the backend tests
    expect(s[1].items.map((i) => i.id)).toEqual(['5', '6', '7', '8']);                 // UI, component tests, README
  });
  it('a one-sided checklist stays ONE segment (normal behaviour); docs ride with the last segment', () => {
    expect(splitIntoSegments([it_('1', 'backend', 'Add endpoint'), it_('2', 'tests', 'Add tests'), it_('3', 'docs', 'README')])).toHaveLength(1);
    expect(splitIntoSegments([it_('1', 'ui', 'Settings page'), it_('2', 'tests', 'Component tests for the page')])).toHaveLength(1);
  });
});

describe('buildHandoff (from the files, not from memory)', () => {
  const files: Record<string, string> = {
    'apps/api/src/lib/planner.ts': 'export function buildPlan() {}\nexport const RULES = 1;\nexport type Plan = {};',
    'apps/api/src/routes/plans.ts': 'export const planRoutes = async (app) => {\n  app.post("/voyages/:id/plan", async () => {});\n  app.get("/voyages/:id/plan", async () => {});\n};',
    'apps/api/test/planner.test.ts': 'it("x", () => {});',
    'factory-logs/t/events.log': 'noise', 'pnpm-lock.yaml': 'noise',
  };
  it('lists files with their exports and the API routes the next segment must call; skips evidence files and locks', () => {
    const h = buildHandoff(Object.keys(files), (p) => files[p] ?? null);
    expect(h).toMatch(/ALREADY DONE/); expect(h).toMatch(/apps\/api\/src\/lib\/planner\.ts: exports buildPlan, RULES, Plan/);
    expect(h).toMatch(/POST \/voyages\/:id\/plan/); expect(h).toMatch(/GET \/voyages\/:id\/plan/); expect(h).toMatch(/planner\.test\.ts \(test\)/);
    expect(h).not.toMatch(/factory-logs|pnpm-lock/);
  });
});

describe('segmented run through the real coordinator (scripted agent)', () => {
  it('runs the segments in order in ONE work area, each in a FRESH session with a handoff, and ships everything in one commit', async () => {
    const t = await makeApp(); const r = makeOrchRepo('seg1', { remote: true });
    try {
      t.llm.reset(); t.agent.reset();
      t.llm.handlers['checklist'] = () => ({ items: [
        { title: 'Planner logic and route', kind: 'backend', literals: [] }, { title: 'Backend tests', kind: 'tests', literals: [] },
        { title: 'Auto plan tab', kind: 'ui', literals: ['Auto plan'] }, { title: 'Component tests for the tab', kind: 'tests', literals: [] }] });
      t.agent.handler = (i): any => /SEGMENT 1 OF 2/.test(i.prompt)
        ? { files: { 'src/planner.js': 'module.exports.buildPlan = () => 1;\nmodule.exports.routes = (app) => app.get("/plan", () => 1);\n', 'test/planner.test.js': "require('assert').strictEqual(require('../src/planner').buildPlan(), 1);\n" }, text: 'Backend done.\nCOMMIT: feat: planner' }
        : { files: { 'public/plan.html': '<h1>Auto plan</h1>\n', 'test/plan-ui.test.js': "require('assert').ok(require('fs').readFileSync(__dirname + '/../public/plan.html', 'utf8').includes('Auto plan'));\n" }, text: 'UI done.\nCOMMIT: feat: auto plan ui' };
      const repo = await t.register(r.dir, `seg-${Date.now()}`);
      const done = await t.waitFor((await t.runner.submit(repo.id, 'Build the Auto plan feature: backend and UI')).id, t.terminal);
      expect(done.status).toBe('COMPLETED'); expect(done.retryCount).toBe(0);
      expect(t.agent.runs).toHaveLength(2);
      const [r1, r2] = t.agent.runs;
      expect(r1.prompt).toMatch(/SEGMENT 1 OF 2: data and backend/); expect(r1.systemAppend).toMatch(/segment 1 of 2/); expect(r1.systemAppend).not.toMatch(/Auto plan tab/);   // only its own deliverables
      expect(r2.prompt).toMatch(/SEGMENT 2 OF 2: web UI/); expect(r2.systemAppend).toMatch(/segment 2 of 2/); expect(r2.systemAppend).toMatch(/Auto plan tab/);
      expect(r2.prompt).toMatch(/ALREADY DONE[\s\S]*src\/planner\.js: exports|ALREADY DONE[\s\S]*src\/planner\.js/); expect(r2.prompt).toMatch(/GET \/plan/);                // the handoff, built from the files
      expect(r1.resumeSessionId).toBeUndefined(); expect(r2.resumeSessionId).toBeUndefined();                                                                          // a fresh session per segment
      expect(typeof r1.finishGate).toBe('function'); expect(typeof r2.finishGate).toBe('function');
      const ev = (await t.events(done.id)).map((e) => e.message);
      expect(ev.some((m) => /^Segment 1\/2: data and backend/.test(m))).toBe(true); expect(ev.some((m) => /^Segment 2\/2 complete/.test(m))).toBe(true);
      const names = git(r.remote!, 'show', '--name-only', '--format=%s', done.workBranch!).split('\n').filter(Boolean);
      for (const f of ['src/planner.js', 'test/planner.test.js', 'public/plan.html', 'test/plan-ui.test.js']) expect(names).toContain(f);           // both segments in ONE commit
      expect(git(r.remote!, 'rev-list', '--count', `${done.workBranch}`, '^main')).toBe('1');
    } finally { await t.close(); r.cleanup(); }
  });
});

describe('resume from saved work', () => {
  it('a requirement starting with [[resume:<taskId>]] applies the saved patch first, tells the agent to complete (not restart), and ships the combined work', async () => {
    const fs = require('fs'); const path = require('path'); const { execFileSync } = require('child_process');
    const t = await makeApp(); const r = makeOrchRepo('resume1', { remote: true });
    try {
      t.llm.reset(); t.agent.reset();
      // a patch exactly like the one the factory saves when a task fails: `git diff --cached --binary HEAD` of an unfinished work area
      fs.writeFileSync(path.join(r.dir, 'src/partial.js'), 'module.exports.half = () => 1;\n'); execFileSync('git', ['add', '-A'], { cwd: r.dir });
      const patch = execFileSync('git', ['diff', '--cached', '--binary', 'HEAD'], { cwd: r.dir, encoding: 'utf8' }); execFileSync('git', ['reset', '-q', '--hard'], { cwd: r.dir }); execFileSync('git', ['clean', '-fdq'], { cwd: r.dir });
      const repo = await t.register(r.dir, `resume-${Date.now()}`);
      const wd = require('../src/config/config').loadConfig().workdir; fs.mkdirSync(path.join(wd, 'recovered'), { recursive: true }); fs.writeFileSync(path.join(wd, 'recovered', 'cmxoldtask01.patch'), patch);
      let sawPartial = false;
      t.agent.handler = (i): any => { sawPartial = fs.existsSync(path.join(i.worktree, 'src/partial.js')); return { files: { 'src/rest.js': 'module.exports.rest = () => 2;\n', 'test/rest.test.js': "require('assert').strictEqual(require('../src/rest').rest(), 2);\n" }, text: 'Completed.\nCOMMIT: feat: finish the work' }; };
      const done = await t.waitFor((await t.runner.submit(repo.id, '[[resume:cmxoldtask01]]\nFinish the feature')).id, t.terminal);
      expect(done.status).toBe('COMPLETED'); expect(sawPartial).toBe(true);                                   // the saved work was in the work area when the agent started
      expect(done.requirement).toBe('Finish the feature');                                                     // the marker is not part of the task text
      expect(t.agent.runs[0].prompt).toMatch(/PREVIOUS ATTEMPT AT THIS TASK ALREADY WROTE PART OF THE WORK[\s\S]*src\/partial\.js/);
      const names = git(r.remote!, 'show', '--name-only', '--format=', done.workBranch!).split('\n');
      expect(names).toContain('src/partial.js'); expect(names).toContain('src/rest.js');                       // saved work + the completion, together
      expect((await t.events(done.id)).some((e: any) => /^Resumed: applied the unfinished work saved by task cmxoldtask01/.test(e.message))).toBe(true);
    } finally { await t.close(); r.cleanup(); }
  });
});
