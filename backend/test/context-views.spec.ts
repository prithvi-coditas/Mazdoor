import { slimContext } from '../src/agents/planner.agent';

const pkg: any = {
  branch: 'main', commitSha: 'abc', architecture: { summary: 'arch', conventions: ['c'], modules: [] }, profile: { frameworks: ['X'] }, edges: [{ from: 'a#x', to: 'b#y', kind: 'calls' }], relatedApis: [], testFiles: ['t.test.js'],
  chunks: [
    { class: 'direct', path: 'src/a.js', lines: [1, 9], qualifiedName: 'A.run', kind: 'method', signature: 'run(x)', semantics: { responsibilities: 'does a', validationRules: ['x>0'], inputs: 'long', constraints: ['c'], dependencies: ['d'] } },
    { class: 'informational', path: 'src/a.js', lines: [1, 30], qualifiedName: '<module>', kind: 'module', signature: 'module src/a.js', semantics: { purpose: 'file purpose' } },
  ],
};

describe('lean context views', () => {
  it('plan view keeps signatures, source refs, graph and the essential semantics', () => {
    const v: any = slimContext(pkg, 'plan');
    expect(v.chunks[0]).toMatchObject({ class: 'direct', ref: 'src/a.js:1-9', symbol: 'A.run', signature: 'run(x)' });
    expect(v.chunks[0].semantics).toEqual({ responsibilities: 'does a', validationRules: ['x>0'] });   // verbose fields dropped
    expect(v.chunks[1].semantics).toEqual({ purpose: 'file purpose' });
    expect(v.edges).toHaveLength(1); expect(v.existingTestFiles).toEqual(['t.test.js']); expect(v.architecture).toBe('arch');
  });
  it('code view is signatures + refs + graph only, without informational chunks', () => {
    const v: any = slimContext(pkg, 'code');
    expect(v.chunks).toEqual([{ ref: 'src/a.js:1-9', symbol: 'A.run', signature: 'run(x)' }]);
    expect(v.edges).toHaveLength(1);
    expect(JSON.stringify(slimContext(pkg, 'code')).length).toBeLessThan(JSON.stringify(slimContext(pkg, 'plan')).length);
  });
});
