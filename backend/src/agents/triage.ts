import { isTestFile } from './test-requirement';
import { ReviewReport, TestReport, isBlockingIssue } from './schemas';

/** Who should pick the problem up, and exactly what to tell them. Produced by deterministic rules first (free); a model only gets involved on escalation. */
export type Cause = 'code_defect' | 'new_test_defect' | 'tests_missing' | 'tests_not_run' | 'review_findings' | 'environment' | 'unknown';
export interface Diagnosis {
  cause: Cause; owner: 'coder' | 'env' | 'human'; headline: string;
  /** The brief the next agent receives: what failed, why, what to do, what not to do */
  instruction: string;
  repair?: 'reinstall';
  /** A question for the human, only when owner = human */
  question?: string;
}

const brief = (failed: string, why: string, doThis: string, dont: string) => `WHAT FAILED: ${failed}\nLIKELY CAUSE: ${why}\nDO: ${doThis}\nDO NOT: ${dont}`;

export function triageTests(t: TestReport, changedFiles: string[]): Diagnosis {
  const bad = t.checks.filter((c) => (c.status === 'failed' || c.status === 'timeout') && (c.kind === 'change' || !c.kind));
  const env = t.checks.filter((c) => c.kind === 'environment');
  if (!bad.length && env.length) return { cause: 'environment', owner: 'env', repair: 'reinstall', headline: `Environment problem: ${(t.blockedReasons ?? env.flatMap((c) => c.diagnosis ?? [])).join('; ').slice(0, 160)}`,
    instruction: brief('The checks cannot run meaningfully', (t.blockedReasons ?? []).join('; '), 'repair the environment (clean reinstall); the code is not at fault', 'ask the coder to change code for an environment problem') };
  const newTests = bad.find((c) => c.name === 'new-tests');
  if (newTests) return { cause: 'tests_not_run', owner: 'coder', headline: 'The new tests were not executed by the test command',
    instruction: brief(`The tests you added were not picked up (${newTests.reason ?? 'not executed'})`, 'the spec file is outside the test runner\'s roots/patterns, wrongly named, or has no test() blocks',
      'check the runner config (jest rootDir/testMatch, vitest include) and the naming of existing tests, then move/rename the file so `npm test` runs it; confirm by running it', 'change the runner configuration unless there is no other way') };
  const sigs = bad.flatMap((c) => c.newSignatures ?? c.signatures ?? []);
  const files = new Set(sigs.filter((s) => s.startsWith('suite|')).map((s) => s.slice(6)));
  const touched = (f: string) => changedFiles.some((c) => f.endsWith(c) || c.endsWith(f));
  const testFiles = [...files];
  const onlyNew = testFiles.length > 0 && testFiles.every((f) => isTestFile(f) && touched(f));
  const first = bad[0];
  if (onlyNew) return { cause: 'new_test_defect', owner: 'coder', headline: `The tests added in this change fail (${testFiles.slice(0, 2).join(', ')})`,
    instruction: brief(`${first.command} — only tests this change added or edited are failing`, 'either the new test has a wrong expectation/setup, or it correctly exposes a bug in the new production code',
      'read the failure, decide which of the two it is, and fix that side', 'delete or weaken the assertion just to make it pass; touch unrelated tests') };
  const compile = /error TS\d+/.test(first.outputTail);
  return { cause: 'code_defect', owner: 'coder', headline: `${first.name} failed because of this change`,
    instruction: brief(`${first.command} failed (exit ${first.exitCode}) with failures the change introduced`, compile ? 'type/compile errors in the changed code or its callers' : 'the change broke existing behaviour',
      compile ? 'fix the types at the source (also check callers of any signature you changed)' : 'fix the production code so the previously-passing tests pass again, keeping the new behaviour', 'edit existing tests to match the broken behaviour; touch files unrelated to the failure') };
}

export function triageReview(r: ReviewReport): Diagnosis {
  const missing = r.guardIssues.filter((g) => /missing tests/i.test(g));
  const policy = r.guardIssues.filter((g) => !/missing tests/i.test(g));
  const issues = r.issues.filter(isBlockingIssue);
  if (missing.length && !issues.length && !policy.length) return { cause: 'tests_missing', owner: 'coder', headline: 'Tests do not cover the new behaviour',
    instruction: brief('The reviewer found behaviour that no test exercises', missing.join('; '), 'add exactly those cases to the existing spec for the module, run it and make it pass', 'rewrite the production code or add unrelated tests') };
  return { cause: 'review_findings', owner: 'coder', headline: `Review rejected: ${(r.guardIssues[0] ?? issues[0]?.description ?? r.summary).slice(0, 140)}`,
    instruction: brief('The independent review rejected the diff', 'see the findings', `resolve every finding below; if one is a misunderstanding of the requirement, satisfy it anyway by making the intent obvious in code/tests\n${[...policy.map((g) => `- ${g}`), ...issues.map((i) => `- [${i.severity}] ${i.file ?? ''} ${i.description}${i.suggestion ? ` (suggestion: ${i.suggestion})` : ''}`)].join('\n')}`, 'make changes unrelated to the findings') };
}

export function triageMissingTests(prod: string[], hasRunner: boolean): Diagnosis {
  return { cause: 'tests_missing', owner: 'coder', headline: 'Changed code has no tests',
    instruction: brief(`No tests were added or updated for ${prod.slice(0, 5).join(', ')}`, 'the change was made without tests',
      `write tests for each new branch, validation and edge case in the project's existing test style, run them and make them pass${hasRunner ? '' : '; the project has NO test runner: set up the lightest standard one for its stack and add a `test` script'}`, 'modify production code unless a test exposes a real bug') };
}
