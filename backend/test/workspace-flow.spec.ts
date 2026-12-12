import { makeApp, makeOrchRepo } from './support/orch';

process.env.AGENT_MODE = 'agent'; process.env.REQUIRE_TESTS = 'true';
jest.setTimeout(180_000);

// A workspace repo like the real stack: the ROOT test script ignores a path argument (like `pnpm -r test <path>`), each app runs its own tests.
const files = {
  'package.json': JSON.stringify({ name: 'ws', private: true, workspaces: ['apps/*'], scripts: { test: 'node scripts/root.js' } }),
  'scripts/root.js': "console.log('root suite ok');\n",
  'apps/api/package.json': JSON.stringify({ name: '@ws/api', scripts: { test: 'node run.js' } }),
  'apps/api/run.js': "const a = process.argv.slice(2); console.log('api runner got: ' + (a.join(' ') || '(all)')); for (const f of a) require('./' + f.replace(/^\\.\\//, ''));\n",
  'apps/api/src/index.js': 'module.exports = {};\n',
};

describe('workspace repositories: new tests run in the app that owns them', () => {
  it('a test added under apps/api is executed by that app\'s own test script, and confirmed', async () => {
    const t = await makeApp(); const r = makeOrchRepo('wsflow', { remote: true, files });
    try {
      t.llm.reset(); t.agent.reset();
      t.agent.handler = () => ({ files: { 'apps/api/src/plan.js': 'module.exports = { add: (a, b) => a + b };\n', 'apps/api/test/plan.test.js': "const assert = require('assert'); assert.strictEqual(require('../src/plan').add(1, 2), 3);\n" }, text: 'Added the planner.\nCOMMIT: feat(api): add planner' });
      const repo = await t.register(r.dir, `ws-${Date.now()}`);
      const done = await t.waitFor((await t.runner.submit(repo.id, 'Add the planner with a test')).id, t.terminal);
      expect(done.status).toBe('COMPLETED'); expect(t.agent.runs).toHaveLength(1);                  // no correction cycle: the factory itself ran the new test correctly
      const rep: any = (await t.prisma.executionReport.findUniqueOrThrow({ where: { taskId: done.id } })).data;
      const nt = rep.tests.checks.find((c: any) => / -- /.test(c.command));   // the factory's own step that runs just the new test file(s)
      expect(nt.status).toBe('passed'); expect(nt.reason).toMatch(/confirmed: the new test file/);   // proof the app's own runner executed it (the root script would have printed nothing about it)
    } finally { await t.close(); r.cleanup(); }
  });
});
