import { environmentIssues, failureSignatures, reportsNoTestsRan } from '../src/agents/failure-analysis';

// Real output shapes from a repository whose git dependency @tgi/pdf-generator was installed but never built.
const TSC = `src/modules/matchHub/matchHub.controller.ts(63,33): error TS2307: Cannot find module '@tgi/pdf-generator' or its corresponding type declarations.
src/modules/common/pdfDedup.service.ts(2,8): error TS2307: Cannot find module '@tgi/pdf-generator' or its corresponding type declarations.`;
const NEST = `src/modules/tenants/campaigns/v2/utils/mockup-page.utils.ts:3:57 - error TS2307: Cannot find module '@tgi/pdf-generator' or its corresponding type declarations.`;
const JEST = `FAIL modules/common/pdfDedup/pdfDedup.service.spec.ts
  ● Test suite failed to run

    Cannot find module '@tgi/pdf-generator' from 'modules/common/pdfDedup/pdfDedup.service.ts'

FAIL modules/tenants/campaigns/campaigns.service.bulk-upload-submit.spec.ts
  ● Test suite failed to run

    Cannot find module '@tgi/pdf-generator' from 'modules/x.ts'`;
const ESLINT = `Oops! Something went wrong! :(\n\nESLint: 10.3.0\n\nESLint couldn't find an eslint.config.(js|mjs|cjs) file.`;
const declared = new Set(['@tgi/pdf-generator', 'jest']);

describe('environmentIssues', () => {
  it('recognises an unresolvable DECLARED dependency in tsc, nest build and jest output', () => {
    for (const out of [TSC, NEST, JEST]) expect(environmentIssues(out, declared)).toEqual(['Declared dependency "@tgi/pdf-generator" cannot be resolved (not installed, or installed but not built)']);
  });
  it('recognises a missing/incompatible ESLint configuration', () => { expect(environmentIssues(ESLINT, declared)[0]).toMatch(/ESLint has no usable configuration/); });
  it('does NOT excuse the Coder for importing an undeclared package or a missing repo file', () => {
    expect(environmentIssues(TSC, new Set())).toEqual([]);                                   // package not declared → the code is wrong
    expect(environmentIssues(`error TS2307: Cannot find module './helpers/format' or its corresponding type declarations.`, declared)).toEqual([]);
    expect(environmentIssues(`Cannot find module 'src/util' from 'x.ts'`, declared)).toEqual([]);
  });
  it('flags missing tools, engine mismatches and missing credentials', () => {
    expect(environmentIssues('sh: nest: command not found', declared)[0]).toMatch(/tool required/);
    expect(environmentIssues('error The engine "node" is incompatible with this module', declared)[0]).toMatch(/Node version/);
    expect(environmentIssues('npm ERR! 403 Forbidden - GET https://registry.example/@tgi/x', declared)[0]).toMatch(/credentials/);
  });
  it('scoped and deep imports map to their package', () => { expect(environmentIssues(`Cannot find module '@tgi/pdf-generator/dist/render'`, declared)).toHaveLength(1); });
});

describe('failureSignatures', () => {
  it('identifies each tsc error independent of line/column numbers', () => {
    const a = failureSignatures(TSC); const b = failureSignatures(TSC.replace('(63,33)', '(70,5)'));
    expect(a).toHaveLength(2); expect(a).toEqual(b);
    expect(failureSignatures(NEST)[0]).toBe('ts|src/modules/tenants/campaigns/v2/utils/mockup-page.utils.ts|TS2307|Cannot find module \'@tgi/pdf-generator\' or its corresponding type declarations.');
  });
  it('lists failing jest suites and tests, ignoring "Test suite failed to run" boilerplate', () => {
    expect(failureSignatures(JEST)).toEqual(['suite|modules/common/pdfDedup/pdfDedup.service.spec.ts', 'suite|modules/tenants/campaigns/campaigns.service.bulk-upload-submit.spec.ts']);
    expect(failureSignatures('FAIL a.spec.ts\n  ● Cart › adds items (12 ms)\n')).toEqual(['suite|a.spec.ts', 'test|Cart › adds items']);
  });
  it('a NEW failure is visible as a set difference against the baseline', () => {
    const base = failureSignatures('FAIL a.spec.ts\n'); const now = failureSignatures('FAIL a.spec.ts\nFAIL b.spec.ts\n');
    expect(now.filter((s) => !base.includes(s))).toEqual(['suite|b.spec.ts']);
  });
  it('falls back to a stable tail fingerprint for unknown output formats, ignoring timings', () => {
    expect(failureSignatures('boom happened\nin 123ms')).toEqual(failureSignatures('boom happened\nin 456ms'));
    expect(failureSignatures('boom happened')).not.toEqual(failureSignatures('different failure'));
  });
});

describe('reportsNoTestsRan', () => {
  const JEST_OK = `PASS src/tests/a.spec.ts\n  ✓ works (3 ms)\n\nTest Suites: 1 passed, 1 total\nTests:       6 passed, 6 total\nSnapshots:   0 total\nTime:        2.1 s`;
  it('a normal passing jest run is NOT "no tests ran" (jest always prints "Snapshots: 0 total")', () => {
    expect(reportsNoTestsRan(JEST_OK)).toBe(false);
    expect(reportsNoTestsRan(JEST_OK.replace('6 passed, 6 total', '10 passed, 10 total'))).toBe(false);          // "10 total" must not match "0 total"
    expect(reportsNoTestsRan('ℹ tests 3\nℹ pass 3\nℹ fail 0')).toBe(false);
  });
  it('recognises the explicit "nothing ran" reports of jest, vitest and others', () => {
    expect(reportsNoTestsRan('No tests found, exiting with code 1')).toBe(true);
    expect(reportsNoTestsRan('No test files found, exiting with code 1')).toBe(true);
    expect(reportsNoTestsRan('Test Suites: 0 total\nTests:       0 total\nSnapshots:   0 total')).toBe(true);
    expect(reportsNoTestsRan('Pattern: foo.spec.ts - 0 matches')).toBe(true);
  });
});
