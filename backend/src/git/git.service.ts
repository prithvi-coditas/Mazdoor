import { Injectable } from '@nestjs/common';
import { spawn } from 'child_process';
import { execFileSafe } from '../common/exec';
import { InterventionRequired } from '../common/types';

export interface ChangedFile { status: 'A' | 'M' | 'D' | 'R'; path: string; oldPath?: string }

const TRANSIENT = /could not resolve|connection (reset|closed|timed out|refused)|timed out|unable to access|early eof|hung up unexpectedly|kex_exchange_identification|broken pipe|network is unreachable|temporary failure|ssh_exchange_identification|remote end hung up|operation timed out/i;

/** Thin deterministic wrapper over the git CLI. All calls are argument arrays; there is no force push anywhere. */
@Injectable()
export class GitService {
  async run(cwd: string, args: string[], timeoutMs = 120_000) {
    // Block anything that could rewrite history or discard work through this wrapper by mistake.
    const forbidden = ['--force', '-f', '--force-with-lease', '--hard'];
    if (args[0] === 'push' && args.some((a) => forbidden.includes(a) || a.startsWith('+'))) throw new Error('Force push is forbidden');
    if (args[0] === 'reset' && args.includes('--hard')) throw new Error('git reset --hard is forbidden');
    // Network operations are retried when the failure looks transient (dropped connection, DNS, remote hung up): a few bad seconds must not kill a task.
    // A rejected push (non-fast-forward, permission denied) is NOT transient and is returned at once.
    const net = ['fetch', 'push', 'clone', 'ls-remote', 'pull'].includes(args[0]);
    let r = await execFileSafe('git', ['-c', 'core.quotepath=off', ...args], { cwd, timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' } });
    for (let attempt = 0; net && attempt < 4 && r.code !== 0 && TRANSIENT.test(`${r.stderr}\n${r.stdout}`) || (net && attempt < 4 && r.code !== 0 && !r.stderr.trim() && !r.stdout.trim()); attempt++) {
      await new Promise((res) => setTimeout(res, 3000 * 2 ** attempt));
      r = await execFileSafe('git', ['-c', 'core.quotepath=off', ...args], { cwd, timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' } });
    }
    return r;
  }
  private async ok(cwd: string, args: string[], timeoutMs?: number): Promise<string> {
    const r = await this.run(cwd, args, timeoutMs);
    if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
    return r.stdout.trim();
  }

  async isRepo(path: string): Promise<boolean> {
    const r = await this.run(path, ['rev-parse', '--is-inside-work-tree']);
    return r.code === 0 && r.stdout.trim() === 'true';
  }
  topLevel(cwd: string) { return this.ok(cwd, ['rev-parse', '--show-toplevel']); }
  headSha(cwd: string, ref = 'HEAD') { return this.ok(cwd, ['rev-parse', ref]); }
  async currentBranch(cwd: string): Promise<string> {
    const r = await this.run(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']);
    return r.code === 0 ? r.stdout.trim() : 'HEAD';
  }
  async remoteUrl(cwd: string, remote = 'origin'): Promise<string | null> {
    const r = await this.run(cwd, ['remote', 'get-url', remote]);
    return r.code === 0 ? r.stdout.trim() : null;
  }
  async detectDefaultBranch(cwd: string): Promise<string> {
    const r = await this.run(cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    if (r.code === 0) return r.stdout.trim().replace(/^origin\//, '');
    return this.currentBranch(cwd);
  }
  async branchExists(cwd: string, branch: string) {
    return (await this.run(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0;
  }

  /** Porcelain status, ignoring nothing: untracked files count as dirty because we must never clobber them. */
  async dirtyFiles(cwd: string): Promise<string[]> {
    const r = await this.run(cwd, ['status', '--porcelain=v1', '-uall']);
    if (r.code !== 0) throw new Error(`git status failed: ${r.stderr.trim().slice(0, 300)}`);
    return r.stdout.split('\n').filter(Boolean);
  }
  async assertClean(cwd: string, why: string) {
    const dirty = await this.dirtyFiles(cwd);
    if (dirty.length) throw new InterventionRequired(`Working tree has uncommitted changes; refusing to ${why}. Commit, stash or discard them, then retry.`, { dirty: dirty.slice(0, 50) });
  }

  async clone(url: string, dest: string) {
    const r = await execFileSafe('git', ['clone', '--', url, dest], { timeoutMs: 600_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    if (r.code !== 0) throw new Error(`git clone failed: ${r.stderr.trim().slice(0, 500)}`);
  }

  /**
   * Pull-based sync: fetch, then safely bring the checkout to the target branch with fast-forward only.
   * Never resets, rebases, or switches branches over uncommitted work.
   */
  async syncToBranch(cwd: string, branch: string): Promise<{ sha: string; fetched: boolean; updated: boolean; note?: string }> {
    await this.assertClean(cwd, 'sync');
    const remote = await this.remoteUrl(cwd);
    let fetched = false;
    if (remote) {
      const f = await this.run(cwd, ['fetch', '--prune', 'origin'], 300_000);
      if (f.code !== 0) throw new Error(`git fetch failed: ${f.stderr.trim().slice(0, 400)}`);
      fetched = true;
    }
    const before = await this.headSha(cwd);
    const cur = await this.currentBranch(cwd);
    if (cur !== branch) {
      if (!(await this.branchExists(cwd, branch))) {
        if (remote) await this.ok(cwd, ['checkout', '-b', branch, '--track', `origin/${branch}`]);
        else throw new Error(`Branch ${branch} does not exist locally`);
      } else await this.ok(cwd, ['checkout', branch]);   // tree is clean, so this cannot lose work
    }
    let note: string | undefined;
    if (remote) {
      const hasRemoteBranch = (await this.run(cwd, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`])).code === 0;
      if (hasRemoteBranch) {
        const ff = await this.run(cwd, ['merge', '--ff-only', `origin/${branch}`]);
        if (ff.code !== 0) {
          const ahead = (await this.ok(cwd, ['rev-list', '--count', `origin/${branch}..HEAD`]));
          const behind = (await this.ok(cwd, ['rev-list', '--count', `HEAD..origin/${branch}`]));
          if (behind === '0') note = `local ${branch} is ${ahead} commit(s) ahead of origin`;
          else throw new InterventionRequired(`Local ${branch} has diverged from origin/${branch} (${ahead} ahead, ${behind} behind). Resolve manually; the factory will not rebase or reset.`);
        }
      }
    }
    const sha = await this.headSha(cwd);
    return { sha, fetched, updated: sha !== before, note };
  }

  // ---- worktrees ----
  async addWorktree(repoPath: string, worktreePath: string, branch: string, baseSha: string) {
    await this.ok(repoPath, ['worktree', 'add', '-b', branch, worktreePath, baseSha]);
  }
  async removeWorktree(repoPath: string, worktreePath: string, branch?: string) {
    await this.run(repoPath, ['worktree', 'remove', '--force', worktreePath]);   // worktree is factory-owned scratch space
    await this.run(repoPath, ['worktree', 'prune']);
    if (branch) await this.run(repoPath, ['branch', '-D', branch]);              // only factory/<taskId> branches are passed here
  }

  // ---- diff / commit ----
  async stageAll(cwd: string) { await this.ok(cwd, ['add', '-A']); }
  async diff(cwd: string, base: string, opts: { staged?: boolean } = {}): Promise<string> {
    return this.ok(cwd, ['diff', ...(opts.staged ? ['--cached'] : []), '--no-color', '-M', base], 60_000);
  }
  async diffStat(cwd: string, base: string) { return this.ok(cwd, ['diff', '--cached', '--stat', '--no-color', base]); }
  async changedFiles(cwd: string, from: string, to: string | null = null): Promise<ChangedFile[]> {
    const args = ['diff', '--name-status', '-M', '-z', from, ...(to ? [to] : [])];
    const out = await this.ok(cwd, args);
    const parts = out.split('\0').filter((x) => x !== '');
    const res: ChangedFile[] = [];
    for (let i = 0; i < parts.length; ) {
      const st = parts[i++];
      if (st.startsWith('R')) { res.push({ status: 'R', oldPath: parts[i++], path: parts[i++] }); }
      else if (st.startsWith('C')) { i++; res.push({ status: 'A', path: parts[i++] }); }
      else res.push({ status: st[0] as any, path: parts[i++] });
    }
    return res;
  }
  async commit(cwd: string, message: string): Promise<string> {
    await this.ok(cwd, ['-c', 'user.name=AI Software Factory', '-c', 'user.email=factory@localhost', 'commit', '-m', message]);
    return this.headSha(cwd);
  }
  async fastForwardTo(cwd: string, ref: string) { await this.ok(cwd, ['merge', '--ff-only', ref]); }
  /** Plain push, never forced. Returns ok=false with git's message when the remote rejects it. */
  async push(cwd: string, branch: string): Promise<{ ok: boolean; message: string }> {
    const r = await this.run(cwd, ['push', 'origin', `${branch}:${branch}`], 300_000);
    return { ok: r.code === 0, message: (r.stderr || r.stdout).trim().slice(0, 600) };
  }
  async showFile(cwd: string, ref: string, path: string): Promise<string | null> {
    const r = await this.run(cwd, ['show', `${ref}:${path}`]);
    return r.code === 0 ? r.stdout : null;
  }
  async lsFiles(cwd: string): Promise<string[]> {
    const out = await this.ok(cwd, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
    return out.split('\0').filter(Boolean);
  }

  // ---- reading committed content (never touches the working tree) ----
  /** `git ls-tree -r -l`: every blob at a commit with its git blob id and size. */
  async lsTree(cwd: string, sha: string): Promise<Array<{ path: string; blob: string; size: number; mode: string }>> {
    const out = await this.ok(cwd, ['ls-tree', '-r', '-l', '-z', sha], 120_000);
    const res: Array<{ path: string; blob: string; size: number; mode: string }> = [];
    for (const rec of out.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t'); const [mode, type, blob, size] = rec.slice(0, tab).split(/\s+/);
      if (type === 'blob') res.push({ path: rec.slice(tab + 1), blob, size: Number(size), mode });
    }
    return res;
  }
  /** Reads blobs by id through one `git cat-file --batch` process. Binary-safe. */
  readBlobs(cwd: string, blobs: string[]): Promise<Map<string, Buffer>> {
    return new Promise((resolve, reject) => {
      const out = new Map<string, Buffer>();
      if (!blobs.length) return resolve(out);
      const child = spawn('git', ['cat-file', '--batch'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
      const chunks: Buffer[] = []; let err = '';
      child.stdout.on('data', (d) => chunks.push(d)); child.stderr.on('data', (d) => (err += d));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) return reject(new Error(`git cat-file failed: ${err.slice(0, 300)}`));
        const buf = Buffer.concat(chunks); let pos = 0;
        while (pos < buf.length) {
          const nl = buf.indexOf(10, pos); const [id, type, size] = buf.slice(pos, nl).toString().split(' ');
          if (type === 'missing') { pos = nl + 1; continue; }
          const n = Number(size); out.set(id, buf.slice(nl + 1, nl + 1 + n)); pos = nl + 1 + n + 1;
        }
        resolve(out);
      });
      child.stdin.end(blobs.join('\n') + '\n');
    });
  }
  /** Cheap remote freshness probe: asks the remote for the branch head without fetching anything. Null when there is no remote/branch. */
  async remoteHead(cwd: string, branch: string): Promise<string | null> {
    if (!(await this.remoteUrl(cwd))) return null;
    const r = await this.run(cwd, ['ls-remote', '--heads', 'origin', branch], 30_000);
    if (r.code !== 0) return null;
    const line = r.stdout.trim().split('\n').find((l) => l.endsWith(`refs/heads/${branch}`));
    return line ? line.split(/\s+/)[0] : null;
  }
  async commitExists(cwd: string, sha: string) { return (await this.run(cwd, ['cat-file', '-e', `${sha}^{commit}`])).code === 0; }
  async isAncestor(cwd: string, a: string, b: string) { return (await this.run(cwd, ['merge-base', '--is-ancestor', a, b])).code === 0; }

  // ---- branches & cherry-pick (used by branch-mode publishing and cross-branch sync) ----
  async remoteBranches(cwd: string): Promise<string[]> {
    if (!(await this.remoteUrl(cwd))) return (await this.ok(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'])).split('\n').filter(Boolean);
    const r = await this.run(cwd, ['ls-remote', '--heads', 'origin'], 60_000);
    if (r.code !== 0) throw new Error(`git ls-remote failed: ${r.stderr.trim().slice(0, 300)}`);
    return r.stdout.split('\n').map((l) => l.split('\t')[1]?.replace('refs/heads/', '')).filter(Boolean) as string[];
  }
  /** Applies a commit's changes to the index/working tree WITHOUT committing. Returns the unmerged files when it conflicts. */
  async cherryPickNoCommit(cwd: string, sha: string): Promise<{ ok: boolean; conflicts: string[]; message: string }> {
    const r = await this.run(cwd, ['-c', 'user.name=AI Software Factory', '-c', 'user.email=factory@localhost', 'cherry-pick', '-n', sha], 120_000);
    if (r.code === 0) return { ok: true, conflicts: [], message: '' };
    const conflicts = (await this.run(cwd, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').filter(Boolean);
    return { ok: false, conflicts, message: (r.stderr || r.stdout).trim().slice(0, 400) };
  }
  async changedInIndexOrTree(cwd: string): Promise<string[]> {
    // NOT trimmed: porcelain lines start with a status column that may be a space (" M path"); trimming would cut the first path
    const r = await this.run(cwd, ['status', '--porcelain=v1', '-uall']);
    if (r.code !== 0) throw new Error(`git status failed: ${r.stderr.trim().slice(0, 300)}`);
    return r.stdout.split('\n').filter(Boolean).map((l) => l.slice(3).replace(/^"|"$/g, '').split(' -> ').pop()!).filter((p) => !p.startsWith('node_modules'));
  }
  async commitFiles(cwd: string, sha: string): Promise<string[]> {
    return (await this.ok(cwd, ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', sha])).split('\n').filter(Boolean);
  }
  async commitSubject(cwd: string, sha: string) { return this.ok(cwd, ['log', '-1', '--format=%s', sha]); }
}
