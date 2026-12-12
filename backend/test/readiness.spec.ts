import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { loadConfig } from '../src/config/config';
import { GitService } from '../src/git/git.service';
import { ReadinessService } from '../src/orchestration/readiness.service';

jest.setTimeout(120_000);

describe('ReadinessService (zero-token verification that the repo\'s commands work)', () => {
  let root: string; let repo: string; let counter: string; let sha: string;
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, encoding: 'utf8' }).trim();
  const mk = (scripts: Record<string, string>, deps: Record<string, string> = {}, installed = true) => {
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'r', version: '1.0.0', scripts, dependencies: deps }));
    g('add', '-A'); g('commit', '-q', '-m', `c${Date.now()}`); sha = g('rev-parse', 'HEAD');
    if (installed) fs.mkdirSync(path.join(repo, 'node_modules'), { recursive: true });
  };
  const svc = (env: Record<string, string> = {}) => new ReadinessService(new GitService(), loadConfig({ ...process.env, FACTORY_WORKDIR: path.join(root, 'wd'), ...env } as any));
  const rt = () => ({ version: process.version.replace(/^v/, ''), env: { ...process.env, COUNT_FILE: counter } as NodeJS.ProcessEnv });
  const runs = () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0);
  const COUNT = `node -e "require('fs').appendFileSync(process.env.COUNT_FILE,'x')"`;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ready-')); repo = path.join(root, 'repo'); fs.mkdirSync(repo); counter = path.join(root, 'count');
    g('init', '-q', '-b', 'main'); fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('ready: commands that work pass; commands already failing on the clean source are recorded as the baseline; results are cached per commit', async () => {
    mk({ test: COUNT, lint: `node -e "console.error('FAIL legacy.js');process.exit(1)"` });
    const r1 = await svc().ensure(repo, sha, rt());
    expect(r1.ready).toBe(true); expect(r1.cached).toBe(false);
    expect(r1.checks.map((c) => `${c.name}:${c.status}:${c.kind ?? ''}`)).toEqual(['lint:failed:baseline_failure', 'test:passed:']);
    expect(r1.baselineFailing).toEqual(['lint']); expect(r1.baseline.lint.sigs.length).toBeGreaterThan(0); expect(r1.baseline.test.code).toBe(0);
    expect(runs()).toBe(1);
    const s = svc(); await s.ensure(repo, sha, rt()); const again = await s.ensure(repo, sha, rt());
    expect(again.cached).toBe(true); expect(runs()).toBe(2);                    // the second service instance ran once; its own repeat was served from cache
    expect(g('worktree', 'list').split('\n')).toHaveLength(1);                  // the throw-away copy is removed
    expect(g('status', '--porcelain')).toBe('');                                // the clone is never dirtied
  });

  it('not ready: an unresolvable DECLARED dependency is an environment problem, reported once and never cached', async () => {
    mk({ test: `node -e "require('left-pad')"` }, { 'left-pad': '^1.3.0' });
    const s = svc();
    const r = await s.ensure(repo, sha, rt(), ['left-pad']);
    expect(r.ready).toBe(false); expect(r.blocked.join(' ')).toMatch(/left-pad/); expect(r.summary).toMatch(/^not ready/);
    expect(r.checks[0].kind).toBe('environment');
    expect((await s.ensure(repo, sha, rt(), ['left-pad'])).cached).toBe(false);  // blocked results are re-measured after the human fixes things
  });

  it('missing node_modules for a project with dependencies is reported without running anything', async () => {
    mk({ test: COUNT }, { 'left-pad': '^1.3.0' }, false);
    const r = await svc().ensure(repo, sha, rt());
    expect(r.ready).toBe(false); expect(r.blocked).toEqual(['Dependencies are not installed']); expect(runs()).toBe(0);
  });

  it('a check killed by a signal is an environment problem (no verdict), not a baseline failure', async () => {
    mk({ test: `node -e "process.kill(process.pid,'SIGKILL')"` });
    const r = await svc().ensure(repo, sha, rt());
    expect(r.ready).toBe(false); expect(r.blocked[0]).toMatch(/killed by a signal/);
  });

  it('a lint that cannot run is advisory: reported, never blocking', async () => {
    mk({ test: COUNT, lint: `node -e "console.error(\\"ESLint couldn't find an eslint.config.(js|mjs|cjs) file.\\");process.exit(2)"` });
    const r = await svc().ensure(repo, sha, rt());
    expect(r.ready).toBe(true); expect(r.blocked).toEqual([]);
    expect(r.checks.find((c) => c.name === 'lint')).toMatchObject({ status: 'failed', kind: 'advisory_unavailable' });
    expect(r.summary).toMatch(/lint – unavailable \(skipped\)/); expect(r.baseline.lint).toBeUndefined();
  });

  it('a command slower than the setup budget is recorded as unverified and killed, never waited for; the rest of setup continues', async () => {
    mk({ typecheck: `node -e "setTimeout(()=>{},60000)"`, test: COUNT });
    const t0 = Date.now();
    const r = await svc({ READINESS_CHECK_TIMEOUT_MS: '800' }).ensure(repo, sha, rt());
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(r.ready).toBe(true);
    expect(r.checks.map((c) => `${c.name}:${c.status}:${c.kind ?? ''}`)).toEqual(['typecheck:timeout:slow', 'test:passed:']);
    expect(r.baseline.typecheck).toBeUndefined(); expect(r.summary).toMatch(/typecheck … slow \(unverified\)/);
  });

  it('READINESS_CHECKS limits what is run, and a repo with no commands is simply ready', async () => {
    mk({ test: COUNT, lint: COUNT, build: COUNT });
    const r = await svc({ READINESS_CHECKS: 'test' }).ensure(repo, sha, rt());
    expect(r.checks.map((c) => c.name)).toEqual(['test']); expect(runs()).toBe(1);
    mk({}); const none = await svc().ensure(repo, sha, rt());
    expect(none.ready).toBe(true); expect(none.checks).toEqual([]);
  });
});
