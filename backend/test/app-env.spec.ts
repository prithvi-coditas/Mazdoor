import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { git } from './support/fixture-repo';
import { makeApp, makeOrchRepo } from './support/orch';
import { parseTestCounts } from '../src/events/factory-reporter.service';

process.env.EVIDENCE_FILES = 'true'; process.env.AGENT_MODE = 'agent'; process.env.REQUIRE_TESTS = 'false'; process.env.INSTALL_DEPS = 'true';
jest.setTimeout(240_000);

// the fixture app talks to Postgres through the `pg` package that the factory itself already has
const PG = require.resolve('pg');
const DB_FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'db-app', version: '1.0.0', scripts: { 'db:migrate': 'node scripts/migrate.js', 'db:seed': 'node scripts/seed.js', test: 'node test/db.test.js' } }),
  '.env.example': 'DATABASE_URL=postgres://nobody:nothing@localhost:5432/wrong\nTEST_DATABASE_URL=postgres://nobody:nothing@localhost:5432/wrong_test\nAPI_PORT=4000\nPORT=3000\nVITE_API_TARGET=http://localhost:4000\nJWT_SECRET=change-me\n',
  '.gitignore': 'node_modules\n.env\n',
  'scripts/db.js': `const { Client } = require(${JSON.stringify(PG)});\nmodule.exports = async (sql) => { const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect(); try { return (await c.query(sql)).rows; } finally { await c.end(); } };\n`,
  'scripts/migrate.js': `require('./db')('CREATE TABLE IF NOT EXISTS items (id serial primary key, name text)').then(() => console.log('migrated'), (e) => { console.error(e.message); process.exit(1); });\n`,
  'scripts/seed.js': `require('./db')("INSERT INTO items (name) VALUES ('a'),('b'),('c')").then(() => console.log('seeded'), (e) => { console.error(e.message); process.exit(1); });\n`,
  // passes only if DATABASE_URL points at the factory-made database AND it was freshly reset (exactly the 3 seeded rows)
  'test/db.test.js': `const q = require('../scripts/db');\nif (!/\\/app_/.test(process.env.DATABASE_URL || '')) { console.error('DATABASE_URL not provided: ' + process.env.DATABASE_URL); process.exit(1); }\nq('SELECT count(*)::int AS n FROM items').then((r) => { if (r[0].n !== 3) { console.error('expected 3 rows, got ' + r[0].n); process.exit(1); } console.log('db ok'); }, (e) => { console.error(e.message); process.exit(1); });\n`,
  'src/flag.ts': "export const FLAG = 'init';\n",
};

describe('target application environment: database, .env, pnpm, delivery evidence', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  const cleanups: Array<() => void> = [];
  beforeAll(async () => { t = await makeApp(); });
  afterAll(async () => { await t.close(); cleanups.forEach((c) => c()); });
  beforeEach(() => { t.llm.reset(); t.agent.reset(); t.agent.handler = () => ({ files: { 'src/flag.ts': "export const FLAG = 'ok';\n" }, text: 'Set the flag to ok.\nCOMMIT: feat(flag): set the flag to ok' }); });
  const fixture = async (name: string) => { const r = makeOrchRepo(name, { remote: true, files: DB_FILES }); cleanups.push(r.cleanup); return { ...r, repo: await t.register(r.dir, `${name}-${Date.now()}`) }; };

  it('creates a database, runs migrate+seed, exposes DATABASE_URL to checks AND the agent, resets it for every test run, and ships FACTORY.md + factory-logs/ (never .env)', async () => {
    const f = await fixture('dbapp');
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const done = await t.waitFor(task.id, t.terminal);
    expect(done.status).toBe('COMPLETED');
    const rep: any = (await t.prisma.executionReport.findUniqueOrThrow({ where: { taskId: task.id } })).data;
    expect(rep.tests.status).toBe('PASSED');                                  // the DB-backed test could only pass with a migrated, seeded, freshly reset database
    expect(t.agent.runs[0].env.DATABASE_URL).toMatch(/\/app_[0-9a-f]{10}$/);   // the agent's own test runs see it too
    expect(t.agent.runs[0].env.TEST_DATABASE_URL).toMatch(/\/app_[0-9a-f]{10}_test$/);   // a SEPARATE database named *_test (many repos refuse to reset anything else)
    const dotenv = fs.readFileSync(path.join(f.dir, '.env'), 'utf8');
    expect(dotenv).toMatch(/^# written by the factory/); expect(dotenv).toMatch(/DATABASE_URL=postgres(ql)?:\/\/.*\/app_[0-9a-f]{10}\n/); expect(dotenv).toMatch(/TEST_DATABASE_URL=.*_test\n/);
    const apiPort = dotenv.match(/^API_PORT=(\d+)$/m)![1]; expect(['4000', '3000']).not.toContain(apiPort);   // never the factory's own ports
    expect(dotenv).toContain(`VITE_API_TARGET=http://localhost:${apiPort}`);                               // URLs follow the moved port
    expect(dotenv).toMatch(/^JWT_SECRET=change-me$/m);                                                      // everything else is copied as is
    const ev = (await t.events(task.id)).map((e) => e.message);
    expect(ev.some((m) => /Database ready via database app_/.test(m) && /db:migrate/.test(m) && /db:seed/.test(m))).toBe(true);
    expect(ev.some((m) => /fresh database for this test run/.test(m))).toBe(true);
    const files = git(f.remote!, 'show', '--name-only', '--format=', done.workBranch!).split('\n').filter(Boolean);
    expect(files).toEqual(expect.arrayContaining(['FACTORY.md', 'src/flag.ts']));
    expect(files.some((x) => /^factory-logs\/task-[^/]+\/events\.log$/.test(x))).toBe(true);
    expect(files.some((x) => /agent-prompts\.md$/.test(x))).toBe(true);
    expect(files.some((x) => /summary\.json$/.test(x))).toBe(true);
    expect(files.some((x) => /(^|\/)\.env$/.test(x))).toBe(false);             // the generated .env is gitignored, never committed
    const md = git(f.remote!, 'show', `${done.workBranch}:FACTORY.md`);
    expect(md).toMatch(/How this factory works/); expect(md).toMatch(/Set the flag to ok/); expect(md).toMatch(/How it was tested/);
    const prompts = git(f.remote!, 'show', `${done.workBranch}:${files.find((x) => /agent-prompts\.md$/.test(x))}`);
    expect(prompts).toMatch(/Task:\nSet the flag to ok/); expect(prompts).toMatch(/NEEDS_INPUT/);
    expect(git(f.remote!, 'log', '-1', '--format=%an', done.workBranch!)).toBe('AI Software Factory');   // commits carry the factory's own git name
  });

  it('a second task on the same app starts from a freshly reset database (seed is not duplicated)', async () => {
    const f = await fixture('dbapp2');
    for (const req of ['Set the flag to ok', 'Set the flag to ok again']) {
      t.agent.handler = (_i, n) => ({ files: { 'src/flag.ts': `export const FLAG = 'ok${n}';\n` }, text: 'Changed the flag.\nCOMMIT: feat(flag): change flag' });
      const done = await t.waitFor((await t.runner.submit(f.repo.id, req)).id, t.terminal);
      expect(done.status).toBe('COMPLETED');
    }
  });

  it('a failing database script asks the human instead of guessing', async () => {
    const f = await fixture('dbfail');
    fs.writeFileSync(path.join(f.dir, 'scripts/migrate.js'), 'console.error("boom: relation cannot be created"); process.exit(1);\n');
    git(f.dir, 'add', '-A'); git(f.dir, 'commit', '-m', 'break migrate'); git(f.dir, 'push', 'origin', 'main');
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const a = await t.pendingApproval(task.id);
    expect(a.reason).toMatch(/Database script "db:migrate" failed/); expect(a.reason).toMatch(/boom/);
    await t.runner.cancel(task.id);
    await t.waitFor(task.id, t.terminal);
  });

  it('apps that do not use a database are left alone', async () => {
    const r = makeOrchRepo('nodb', { remote: true }); cleanups.push(r.cleanup);
    const repo = await t.register(r.dir, `nodb-${Date.now()}`);
    const done = await t.waitFor((await t.runner.submit(repo.id, 'Set the flag to ok')).id, t.terminal);
    expect(done.status).toBe('COMPLETED');
    expect((await t.events(done.id)).some((e) => /Database ready/.test(e.message))).toBe(false);
    expect(t.agent.runs[0].env.DATABASE_URL).toBeUndefined();
  });
});

describe('pnpm without a global install', () => {
  it('is provided through corepack for pnpm repositories', async () => {
    const { AppEnvironmentService } = require('../src/orchestration/app-env.service');
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(require('os').tmpdir()), 'pnpm-'));
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n"); fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x"}');
    const workdir = path.join(dir, '.wd'); const svc = new AppEnvironmentService({ workdir } as any, {} as any);
    const nodeBin = path.dirname(process.execPath); const only = path.join(dir, 'only'); fs.mkdirSync(only);        // a PATH with node and corepack but NO pnpm
    for (const b of ['node', 'corepack']) fs.symlinkSync(path.join(nodeBin, b), path.join(only, b));
    const bare = `${only}${path.delimiter}/usr/bin${path.delimiter}/bin`;
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: bare };
    const msgs: string[] = [];
    await svc.ensurePnpm(dir, env, (m: string) => { msgs.push(m); });
    expect(execFileSync('pnpm', ['-v'], { env: { ...env, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' }, encoding: 'utf8' }).trim()).toMatch(/^\d+\.\d+\.\d+/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('test counts for the big screen', () => {
  it('reads vitest, jest and node:test summaries', () => {
    expect(parseTestCounts(' Tests  3 failed | 41 passed (44)')).toEqual({ passed: 41, failed: 3 });
    expect(parseTestCounts(' Tests  41 passed (41)')).toEqual({ passed: 41, failed: 0 });
    expect(parseTestCounts('Tests:       3 failed, 41 passed, 44 total')).toEqual({ passed: 41, failed: 3 });
    expect(parseTestCounts('# tests 44\n# pass 41\n# fail 3\n')).toEqual({ passed: 41, failed: 3 });
    expect(parseTestCounts('nothing useful')).toBeNull();
  });
});
