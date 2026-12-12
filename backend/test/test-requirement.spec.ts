import { isTestFile, productionFiles, testsRequired } from '../src/agents/test-requirement';

describe('which changes need tests (deterministic)', () => {
  it('recognises test files', () => {
    for (const p of ['src/a.test.ts', 'src/a.spec.tsx', 'test/a.js', 'tests/x/y.js', '__tests__/a.ts', 'e2e/login.ts']) expect(isTestFile(p)).toBe(true);
    for (const p of ['src/latest.ts', 'src/contest.ts', 'src/attest/a.ts'.replace('attest', 'attestation')]) expect(isTestFile(p)).toBe(false);
  });
  it('only behaviour-carrying source needs tests: not docs, config, styles, scripts, mocks or type declarations', () => {
    expect(productionFiles(['src/a.ts', 'README.md', 'docs/guide.md', 'vite.config.mts', 'jest.config.js', 'tsconfig.json', 'src/styles.css', 'scripts/release.js', 'src/types.d.ts', 'src/__mocks__/x.ts', 'package.json', 'package-lock.json', '.github/workflows/ci.yml', 'src/b.tsx'])).toEqual(['src/a.ts', 'src/b.tsx']);
  });
  it('required when production code changed; satisfied by any added or updated test file', () => {
    expect(testsRequired(['src/a.ts'])).toMatchObject({ required: true, tests: [] });
    expect(testsRequired(['src/a.ts', 'src/a.test.ts'])).toMatchObject({ required: true, tests: ['src/a.test.ts'] });
    expect(testsRequired(['README.md', 'package.json']).required).toBe(false);
    expect(testsRequired(['test/only.test.js']).required).toBe(false);
  });
});
