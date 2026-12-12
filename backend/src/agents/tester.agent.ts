import * as fs from 'fs';
import { packageDirsOf } from '../common/workspace';
import { linkNodeModules } from '../common/workspace';
import * as path from 'path';
import { Inject, Injectable } from '@nestjs/common';
import { AppConfig, CONFIG } from '../config/config';
import { execFileSafe } from '../common/exec';
import { sha256 } from '../common/hash';
import { GitService } from '../git/git.service';
import { resolveInside } from '../git/path-safety';
import { LlmService } from '../llm/llm.service';
import { environmentIssues, failureSignatures, reportsNoTestsRan } from './failure-analysis';
import { POLICY, tail } from './prompts';
import { detectChecks, scopedTestArgs } from './checks';
import { isTestFile } from './test-requirement';
import { AcceptanceSchema, CheckResult, ImpactReport, Plan, Requirements, TestReport } from './schemas';

export interface Baseline { code: number | null; sigs: string[]; env: string[] }

export interface TesterInput {
  worktree: string; requirements: Requirements; plan: Plan; impact: ImpactReport; changedFiles: string[]; diff: string; signal?: AbortSignal;
  env?: NodeJS.ProcessEnv; nodeVersion?: string; baseSha?: string; repoPath?: string; unresolvedDeps?: string[];
  /** Results measured on the clean source commit by the readiness step: avoids re-running the same baseline */
  readiness?: Record<string, Baseline>;
}

/**
 * Runs only fixed `npm run <script>` commands that exist in the repo's package.json (or a local tsc), under the repo's own Node.
 * A failing check is classified before anything is sent back to the Coder:
 *   change      — fails now, and did not fail (or failed differently) at the base commit  → Coder fixes it
 *   preexisting — fails identically at the base commit                                   → not the Coder's fault; reported, not retried
 *   environment — cannot work regardless of code (unresolvable declared dependency, missing lint config…) → human, never the Coder
 */
@Injectable()
export class TesterAgent {
  private baselines = new Map<string, Baseline>();
  constructor(private llm: LlmService, private git: GitService, @Inject(CONFIG) private cfg: AppConfig) {}

  async run(input: TesterInput, progress: (m: string) => void | Promise<void>): Promise<TestReport> {
    const { worktree } = input;
    const checks: CheckResult[] = [];
    const { plans: detected, declared } = detectChecks(worktree); const hasDeps = declared.size > 0;
    const depsInstalled = fs.existsSync(path.join(worktree, 'node_modules'));
    const base = input.env ?? process.env;
    // big TypeScript projects can exceed Node's default heap; a killed checker would otherwise look like a failure of the change
    const env = { ...base, CI: 'true', FORCE_COLOR: '0', NO_COLOR: '1', HUSKY: '0', NODE_OPTIONS: base.NODE_OPTIONS ?? '--max-old-space-size=4096' };
    const untrackedBefore = new Set(await this.untracked(worktree));   // files that exist before any check runs (the Coder's own new files)
    const plans = detected.filter((d) => !d.skipped).map((d) => {
      // jest/vitest: run only what the change can affect (full suites can take many minutes); other runners run in full
      const scoped = d.name === 'test' && this.cfg.TEST_SCOPE === 'related' ? scopedTestArgs(d.script, input.changedFiles) : null;
      return scoped ? { ...d, args: [...d.args.filter((a) => a !== '--'), '--', ...scoped], display: `${d.display} -- ${scoped[0]} <${input.changedFiles.length} changed file(s)>` } : d;
    });
    for (const d of detected.filter((x) => x.skipped)) checks.push({ name: d.name, command: d.display, status: 'skipped', exitCode: null, durationMs: 0, outputTail: '', reason: d.skipped });
    for (const p of plans) {
      if (hasDeps && !depsInstalled) { checks.push({ name: p.name, command: p.display, status: 'skipped', exitCode: null, durationMs: 0, outputTail: '', reason: 'dependencies are not installed in the repository (set INSTALL_DEPS=true or install them)' }); continue; }
      await progress(`Running ${p.display}`);
      const r = await execFileSafe(p.bin, p.args, { cwd: worktree, timeoutMs: this.cfg.TEST_TIMEOUT_MS, env, signal: input.signal });
      const status: CheckResult['status'] = r.timedOut ? 'timeout' : r.code === 0 ? 'passed' : 'failed';
      const full = (r.stdout + '\n' + r.stderr).trim();
      const check: CheckResult = { name: p.name, command: p.display, status, exitCode: r.code, durationMs: r.durationMs, outputTail: tail(full, 5000) };
      await this.undoAutofix(worktree, check, progress);
      await this.removeArtifacts(worktree, untrackedBefore, check, progress);
      if (status === 'failed' || status === 'timeout') await this.classify(check, full, p, input, env, declared, progress);
      // a lint that cannot run in this repository is advisory: skip it instead of blocking the change
      if (p.name === 'lint' && check.kind === 'environment') { check.status = 'skipped'; check.reason = `lint is not usable in this repository (${(check.diagnosis ?? []).join('; ')})`; check.kind = undefined; }
      checks.push(check);
      await progress(`${p.display}: ${status.toUpperCase()}${check.kind ? ` [${check.kind}]` : ''} (exit ${r.code}, ${r.durationMs}ms)`);
    }

    // New/changed test files must actually be picked up by the project's test command: run just those and look for proof they ran.
    const testPlan = detected.find((p) => p.name === 'test' && p.bin === 'npm' && !p.skipped);   // the UNSCOPED command: this step runs just the new files explicitly
    const newTests = input.changedFiles.filter((f) => isTestFile(f) && fs.existsSync(path.join(worktree, f))).slice(0, 8);
    const mainTest = checks.find((c) => c.name === 'test');
    if (testPlan && newTests.length && mainTest?.status === 'passed') {
      // In a workspace repo the root test script (e.g. `pnpm -r test`) hands a path to EVERY app, where it matches nothing. Run each new test in the app that owns it.
      const owner = (f: string) => packageDirsOf(worktree).filter((d) => d !== '.' && f.startsWith(`${d}/`)).sort((a, b) => b.length - a.length)[0] ?? '.';
      const groups = new Map<string, string[]>();
      for (const f of newTests) { const d = owner(f); (groups.get(d) ?? groups.set(d, []).get(d)!).push(d === '.' ? f : f.slice(d.length + 1)); }
      const parts: Array<Awaited<ReturnType<typeof execFileSafe>>> = [];
      for (const [d, files] of [...groups].slice(0, 3)) {
        const cwd = d === '.' ? worktree : path.join(worktree, d);
        const hasOwnTest = d === '.' || !!JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8') || '{}').scripts?.test;
        parts.push(await execFileSafe('npm', [...testPlan.args.filter((a) => a !== '--'), '--', ...(hasOwnTest ? files : (d === '.' ? files : files.map((x) => `${d}/${x}`)))], { cwd: hasOwnTest ? cwd : worktree, timeoutMs: this.cfg.TEST_TIMEOUT_MS, env, signal: input.signal }));
      }
      const r = { code: parts.find((x) => x.code !== 0)?.code ?? 0, stdout: parts.map((x) => x.stdout).join('\n'), stderr: parts.map((x) => x.stderr).join('\n'), durationMs: parts.reduce((s, x) => s + x.durationMs, 0), timedOut: parts.some((x) => x.timedOut) };
      const out = (r.stdout + '\n' + r.stderr).trim().replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
      const notRun = reportsNoTestsRan(out);
      const mentioned = newTests.some((f) => out.includes(path.basename(f)) || out.includes(path.basename(f).replace(/\.[^.]+$/, '')));
      const display = `${testPlan.display} -- ${newTests.join(' ')}`;
      if (notRun) { checks.push({ name: 'new-tests', command: display, status: 'failed', exitCode: r.code, durationMs: r.durationMs, outputTail: tail(out, 1500), kind: 'change', signatures: ['new-tests|not-executed'], newSignatures: ['new-tests|not-executed'], reason: `the project's test command did not pick up the new test file(s): ${newTests.join(', ')}` }); await progress(`${display}: the new tests were NOT executed`); }
      else if (r.code !== 0) { checks.push({ name: 'new-tests', command: display, status: 'failed', exitCode: r.code, durationMs: r.durationMs, outputTail: tail(out, 3000), kind: 'change' }); await progress(`${display}: FAILED`); }
      else { checks.push({ name: 'new-tests', command: display, status: 'passed', exitCode: 0, durationMs: r.durationMs, outputTail: tail(out, 800), reason: mentioned ? 'confirmed: the new test file(s) ran' : 'passed, but the runner output does not name the new file(s); could not confirm they ran' }); await progress(`${display}: passed${mentioned ? ' (confirmed)' : ' (not confirmed in output)'}`); }
    }
    const executed = checks.filter((c) => c.status === 'passed' || c.status === 'failed' || c.status === 'timeout');
    const failed = executed.filter((c) => c.status !== 'passed');
    const newFailures = failed.filter((c) => c.kind === 'change' || !c.kind);
    const envFailures = failed.filter((c) => c.kind === 'environment');
    const preexisting = failed.filter((c) => c.kind === 'preexisting');
    const blockedReasons = [...new Set(envFailures.flatMap((c) => c.diagnosis ?? []))];
    if (envFailures.length && input.unresolvedDeps?.length) blockedReasons.push(`Installed but not loadable: ${input.unresolvedDeps.join(', ')} (usually a git dependency that was not built; install scripts must run)`);
    let status: TestReport['status'] = !executed.length ? 'NOT_RUN' : newFailures.length ? 'FAILED' : envFailures.length ? 'BLOCKED' : 'PASSED';

    // Acceptance criteria are judged by an LLM from the actual evidence; it may not claim "met" without citing it.
    let acceptance: TestReport['acceptance'] = input.requirements.acceptanceCriteria.map((c) => ({ criterion: c, status: 'unverified' as const, evidence: 'not assessed' }));
    if (acceptance.length && input.diff && status !== 'BLOCKED') {
      try {
        const out = await this.llm.json(AcceptanceSchema, {
          system: `${POLICY}\nRole: acceptance validator. For each criterion decide met/unmet/unverified using ONLY the diff and the check results. "met" requires concrete evidence (a test or code that clearly implements it). If the evidence is absent use "unverified".`,
          prompt: `Criteria:\n${JSON.stringify(input.requirements.acceptanceCriteria)}\n\nCheck results:\n${JSON.stringify(checks.map((c) => ({ command: c.command, status: c.status, kind: c.kind, tail: tail(c.outputTail, 800) })))}\n\nDiff:\n${input.diff.slice(0, 40_000)}\n\nReturn JSON: {"criteria": [{"criterion": string, "status": "met"|"unmet"|"unverified", "evidence": string}]}`,
          purpose: 'tester.acceptance', maxTokens: 4000,
        });
        acceptance = input.requirements.acceptanceCriteria.map((c) => out.criteria.find((x) => x.criterion === c) ?? { criterion: c, status: 'unverified' as const, evidence: 'not assessed' });
      } catch (e: any) { await progress(`Acceptance assessment unavailable: ${e.message}`); }
    }
    const unmet = acceptance.filter((a) => a.status === 'unmet');
    // "unmet" only counts against the Coder when the checks could actually run; with a blocked environment nothing can be judged
    if (status === 'PASSED' && unmet.length && !preexisting.length) status = 'FAILED';
    const relevantTests = [...new Set([...input.plan.tests.map((t) => t.path), ...input.impact.deterministic.testsImporting])];
    const summary = status === 'NOT_RUN' ? `No automated checks could be executed (${checks.map((c) => `${c.command}: ${c.reason ?? c.status}`).join('; ') || 'no test/lint/typecheck/build scripts found'}).`
      : status === 'BLOCKED' ? `Checks cannot validate this change because of the environment: ${blockedReasons.join('; ')}`
      : `${executed.length} check(s) executed: ${executed.filter((c) => c.status === 'passed').length} passed, ${newFailures.length} failed${preexisting.length ? `, ${preexisting.length} already failing before this change (${preexisting.map((c) => c.name).join(', ')})` : ''}${unmet.length ? `; ${unmet.length} acceptance criteria unmet` : ''}.`;
    return { status, checks, acceptance, relevantTests, summary, executed: executed.length, passedCount: executed.length - failed.length, failedCount: newFailures.length, blockedReasons, preexistingFailures: preexisting.map((c) => c.name) };
  }

  /** Decide whether a failed check is the change's fault. Environment problems never reach the Coder; pre-existing failures are compared against the base commit. */
  private async classify(check: CheckResult, full: string, plan: { name: string; args: string[]; bin: string }, input: TesterInput, env: NodeJS.ProcessEnv, declared: Set<string>, progress: (m: string) => void | Promise<void>) {
    if (check.exitCode === null && check.status === 'failed') { check.kind = 'environment'; check.diagnosis = ['The check process was killed by a signal (usually out of memory or an interrupted process), so it produced no verdict']; return; }
    const envIssues = environmentIssues(full, declared);
    const sigs = failureSignatures(full);
    check.signatures = sigs;
    if (envIssues.length) { check.kind = 'environment'; check.diagnosis = envIssues; return; }
    if (!input.baseSha || !input.repoPath || check.status === 'timeout') { check.kind = 'change'; return; }
    const base = await this.baseline(check.name, plan, input, env, declared, progress);
    if (!base || base.code === 0) { check.kind = 'change'; return; }                                   // passed before (or could not be measured): this change broke it
    if (base.env.length) { check.kind = 'environment'; check.diagnosis = base.env; return; }
    const fresh = sigs.filter((s) => !base.sigs.includes(s));
    if (!fresh.length) { check.kind = 'preexisting'; check.diagnosis = ['Fails the same way at the base commit']; return; }
    check.kind = 'change'; check.newSignatures = fresh;
  }

  /** Runs the same check on a pristine checkout of the base commit (cached per base+check+node), so "already broken" is measured, not guessed. */
  private async baseline(name: string, plan: { args: string[]; bin: string }, input: TesterInput, env: NodeJS.ProcessEnv, declared: Set<string>, progress: (m: string) => void | Promise<void>): Promise<Baseline | null> {
    const key = `${input.repoPath}|${input.baseSha}|${name}|${input.nodeVersion ?? ''}`;
    const known = input.readiness?.[name]; if (known) return known;
    const hit = this.baselines.get(key); if (hit) return hit;
    const dir = path.join(this.cfg.workdir, 'baselines', sha256(`${key}${Date.now()}`).slice(0, 12));
    try {
      await progress(`Check "${name}" failed: measuring it on the base commit ${input.baseSha!.slice(0, 8)} to see whether the change caused it`);
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      const add = await this.git.run(input.repoPath!, ['worktree', 'add', '--detach', dir, input.baseSha!]);
      if (add.code !== 0) return null;
      linkNodeModules(input.repoPath!, dir);
      const bin = plan.bin.startsWith(input.worktree) ? path.join(dir, path.relative(input.worktree, plan.bin)) : plan.bin;
      const r = await execFileSafe(bin, plan.args, { cwd: dir, timeoutMs: this.cfg.TEST_TIMEOUT_MS, env, signal: input.signal });
      const out = (r.stdout + '\n' + r.stderr).trim();
      const result: Baseline = { code: r.timedOut ? -1 : r.code, sigs: failureSignatures(out), env: environmentIssues(out, declared) };
      this.baselines.set(key, result);
      return result;
    } catch { return null; }
    finally {
      try { if (fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink()) fs.unlinkSync(path.join(dir, 'node_modules')); } catch { /* none */ }
      await this.git.run(input.repoPath!, ['worktree', 'remove', '--force', dir]).catch(() => undefined);
      await this.git.run(input.repoPath!, ['worktree', 'prune']).catch(() => undefined);
    }
  }

  /** Checks must never edit the code under test. The Coder's changes are staged, so any unstaged modification came from the check itself. */
  private async undoAutofix(worktree: string, check: CheckResult, progress: (m: string) => void | Promise<void>) {
    const changed = (await this.git.run(worktree, ['diff', '--name-only'])).stdout.split('\n').filter(Boolean);
    if (!changed.length) return;
    await this.git.run(worktree, ['checkout', '--', '.']);
    check.reason = `reverted ${changed.length} file(s) the check modified itself`;
    await progress(`${check.command} modified ${changed.length} file(s) (auto-fix); reverted so the diff only contains the real change`);
  }

  private async untracked(worktree: string): Promise<string[]> {
    return (await this.git.run(worktree, ['ls-files', '--others', '--exclude-standard', '-z'])).stdout.split('\0').filter((p) => p && !p.startsWith('node_modules'));
  }
  /** Checks must not leave files behind (tsconfig.tsbuildinfo, coverage, build output…): they would show up in the diff as out-of-scope changes. */
  private async removeArtifacts(worktree: string, before: Set<string>, check: CheckResult, progress: (m: string) => void | Promise<void>) {
    const created = (await this.untracked(worktree)).filter((p) => !before.has(p));
    for (const p of created) { try { fs.rmSync(resolveInside(worktree, p), { recursive: true, force: true }); } catch { /* ignore */ } }
    if (created.length) { check.reason = [check.reason, `removed ${created.length} file(s) the check generated: ${created.slice(0, 3).join(', ')}`].filter(Boolean).join('; '); await progress(`${check.command} left ${created.length} generated file(s) (${created.slice(0, 3).join(', ')}); removed so they do not pollute the diff`); }
  }

  /** Failure text for the Coder's bounded correction cycle: ONLY failures the change caused. */
  static feedbackFor(r: TestReport): string {
    const parts = r.checks.filter((c) => (c.status === 'failed' || c.status === 'timeout') && (c.kind === 'change' || !c.kind))
      .map((c) => `Check "${c.command}" ${c.status} (exit ${c.exitCode}).${c.reason && c.name === 'new-tests' ? ` ${c.reason}.` : ''}${c.newSignatures?.length ? ` NEW failures introduced by your change (the others already existed before it):\n- ${c.newSignatures.slice(0, 15).join('\n- ')}\n` : '\n'}${c.outputTail}`);
    const unmet = r.acceptance.filter((a) => a.status === 'unmet').map((a) => `Acceptance criterion unmet: ${a.criterion} — ${a.evidence}`);
    return [...parts, ...unmet].join('\n\n');
  }

  /** Identity of "what is still wrong", to notice when a correction attempt changed nothing. */
  static failureSignature(r: TestReport): string {
    const s = r.checks.filter((c) => (c.status === 'failed' || c.status === 'timeout') && (c.kind === 'change' || !c.kind)).flatMap((c) => [c.name, ...(c.newSignatures ?? c.signatures ?? [])]);
    const u = r.acceptance.filter((a) => a.status === 'unmet').map((a) => a.criterion);
    return sha256(JSON.stringify([s.sort(), u.sort()]));
  }
}
