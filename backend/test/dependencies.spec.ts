import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { loadConfig } from '../src/config/config';
import { DependenciesService } from '../src/orchestration/dependencies.service';

jest.setTimeout(120_000);

const mkPkg = (dir: string, name: string, extra: Record<string, any> = {}, files: Record<string, string> = {}) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...extra }));
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), c);
};
const npm = (cwd: string, ...a: string[]) => execFileSync('npm', [...a, '--no-audit', '--no-fund', '--ignore-scripts'], { cwd, stdio: 'ignore' });

describe('DependenciesService (offline, local file: packages)', () => {
  let root: string; let project: string;
  const svc = (env: Record<string, string> = {}) => new DependenciesService(loadConfig({ ...process.env, ...env } as any));
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'deps-'));
    mkPkg(path.join(root, 'dep-a'), 'dep-a', {}, { 'index.js': 'module.exports = 1;' });
    mkPkg(path.join(root, 'dep-b'), 'dep-b', {}, { 'index.js': 'module.exports = 2;' });
    project = path.join(root, 'app');
    mkPkg(project, 'app', { dependencies: { 'dep-a': 'file:../dep-a' } });
    npm(project, 'install', '--package-lock-only');          // create package-lock.json without installing
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('installs when node_modules is missing, then skips while the dependency files are unchanged', async () => {
    const first = await svc().ensure(project);
    expect(first.status).toBe('installed'); expect(first.manager).toBe('npm');
    expect(fs.existsSync(path.join(project, 'node_modules/dep-a/index.js'))).toBe(true);
    const lockBefore = fs.readFileSync(path.join(project, 'package-lock.json'), 'utf8');
    const again = await svc().ensure(project);
    expect(again.status).toBe('up_to_date');
    expect(fs.readFileSync(path.join(project, 'package-lock.json'), 'utf8')).toBe(lockBefore);   // repo files are never rewritten
  });

  it('reinstalls when the lockfile/package.json changes (e.g. after switching branches) and when node_modules is deleted', async () => {
    await svc().ensure(project);
    mkPkg(project, 'app', { dependencies: { 'dep-a': 'file:../dep-a', 'dep-b': 'file:../dep-b' } });
    npm(project, 'install', '--package-lock-only');
    const r = await svc().ensure(project);
    expect(r.status).toBe('installed'); expect(fs.existsSync(path.join(project, 'node_modules/dep-b/index.js'))).toBe(true);
    fs.rmSync(path.join(project, 'node_modules'), { recursive: true });
    expect((await svc().ensure(project)).status).toBe('installed');                              // the stamp lives in node_modules, so it can't go stale
  });

  it('reports declared dependencies that are installed but cannot be loaded (e.g. an unbuilt git dependency)', async () => {
    mkPkg(path.join(root, 'dep-broken'), 'dep-broken', { main: 'dist/index.js' });            // main points at a build output that does not exist
    const p = path.join(root, 'pb'); mkPkg(p, 'pb', { dependencies: { 'dep-a': 'file:../dep-a', 'dep-broken': 'file:../dep-broken' } }); npm(p, 'install', '--package-lock-only');
    const logs: string[] = [];
    const r = await svc().ensure(p, (m) => { logs.push(m); });
    expect(r.unresolved).toEqual(['dep-broken']);
    expect(logs.join(' ')).toMatch(/cannot be loaded: dep-broken/);
  });

  it('never reports type-only packages or packages without a runtime entry; reports missing entries (main and exports) and absent packages', async () => {
    mkPkg(path.join(root, 'types-only'), 'types-only', { types: 'index.d.ts' }, { 'index.d.ts': 'export {};' });                         // no main: types-only
    mkPkg(path.join(root, 'cli-only'), 'cli-only', { bin: { x: 'bin.js' } }, { 'bin.js': '' });
    mkPkg(path.join(root, 'exports-ok'), 'exports-ok', { exports: { '.': { require: './ok.cjs', default: './ok.cjs' } } }, { 'ok.cjs': 'module.exports=1' });
    mkPkg(path.join(root, 'exports-missing'), 'exports-missing', { exports: { '.': { require: './dist/x.cjs' } } });                        // unbuilt
    mkPkg(path.join(root, 'main-missing'), 'main-missing', { main: 'dist/index.js' });                                                  // unbuilt
    const p = path.join(root, 'pt'); const deps = { 'dep-a': 'file:../dep-a', 'types-only': 'file:../types-only', 'cli-only': 'file:../cli-only', 'exports-ok': 'file:../exports-ok', 'exports-missing': 'file:../exports-missing', 'main-missing': 'file:../main-missing' };
    mkPkg(p, 'pt', { dependencies: deps }); npm(p, 'install', '--package-lock-only');
    const r = await svc().ensure(p);
    expect((r.unresolved ?? []).sort()).toEqual(['exports-missing', 'main-missing']);
    fs.mkdirSync(path.join(p, 'node_modules/@types/node-fake'), { recursive: true });
    fs.writeFileSync(path.join(p, 'node_modules/@types/node-fake/package.json'), JSON.stringify({ name: '@types/node-fake', types: 'index.d.ts' }));
    expect(await svc().unresolved(p, ['@types/node-fake', 'not-installed-anywhere', 'dep-a'])).toEqual(['not-installed-anywhere']);   // @types never reported; absent package is
  });

  it('a changed Node version or scripts policy forces a reinstall', async () => {
    await svc().ensure(project, () => {}, { version: '24.13.0', env: process.env });
    expect((await svc().ensure(project, () => {}, { version: '24.13.0', env: process.env })).status).toBe('up_to_date');
    expect((await svc().ensure(project, () => {}, { version: '22.0.0', env: process.env })).status).toBe('installed');
    expect((await svc({ INSTALL_IGNORE_SCRIPTS: 'true' }).ensure(project, () => {}, { version: '22.0.0', env: process.env })).status).toBe('installed');
  });

  it('syncAfterChange installs a changed dependency set into the work area, replaces the shared node_modules link and updates the lockfile', async () => {
    await svc().ensure(project);                                                         // the source clone: dep-a installed
    const work = path.join(root, 'work'); fs.mkdirSync(work);
    fs.copyFileSync(path.join(project, 'package-lock.json'), path.join(work, 'package-lock.json'));
    mkPkg(work, 'app', { dependencies: { 'dep-a': 'file:../dep-a', 'dep-b': 'file:../dep-b' } });        // the agent added dep-b (lockfile not yet updated)
    fs.symlinkSync(path.join(project, 'node_modules'), path.join(work, 'node_modules'), 'dir');         // how every task's work area starts
    const r = await svc().syncAfterChange(work);
    expect(r.status).toBe('installed');
    expect(fs.lstatSync(path.join(work, 'node_modules')).isSymbolicLink()).toBe(false);                 // its own copy now
    expect(fs.existsSync(path.join(work, 'node_modules/dep-b/index.js'))).toBe(true);
    expect(fs.readFileSync(path.join(work, 'package-lock.json'), 'utf8')).toContain('dep-b');           // lockfile updated: part of the commit
    expect(fs.existsSync(path.join(project, 'node_modules/dep-b'))).toBe(false);                        // the shared clone was NOT touched
    expect((await svc({ INSTALL_DEPS: 'false' }).syncAfterChange(work)).status).toBe('skipped');
  });

  it('skips projects with no package.json or no dependencies, and when disabled', async () => {
    const empty = path.join(root, 'empty'); fs.mkdirSync(empty);
    expect(await svc().ensure(empty)).toMatchObject({ status: 'skipped', reason: 'no package.json' });
    const nodeps = path.join(root, 'nodeps'); mkPkg(nodeps, 'nodeps', { scripts: { test: 'true' } });
    expect(await svc().ensure(nodeps)).toMatchObject({ status: 'skipped', reason: 'no dependencies declared' });
    expect(await svc({ INSTALL_DEPS: 'false' }).ensure(project)).toMatchObject({ status: 'skipped' });
    expect(fs.existsSync(path.join(project, 'node_modules'))).toBe(false);
  });

  it('a failing install stops with a clear error and does not mark dependencies as installed', async () => {
    const bad = path.join(root, 'bad'); mkPkg(bad, 'bad', { dependencies: { 'dep-a': 'file:../dep-a' } }); npm(bad, 'install', '--package-lock-only');
    mkPkg(bad, 'bad', { dependencies: { 'dep-a': 'file:../dep-a', 'dep-b': 'file:../dep-b' } });          // package.json now disagrees with the lockfile
    await expect(svc().ensure(bad)).rejects.toThrow(/npm ci failed/);
    expect(fs.existsSync(path.join(bad, 'node_modules/.factory-deps-hash'))).toBe(false);
  });

  it('install scripts run by default (git dependencies need them) and can be disabled', async () => {
    mkPkg(path.join(root, 'dep-s'), 'dep-s', { scripts: { postinstall: 'node -e "require(\'fs\').writeFileSync(\'ran.txt\',\'1\')"' } });
    const p1 = path.join(root, 'p1'); mkPkg(p1, 'p1', { dependencies: { 'dep-s': 'file:../dep-s' } }); npm(p1, 'install', '--package-lock-only');
    await svc({ INSTALL_IGNORE_SCRIPTS: 'true' }).ensure(p1);
    expect(fs.existsSync(path.join(root, 'dep-s/ran.txt'))).toBe(false);
    const p2 = path.join(root, 'p2'); mkPkg(p2, 'p2', { dependencies: { 'dep-s': 'file:../dep-s' } }); npm(p2, 'install', '--package-lock-only');
    await svc().ensure(p2);
    expect(fs.existsSync(path.join(root, 'dep-s/ran.txt'))).toBe(true);
  });
});
