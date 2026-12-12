import * as fs from 'fs';
import * as path from 'path';

export interface CheckPlan { name: string; bin: string; args: string[]; display: string; skipped?: string; script?: string }
const GROUPS: Array<{ name: string; candidates: string[] }> = [
  { name: 'typecheck', candidates: ['typecheck', 'type-check', 'check-types', 'tsc'] },
  { name: 'lint', candidates: ['lint'] },
  { name: 'test', candidates: ['test'] },
  { name: 'build', candidates: ['build'] },
];

/**
 * The fixed set of commands the factory ever runs for a repository: `npm run <script>` for typecheck/lint/test/build when the
 * project defines them (or a local tsc for typecheck). Nothing here comes from model output.
 */
export function detectChecks(dir: string): { plans: CheckPlan[]; declared: Set<string> } {
  let scripts: Record<string, string> = {}; const declared = new Set<string>();
  try { const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); scripts = pkg.scripts ?? {}; for (const k of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) declared.add(k); } catch { /* no package.json */ }
  const tscBin = path.join(dir, 'node_modules', '.bin', 'tsc');
  const plans: CheckPlan[] = [];
  for (const g of GROUPS) {
    const script = g.candidates.find((c) => scripts[c]);
    if (g.name === 'typecheck' && !script && fs.existsSync(path.join(dir, 'tsconfig.json')) && fs.existsSync(tscBin)) { plans.push({ name: 'typecheck', bin: tscBin, args: ['--noEmit', '-p', 'tsconfig.json'], display: 'tsc --noEmit -p tsconfig.json' }); continue; }
    if (!script) continue;
    if (g.name === 'test' && /no test specified/.test(scripts[script])) { plans.push({ name: 'test', bin: 'npm', args: [], display: `npm run ${script}`, skipped: 'package.json test script is the npm placeholder' }); continue; }
    // a lint script that auto-fixes would silently rewrite source files; ask it not to
    const autofix = g.name === 'lint' && /--fix\b/.test(scripts[script]);
    plans.push({ name: g.name, bin: 'npm', args: ['run', script, '--silent', ...(autofix ? ['--', '--no-fix'] : [])], display: `npm run ${script}${autofix ? ' -- --no-fix' : ''}`, script: scripts[script] });
  }
  return { plans, declared };
}

/**
 * Arguments that restrict a test run to what the change can affect, for runners that can do it reliably (jest, vitest).
 * Returns null when the runner is unknown: the full suite is then run.
 */
export function scopedTestArgs(scriptText: string | undefined, changedFiles: string[]): string[] | null {
  const files = changedFiles.filter((f) => /\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte)$/.test(f) && !f.startsWith('node_modules'));
  if (!scriptText || !files.length) return null;
  if (/\bjest\b/.test(scriptText)) return ['--findRelatedTests', ...files, '--passWithNoTests'];
  if (/\bvitest\b/.test(scriptText)) return ['related', ...files, '--run', '--passWithNoTests'];
  return null;
}
