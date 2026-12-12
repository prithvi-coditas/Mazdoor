import { scopedTestArgs } from '../src/agents/checks';

describe('scopedTestArgs (run only what the change can affect)', () => {
  const changed = ['src/a.service.ts', 'src/a.service.spec.ts', 'README.md', 'node_modules/x/y.js'];
  it('jest: related tests of the changed code files, passing when none are related', () => {
    expect(scopedTestArgs('jest', changed)).toEqual(['--findRelatedTests', 'src/a.service.ts', 'src/a.service.spec.ts', '--passWithNoTests']);
    expect(scopedTestArgs('jest --runInBand --coverage', changed)![0]).toBe('--findRelatedTests');
  });
  it('vitest: `related` in single-run mode', () => {
    expect(scopedTestArgs('vitest', changed)).toEqual(['related', 'src/a.service.ts', 'src/a.service.spec.ts', '--run', '--passWithNoTests']);
  });
  it('unknown runners and non-code changes run the full suite', () => {
    expect(scopedTestArgs('node --test', changed)).toBeNull(); expect(scopedTestArgs('mocha', changed)).toBeNull();
    expect(scopedTestArgs('jest', ['README.md', 'package.json'])).toBeNull(); expect(scopedTestArgs(undefined, changed)).toBeNull();
  });
});
