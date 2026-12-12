import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GitService } from '../src/git/git.service';
import { InterventionRequired } from '../src/common/types';
import { resolveInside, validateRepoPath } from '../src/git/path-safety';
import { git, makeFixtureRepo } from './support/fixture-repo';

describe('Git safety', () => {
  const g = new GitService();
  const cleanups: Array<() => void> = [];
  afterAll(() => cleanups.forEach((c) => c()));
  const mk = () => { const f = makeFixtureRepo({ remote: true }); cleanups.push(f.cleanup); return f; };
  const clone = (remote: string, base: string) => { const d = path.join(base, 'other'); git(base, 'clone', '-q', remote, d); return d; };

  it('sync fast-forwards the checkout to what was pushed elsewhere (fetch alone is not enough)', async () => {
    const f = mk();
    const other = clone(f.remote!, path.dirname(f.dir));
    fs.writeFileSync(path.join(other, 'new.ts'), 'export const a = 1;\n'); git(other, 'add', '-A'); git(other, 'commit', '-m', 'remote change'); git(other, 'push', 'origin', 'main');
    const r = await g.syncToBranch(f.dir, 'main');
    expect(r.updated).toBe(true);
    expect(fs.existsSync(path.join(f.dir, 'new.ts'))).toBe(true);
    expect(r.sha).toBe(git(f.remote!, 'rev-parse', 'main'));
  });

  it('refuses to sync over uncommitted changes (tracked or untracked) and leaves them intact', async () => {
    const f = mk();
    fs.writeFileSync(path.join(f.dir, 'scratch.txt'), 'mine');
    await expect(g.syncToBranch(f.dir, 'main')).rejects.toBeInstanceOf(InterventionRequired);
    expect(fs.readFileSync(path.join(f.dir, 'scratch.txt'), 'utf8')).toBe('mine');
  });

  it('diverged local/remote history requires intervention; the factory never rebases or resets', async () => {
    const f = mk();
    const other = clone(f.remote!, path.dirname(f.dir));
    fs.writeFileSync(path.join(other, 'r.ts'), '1'); git(other, 'add', '-A'); git(other, 'commit', '-m', 'remote'); git(other, 'push', 'origin', 'main');
    fs.writeFileSync(path.join(f.dir, 'l.ts'), '1'); git(f.dir, 'add', '-A'); git(f.dir, 'commit', '-m', 'local');
    const localHead = git(f.dir, 'rev-parse', 'HEAD');
    await expect(g.syncToBranch(f.dir, 'main')).rejects.toThrow(/diverged/);
    expect(git(f.dir, 'rev-parse', 'HEAD')).toBe(localHead);
  });

  it('force push and hard reset are impossible through the git wrapper', async () => {
    const f = mk();
    await expect(g.run(f.dir, ['push', '--force', 'origin', 'main'])).rejects.toThrow(/Force push/);
    await expect(g.run(f.dir, ['push', 'origin', '+main:main'])).rejects.toThrow(/Force push/);
    await expect(g.run(f.dir, ['reset', '--hard', 'HEAD~1'])).rejects.toThrow(/forbidden/);
  });

  it('changed-file paths are exact, including the FIRST entry when its status column is a space (regression: leading character was trimmed)', async () => {
    const f = mk();
    fs.writeFileSync(path.join(f.dir, 'src/util/format.ts'), 'export const slug = (s: string) => s;\n');         // " M src/util/format.ts" (unstaged modification)
    fs.writeFileSync(path.join(f.dir, 'brand-new.ts'), 'x\n');                                                      // "?? brand-new.ts"
    expect((await g.changedInIndexOrTree(f.dir)).sort()).toEqual(['brand-new.ts', 'src/util/format.ts']);
    expect((await g.dirtyFiles(f.dir)).map((l) => l.slice(3)).sort()).toEqual(['brand-new.ts', 'src/util/format.ts']);
  });

  it('worktrees isolate task changes from the user checkout and report changed files', async () => {
    const f = mk(); const base = g.headSha(f.dir); const wt = path.join(path.dirname(f.dir), 'wt');
    await g.addWorktree(f.dir, wt, 'factory/t1', await base);
    fs.writeFileSync(path.join(wt, 'src/util/format.ts'), 'export const slug = (s: string) => s;\n');
    expect(await g.dirtyFiles(f.dir)).toEqual([]);                                   // user checkout untouched
    await g.run(wt, ['add', '-A']); const sha = await g.commit(wt, 'change');
    expect((await g.changedFiles(f.dir, await base, sha)).map((c) => `${c.status}:${c.path}`)).toEqual(['M:src/util/format.ts']);
    await g.removeWorktree(f.dir, wt, 'factory/t1');
    expect(git(f.dir, 'branch', '--list', 'factory/*')).toBe('');
  });

  it('path validation: traversal, absolute, .git and out-of-root paths are rejected', () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ps-')); cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const bad of ['../x', '/etc/passwd', '.git/config', 'a/../../x', 'a\0b']) expect(() => resolveInside(root, bad)).toThrow();
    expect(resolveInside(root, 'src/a.ts')).toBe(path.join(root, 'src/a.ts'));
    expect(() => validateRepoPath('/etc', [root])).toThrow(/inside one of/);
    expect(() => validateRepoPath(path.join(root, 'nope'), [root])).toThrow();
    const link = path.join(root, 'link'); fs.symlinkSync('/etc', link);
    expect(() => validateRepoPath(link, [root])).toThrow(/inside one of/);            // symlink escape
  });
});
