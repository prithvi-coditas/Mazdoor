import { isBlockingIssue } from '../src/agents/schemas';
import { triageMissingTests, triageReview, triageTests } from '../src/agents/triage';

const chk = (o: any) => ({ name: 'test', command: 'npm test', status: 'failed', exitCode: 1, durationMs: 1, outputTail: '', kind: 'change', ...o });
const rep = (checks: any[], extra: any = {}) => ({ status: 'FAILED', checks, acceptance: [], relevantTests: [], summary: '', executed: 1, passedCount: 0, failedCount: 1, ...extra }) as any;

describe('triage (rules, no model)', () => {
  it('failures only in tests this change added are a test defect, not a code defect', () => {
    const d = triageTests(rep([chk({ newSignatures: ['suite|src/tests/a.spec.ts', 'test|a > works'] })]), ['src/a.ts', 'src/tests/a.spec.ts']);
    expect(d.cause).toBe('new_test_defect'); expect(d.owner).toBe('coder'); expect(d.instruction).toMatch(/WHAT FAILED[\s\S]*DO NOT/);
  });
  it('a failing existing suite is a regression in production code: the brief forbids editing old tests to fit', () => {
    const d = triageTests(rep([chk({ newSignatures: ['suite|src/tests/old.spec.ts'] })]), ['src/a.ts']);
    expect(d.cause).toBe('code_defect'); expect(d.instruction).toMatch(/edit existing tests/);
  });
  it('type errors are called out as compile errors with callers to check', () => {
    expect(triageTests(rep([chk({ name: 'typecheck', command: 'tsc', outputTail: 'a.ts(1,1): error TS2322: x' })]), ['a.ts']).instruction).toMatch(/callers/);
  });
  it('new tests that were not executed point at runner config, not production code', () => {
    const d = triageTests(rep([chk({ name: 'new-tests', reason: 'NOT executed' })]), ['a.spec.ts']);
    expect(d.cause).toBe('tests_not_run'); expect(d.instruction).toMatch(/rootDir|testMatch/);
  });
  it('an environment-only failure goes to the environment owner with a reinstall repair', () => {
    const d = triageTests(rep([chk({ kind: 'environment', diagnosis: ['dep not built'] })], { status: 'BLOCKED', blockedReasons: ['dep not built'] }), []);
    expect(d).toMatchObject({ cause: 'environment', owner: 'env', repair: 'reinstall' });
  });
  it('missing tests and review findings get their own briefs', () => {
    expect(triageMissingTests(['src/a.ts'], false).instruction).toMatch(/NO test runner/);
    const r: any = { guardIssues: ['Missing tests for the changed behaviour: edge case'], issues: [], summary: '' };
    expect(triageReview(r).cause).toBe('tests_missing');
    r.issues = [{ severity: 'major', category: 'breaks_functionality', description: 'bug', file: 'a.ts' }];
    expect(triageReview(r).cause).toBe('review_findings');
  });
});

describe('only functionality-breaking findings block', () => {
  it('style/maintainability findings never block, even if labelled major; breaking categories do', () => {
    expect(isBlockingIssue({ severity: 'major', category: 'style' })).toBe(false);
    expect(isBlockingIssue({ severity: 'blocker', category: 'maintainability' })).toBe(false);
    expect(isBlockingIssue({ severity: 'major' })).toBe(false);                         // unclassified: does not block
    expect(isBlockingIssue({ severity: 'minor', category: 'breaks_functionality' })).toBe(false);
    for (const c of ['breaks_functionality', 'security', 'data_loss', 'unmet_requirement']) expect(isBlockingIssue({ severity: 'major', category: c })).toBe(true);
  });
});

describe('an unmet requirement always blocks (a small model labels real misses as "minor")', () => {
  it('unmet_requirement blocks at any severity; other categories still need major/blocker; style and maintainability never block', () => {
    for (const severity of ['minor', 'major', 'blocker']) expect(isBlockingIssue({ severity, category: 'unmet_requirement' })).toBe(true);
    expect(isBlockingIssue({ severity: 'minor', category: 'breaks_functionality' })).toBe(false);
    expect(isBlockingIssue({ severity: 'major', category: 'breaks_functionality' })).toBe(true);
    expect(isBlockingIssue({ severity: 'blocker', category: 'style' })).toBe(false); expect(isBlockingIssue({ severity: 'major', category: 'maintainability' })).toBe(false);
  });
});
