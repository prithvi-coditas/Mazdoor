/**
 * Exact-once search/replace, shared by the pipeline Coder and the tool-loop runner. The model proposes the text; this code decides
 * whether it applies. Tolerates the usual harmless drift (CRLF, trailing spaces, re-indented blocks) but never guesses between two places.
 */
export type EditResult = { ok: true; content: string; how: 'exact' | 'whitespace' | 'indent' } | { ok: false; error: string };

const lineOf = (text: string, index: number) => text.slice(0, index).split('\n').length;

export function applyEdit(current: string, search: string, replacement: string, file = 'the file'): EditResult {
  if (!search) return { ok: false, error: `The text to replace is empty for ${file}` };
  if (search === replacement) return { ok: false, error: `The replacement is identical to the original text in ${file}; nothing would change` };

  // 1) exact
  const hits: number[] = []; for (let i = current.indexOf(search); i !== -1; i = current.indexOf(search, i + 1)) hits.push(i);
  if (hits.length === 1) return { ok: true, content: current.slice(0, hits[0]) + replacement + current.slice(hits[0] + search.length), how: 'exact' };
  if (hits.length > 1) return { ok: false, error: `The text to replace matches ${hits.length} places in ${file} (lines ${hits.slice(0, 6).map((h) => lineOf(current, h)).join(', ')}). Include more surrounding lines so it matches exactly once.` };

  // 2) line-based tolerant matching: CRLF/trailing whitespace, then indentation
  const crlf = current.includes('\r\n'); const fileLines = current.split(/\r?\n/); const sLines = search.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  for (const level of ['whitespace', 'indent'] as const) {
    const norm = (l: string) => (level === 'whitespace' ? l.replace(/\s+$/, '') : l.trim());
    const starts: number[] = [];
    for (let i = 0; i + sLines.length <= fileLines.length; i++) { let ok = true; for (let j = 0; j < sLines.length && ok; j++) ok = norm(fileLines[i + j]) === norm(sLines[j]); if (ok) starts.push(i); }
    if (starts.length > 1) return { ok: false, error: `The text to replace matches ${starts.length} places in ${file} (lines ${starts.slice(0, 6).map((s) => s + 1).join(', ')}) once whitespace is ignored. Include more surrounding lines.` };
    if (starts.length === 1) {
      const at = starts[0]; let rep = replacement.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
      if (level === 'indent') {   // re-base the replacement from the indentation the model wrote to the indentation the file really has
        const ind = (l: string) => /^\s*/.exec(l)![0];
        const from = ind(sLines.find((l) => l.trim()) ?? ''); const to = ind(fileLines[at + sLines.findIndex((l) => l.trim())] ?? '');
        rep = rep.map((l) => (l.trim() === '' ? l : l.startsWith(from) ? to + l.slice(from.length) : l));
      }
      const nl = crlf ? '\r\n' : '\n'; const out = [...fileLines.slice(0, at), ...rep, ...fileLines.slice(at + sLines.length)].join(nl);
      return { ok: true, content: out, how: level };
    }
  }

  // 3) not found: point at the closest line so the model can re-read and retry
  const probe = sLines.map((l) => l.trim()).find((l) => l.length > 6);
  let near = -1;
  if (probe) { const words = probe.split(/\s+/); for (let n = words.length; n >= 1 && near < 0; n--) { const cand = words.slice(0, n).join(' '); if (cand.length >= 6) near = fileLines.findIndex((l) => l.includes(cand)); } }
  return { ok: false, error: `The text to replace was not found in ${file}.${near >= 0 ? ` Its first line looks like line ${near + 1}: ${JSON.stringify(fileLines[near].slice(0, 120))}. Re-read that part of the file and copy the text exactly.` : ' Re-read the file and copy the text exactly.'}` };
}
