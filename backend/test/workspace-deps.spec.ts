import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DependenciesService } from '../src/orchestration/dependencies.service';
import { loadConfig } from '../src/config/config';
import { linkNodeModules, unlinkNodeModules } from '../src/common/workspace';

const mk = (files: Record<string, string>) => { const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ws-')); for (const [f, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), c); } return d; };

describe('workspace repositories (pnpm / npm workspaces)', () => {
  const svc = new DependenciesService(loadConfig({ ...process.env } as any));
  const pnpmWs = () => mk({
    'package.json': JSON.stringify({ name: 'root', private: true, packageManager: 'pnpm@10.15.1', scripts: { test: 'pnpm -r test' } }),   // the root declares NO dependencies
    'pnpm-workspace.yaml': 'packages:\n  - apps/*\nonlyBuiltDependencies:\n  - esbuild\n',
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    'apps/api/package.json': JSON.stringify({ name: '@x/api', dependencies: { fastify: '^5.0.0' } }),
    'apps/web/package.json': JSON.stringify({ name: '@x/web', devDependencies: { vite: '^7.0.0' } }),
    'apps/web/README.md': 'not a package',
  });

  it('finds the root and every workspace member manifest', () => {
    expect(svc.workspaceManifests(pnpmWs()).sort()).toEqual(['apps/api/package.json', 'apps/web/package.json', 'package.json']);
    const npmWs = mk({ 'package.json': JSON.stringify({ name: 'r', workspaces: ['packages/*', 'tools/cli'] }), 'packages/a/package.json': '{}', 'tools/cli/package.json': '{}' });
    expect(svc.workspaceManifests(npmWs).sort()).toEqual(['package.json', 'packages/a/package.json', 'tools/cli/package.json']);
    expect(svc.workspaceManifests(mk({ 'package.json': '{"name":"plain"}' }))).toEqual(['package.json']);
  });

  it('a change to a member\'s dependencies changes the install fingerprint (so it reinstalls), an unrelated file does not', () => {
    const d = pnpmWs(); const before = svc.fingerprint(d, 'x')!;
    expect(before.manager).toBe('pnpm');
    fs.writeFileSync(path.join(d, 'apps/web/README.md'), 'changed');
    expect(svc.fingerprint(d, 'x')!.hash).toBe(before.hash);
    fs.writeFileSync(path.join(d, 'apps/api/package.json'), JSON.stringify({ name: '@x/api', dependencies: { fastify: '^5.0.0', zod: '^3.0.0' } }));
    expect(svc.fingerprint(d, 'x')!.hash).not.toBe(before.hash);
  });

  it('is NOT skipped as "no dependencies declared" when only the members declare them', async () => {
    const d = pnpmWs(); const log: string[] = [];
    // a pnpm that always fails stands in for the package manager: reaching it proves the install was attempted
    const bin = path.join(d, 'bin'); fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, 'pnpm'), '#!/bin/sh\necho attempted >&2\nexit 7\n', { mode: 0o755 });
    await expect(svc.ensure(d, (m) => { log.push(String(m)); }, { version: process.version.replace(/^v/, ''), env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } })).rejects.toThrow(/pnpm install failed/);
    const rootOnly = mk({ 'package.json': JSON.stringify({ name: 'empty' }) });
    expect((await svc.ensure(rootOnly)).status).toBe('skipped');                                     // a repo with no dependencies anywhere is still skipped
  });

  it('an isolated copy gets the installed node_modules of the root AND of every workspace member; unlinking never touches real folders', () => {
    const src = pnpmWs(); for (const d of ['node_modules/.pnpm', 'apps/api/node_modules/fastify', 'apps/web/node_modules/vite']) fs.mkdirSync(path.join(src, d), { recursive: true });
    const copy = mk({ 'package.json': '{}', 'pnpm-workspace.yaml': 'packages:\n  - apps/*\n', 'apps/api/package.json': '{}', 'apps/web/package.json': '{}' });
    linkNodeModules(src, copy);
    for (const d of ['node_modules', 'apps/api/node_modules', 'apps/web/node_modules']) expect(fs.lstatSync(path.join(copy, d)).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(copy, 'apps/api/node_modules/fastify'))).toBe(true);        // resolves through to the source install
    unlinkNodeModules(copy);
    for (const d of ['node_modules', 'apps/api/node_modules', 'apps/web/node_modules']) expect(fs.existsSync(path.join(copy, d))).toBe(false);
    expect(fs.existsSync(path.join(src, 'apps/api/node_modules/fastify'))).toBe(true);          // the source clone's install is untouched
    unlinkNodeModules(src);                                                                       // real (non-link) folders are never removed
    expect(fs.existsSync(path.join(src, 'apps/api/node_modules/fastify'))).toBe(true);
  });

  it('linked node_modules are never staged or committed, even when .gitignore only has "node_modules/" (which does not match a symlink)', () => {
    const { execFileSync } = require('child_process');
    const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();
    const src = pnpmWs(); fs.writeFileSync(path.join(src, '.gitignore'), 'node_modules/\n');
    g(src, 'init', '-q', '-b', 'main'); g(src, 'add', '-A'); g(src, 'commit', '-q', '-m', 'init');
    for (const d of ['node_modules/.pnpm', 'apps/api/node_modules/fastify', 'apps/web/node_modules/vite']) fs.mkdirSync(path.join(src, d), { recursive: true });
    const wt = path.join(path.dirname(src), `wt-${Date.now()}`); g(src, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    linkNodeModules(src, wt);
    expect(fs.lstatSync(path.join(wt, 'apps/api/node_modules')).isSymbolicLink()).toBe(true);
    fs.writeFileSync(path.join(wt, 'feature.ts'), 'export const x = 1;\n');
    try { g(wt, 'add', '-A', '--', '.', ':(exclude)node_modules'); } catch { /* exits 1 ("ignored path" hint) but still stages the real change; the factory does not treat that as fatal */ }
    expect(g(wt, 'status', '--porcelain')).toBe('A  feature.ts');                                 // the real file is staged; no node_modules link is staged or left untracked
  });
});
