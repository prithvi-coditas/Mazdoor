import * as fs from 'fs';
import * as path from 'path';
import { Inject, Injectable } from '@nestjs/common';
import { AppConfig, CONFIG } from '../config/config';
import { execFileSafe } from '../common/exec';
import { sha256 } from '../common/hash';
import { detectChecks } from '../agents/checks';
import { environmentIssues, failureSignatures } from '../agents/failure-analysis';
import type { Baseline } from '../agents/tester.agent';
import { GitService } from '../git/git.service';

export interface ReadinessCheck { name: string; command: string; status: 'passed' | 'failed' | 'timeout'; kind?: 'environment' | 'baseline_failure' | 'slow' | 'advisory_unavailable'; durationMs: number; diagnosis?: string[]; outputTail: string }
export interface ReadinessReport {
  key: string; sha: string; ready: boolean; cached: boolean; ms: number; checks: ReadinessCheck[]; blocked: string[]; baselineFailing: string[];
  baseline: Record<string, Baseline>; summary: string;
}

/**
 * "Is this repository ready to work on?" — answered BEFORE any model is called (zero tokens).
 * Runs the project's own typecheck/lint/test/build once on the clean source commit, in a throw-away copy, and classifies each result:
 *   passed            — the command works
 *   baseline_failure  — the command runs but already fails on the clean source (not our change's fault; remembered as the baseline)
 *   environment       — the command cannot work at all (unresolvable declared dependency, missing config, killed…) → needs a human
 * Results are cached per (commit, Node, install settings, check set): repeat tasks on the same commit cost nothing.
 */
@Injectable()
export class ReadinessService {
  private cache = new Map<string, ReadinessReport>();
  constructor(private git: GitService, @Inject(CONFIG) private cfg: AppConfig) {}

  async ensure(repoPath: string, sha: string, runtime: { version: string; env: NodeJS.ProcessEnv }, unresolvedDeps: string[] = [], log: (m: string) => void | Promise<void> = () => {}, force = false, signal?: AbortSignal): Promise<ReadinessReport> {
    const wanted = new Set(this.cfg.READINESS_CHECKS.split(',').map((s) => s.trim()).filter(Boolean));
    const { plans, declared } = detectChecks(repoPath);
    const todo = plans.filter((p) => !p.skipped && wanted.has(p.name));
    const key = sha256([sha, runtime.version, this.cfg.INSTALL_IGNORE_SCRIPTS, todo.map((p) => p.display).join('|'), unresolvedDeps.join(',')].join('#'));
    const hit = this.cache.get(key);
    if (hit && !force) { await log(`Readiness already verified for ${sha.slice(0, 8)}: ${hit.summary}`); return { ...hit, cached: true }; }

    const t0 = Date.now(); const checks: ReadinessCheck[] = []; const baseline: Record<string, Baseline> = {};
    if (declared.size && !fs.existsSync(path.join(repoPath, 'node_modules'))) {
      const rep = this.build(key, sha, [], ['Dependencies are not installed'], t0, baseline);
      return rep;      // not cached: installing fixes it
    }
    if (!todo.length) { const rep = this.build(key, sha, [], [], t0, baseline, 'no typecheck/lint/test/build commands found'); this.cache.set(key, rep); return rep; }

    const dir = path.join(this.cfg.workdir, 'readiness', sha256(`${key}${Date.now()}`).slice(0, 12));
    const env = { ...runtime.env, CI: 'true', FORCE_COLOR: '0', NO_COLOR: '1', HUSKY: '0', NODE_OPTIONS: runtime.env.NODE_OPTIONS ?? '--max-old-space-size=4096' };
    try {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      const add = await this.git.run(repoPath, ['worktree', 'add', '--detach', dir, sha]);
      if (add.code !== 0) throw new Error(`could not create a clean copy of ${sha.slice(0, 8)}: ${add.stderr.trim().slice(0, 200)}`);
      const nm = path.join(repoPath, 'node_modules');
      if (fs.existsSync(nm)) fs.symlinkSync(nm, path.join(dir, 'node_modules'), 'dir');
      for (const p of todo) {
        await log(`Readiness: running ${p.display} on the clean ${sha.slice(0, 8)}`);
        const bin = p.bin.startsWith(repoPath) ? path.join(dir, path.relative(repoPath, p.bin)) : p.bin;
        const r = await execFileSafe(bin, p.args, { cwd: dir, timeoutMs: Math.min(this.cfg.READINESS_CHECK_TIMEOUT_MS, this.cfg.TEST_TIMEOUT_MS), env, signal });
        if (signal?.aborted) throw new Error('Cancelled');
        const full = (r.stdout + '\n' + r.stderr).trim();
        const envIssues = r.code === null && !r.timedOut ? ['The check process was killed by a signal (usually out of memory), so it produced no verdict'] : environmentIssues(full, declared);
        const status: ReadinessCheck['status'] = r.timedOut ? 'timeout' : r.code === 0 ? 'passed' : 'failed';
        // slow: the command started but needs longer than the setup budget; it is measured lazily later, only if it matters (never waited for here)
        // advisory: a lint that cannot run is reported, but never blocks the task
        const kind: ReadinessCheck['kind'] = status === 'passed' ? undefined : status === 'timeout' ? 'slow' : envIssues.length ? (p.name === 'lint' ? 'advisory_unavailable' : 'environment') : 'baseline_failure';
        checks.push({ name: p.name, command: p.display, status, kind, durationMs: r.durationMs, diagnosis: envIssues.length ? envIssues : undefined, outputTail: full.slice(-2500) });
        if (kind !== 'slow' && kind !== 'advisory_unavailable') baseline[p.name] = { code: r.timedOut ? -1 : r.code, sigs: status === 'passed' ? [] : failureSignatures(full), env: envIssues };
        await log(`Readiness: ${p.display} → ${status}${kind ? ` (${kind === 'environment' ? 'environment problem' : kind === 'slow' ? 'slower than the setup budget; measured later only if needed' : kind === 'advisory_unavailable' ? 'not usable here; lint will be skipped, not blocking' : 'already failing on the clean source'})` : ''} in ${(r.durationMs / 1000).toFixed(1)}s`);
      }
    } finally {
      try { if (fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink()) fs.unlinkSync(path.join(dir, 'node_modules')); } catch { /* none */ }
      await this.git.run(repoPath, ['worktree', 'remove', '--force', dir]).catch(() => undefined);
      await this.git.run(repoPath, ['worktree', 'prune']).catch(() => undefined);
    }
    const blocked = [...new Set(checks.filter((c) => c.kind === 'environment').flatMap((c) => c.diagnosis ?? []))];
    if (blocked.length && unresolvedDeps.length) blocked.push(`Installed but not loadable: ${unresolvedDeps.join(', ')} (usually a git dependency that was not built; install scripts must run)`);
    const rep = this.build(key, sha, checks, blocked, t0, baseline);
    if (rep.ready) this.cache.set(key, rep);        // blocked results are never cached: the human is expected to fix and retry
    return rep;
  }

  private build(key: string, sha: string, checks: ReadinessCheck[], blocked: string[], t0: number, baseline: Record<string, Baseline>, note = ''): ReadinessReport {
    const baselineFailing = checks.filter((c) => c.kind === 'baseline_failure').map((c) => c.name);
    const mark = (c: ReadinessCheck) => `${c.name} ${c.status === 'passed' ? '✓' : c.kind === 'environment' ? '✗ env' : c.kind === 'slow' ? '… slow (unverified)' : c.kind === 'advisory_unavailable' ? '– unavailable (skipped)' : '✗ already failing'}`;
    const summary = blocked.length ? `not ready: ${blocked[0]}${blocked.length > 1 ? ` (+${blocked.length - 1} more)` : ''}` : checks.length ? checks.map(mark).join(' · ') : (note || 'nothing to run');
    return { key, sha, ready: blocked.length === 0, cached: false, ms: Date.now() - t0, checks, blocked, baselineFailing, baseline, summary };
  }
}
