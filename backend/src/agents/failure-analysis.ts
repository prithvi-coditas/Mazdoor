import { sha256 } from '../common/hash';

// eslint-disable-next-line no-control-regex
export const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');

/**
 * Stable identifiers of individual failures in a check's output, used to tell NEW failures (caused by the change) from failures that
 * already existed before it. Line/column numbers and timings are dropped so unrelated edits don't make old failures look new.
 */
export function failureSignatures(output: string): string[] {
  const out = stripAnsi(output); const sigs = new Set<string>();
  for (const m of out.matchAll(/^(.+?)\(\d+,\d+\): error (TS\d+): (.+)$/gm)) sigs.add(`ts|${m[1].trim()}|${m[2]}|${m[3].trim()}`);              // tsc
  for (const m of out.matchAll(/^(\S+?):\d+:\d+ - error (TS\d+): (.+)$/gm)) sigs.add(`ts|${m[1].trim()}|${m[2]}|${m[3].trim()}`);                 // nest build / pretty tsc
  for (const m of out.matchAll(/^\s*FAIL\s+(\S+)/gm)) sigs.add(`suite|${m[1]}`);                                                                  // jest
  for (const m of out.matchAll(/^\s*● (?!Test suite failed to run)(.+)$/gm)) sigs.add(`test|${m[1].replace(/\s+\(\d+ ?ms\)$/, '').trim()}`);       // jest test names
  for (const m of out.matchAll(/^\s*(?:✖|not ok \d+ -?)\s*(.+?)(?:\s+\(\d+(?:\.\d+)?ms\))?$/gm)) sigs.add(`test|${m[1].trim()}`);                  // node:test / tap
  if (!sigs.size) {                                                                                                                                 // unknown format: fingerprint the tail
    const tail = out.split('\n').map((l) => l.trim()).filter(Boolean).slice(-5).map((l) => l.replace(/\d+(\.\d+)?\s?(ms|s)\b/g, '').replace(/\b\d{4,}\b/g, '#'));
    if (tail.length) sigs.add(`tail|${sha256(tail.join('\n')).slice(0, 16)}`);
  }
  return [...sigs].sort();
}

/**
 * Did the test command report that it ran NOTHING for the files we asked for? Only explicit "no tests" messages count.
 * (A bare "0 total" must not match: jest always prints "Snapshots: 0 total", and "10 total" ends with "0 total" too.)
 */
export function reportsNoTestsRan(output: string): boolean {
  const out = stripAnsi(output);
  return /(no tests? (found|files? found|specified|ran)|no test files? found|nothing to run|did not match any|pattern: .* - 0 matches)/i.test(out)
    || /^\s*Tests:\s+0 total\s*$/m.test(out) || /^\s*Test Suites:\s+0 total\s*$/m.test(out) || /No test files found/i.test(out);
}

const pkgOf = (spec: string) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);

/**
 * Problems that make a check meaningless no matter what the Coder writes: unresolvable DECLARED dependencies, missing tool configuration,
 * missing binaries, wrong Node engine. An import of an UNdeclared package is NOT environmental — that is the Coder's mistake.
 */
export function environmentIssues(output: string, declaredDeps: Set<string>): string[] {
  const out = stripAnsi(output); const issues = new Set<string>();
  const missing = new Set<string>();
  for (const m of out.matchAll(/Cannot find module '([^']+)'/g)) missing.add(m[1]);
  for (const m of out.matchAll(/error TS2307: Cannot find module '([^']+)'/g)) missing.add(m[1]);
  for (const spec of missing) {
    if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('~') || spec.startsWith('src/')) continue;   // a path inside the repo: code problem
    if (declaredDeps.has(pkgOf(spec))) issues.add(`Declared dependency "${pkgOf(spec)}" cannot be resolved (not installed, or installed but not built)`);
  }
  if (/ESLint couldn't find an eslint\.config|No ESLint configuration found|ESLint couldn't find a configuration/i.test(out)) issues.add('ESLint has no usable configuration for the installed ESLint version');
  if (/(command not found|is not recognized as an internal or external command|spawn \S+ ENOENT)/i.test(out)) issues.add('A tool required by the script is not installed');
  if (/(Unsupported engine|The engine "node" is incompatible|requires a peer of node)/i.test(out)) issues.add('The installed Node version is not supported by this project');
  if (/(ERR_MODULE_NOT_FOUND)/.test(out) && !issues.size) for (const m of out.matchAll(/Cannot find package '([^']+)'/g)) if (declaredDeps.has(pkgOf(m[1]))) issues.add(`Declared dependency "${pkgOf(m[1])}" cannot be resolved`);
  if (/(npm ERR! 40[13]|E401|E403|authentication required|Permission denied \(publickey\))/i.test(out)) issues.add('Registry or git credentials are missing for a private dependency');
  return [...issues];
}
