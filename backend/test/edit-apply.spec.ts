import { applyEdit } from '../src/agents/edit-apply';

describe('applyEdit', () => {
  const file = `function a() {\n  return 1;\n}\n\nfunction b() {\n  return 2;\n}\n`;
  it('replaces text that matches exactly once', () => {
    const r = applyEdit(file, '  return 2;', '  return 3;'); expect(r).toMatchObject({ ok: true, how: 'exact' });
    expect((r as any).content).toBe(file.replace('return 2', 'return 3'));
  });
  it('refuses ambiguous text and says where the matches are', () => {
    const r = applyEdit(file, 'return', 'yield'); expect(r.ok).toBe(false); expect((r as any).error).toMatch(/matches 2 places.*lines 2, 6/);
  });
  it('refuses text that is not there and points at the closest line', () => {
    const r = applyEdit(file, 'function b() { return 2 }', 'x'); expect(r.ok).toBe(false); expect((r as any).error).toMatch(/not found.*line 5/);
  });
  it('tolerates trailing whitespace and CRLF files without changing the file\'s line endings', () => {
    const crlf = 'a\r\nconst x = 1;  \r\nb\r\n';
    const r = applyEdit(crlf, 'const x = 1;', 'const x = 2;'); expect(r).toMatchObject({ ok: true }); expect(r).toMatchObject({ how: 'exact' }); expect((r as any).content).toBe('a\r\nconst x = 2;  \r\nb\r\n');
    const r2 = applyEdit(crlf, 'a\nconst x = 1;\nb', 'a\nconst x = 9;\nb'); expect(r2).toMatchObject({ ok: true, how: 'whitespace' }); expect((r2 as any).content).toBe('a\r\nconst x = 9;\r\nb\r\n');
  });
  it('tolerates a block the model indented differently, and re-bases the replacement', () => {
    const src = 'class A {\n    run() {\n        return 1;\n    }\n}\n';
    const r = applyEdit(src, 'run() {\n  return 1;\n}', 'run() {\n  return 2;\n}'); expect(r).toMatchObject({ ok: true, how: 'indent' });
    expect((r as any).content).toBe('class A {\n    run() {\n        return 2;\n    }\n}\n'.replace('        return 2', '    ' + '  return 2'));
  });
  it('never guesses when the whitespace-insensitive match is ambiguous', () => {
    expect(applyEdit('  x();\nfoo\n    x();\n', 'x();', 'y();').ok).toBe(false);
  });
  it('rejects empty and no-op edits', () => {
    expect(applyEdit(file, '', 'x').ok).toBe(false); expect(applyEdit(file, 'return 1', 'return 1').ok).toBe(false);
  });
});
