import { isTestFile } from './test-requirement';

export type ItemKind = 'backend' | 'ui' | 'tests' | 'db' | 'docs' | 'other';
export interface ChecklistItem { id: string; title: string; kind: ItemKind; /** fixed texts (button labels, tab names, headings) that must appear in the changed files */ literals: string[] }

const UI_FILE = /\.(tsx|jsx|vue|svelte|css|scss|html)$|(^|\/)(web|frontend|client|ui)\//i;
const DB_FILE = /(^|\/)(migrations?|drizzle|prisma)\/|schema\.[a-z]+$|\.sql$/i;
const DOC_FILE = /(^|\/)(README|CHANGELOG)[^/]*\.md$|(^|\/)docs\/.*\.md$/i;
const GENERATED = /(^|\/)(factory-logs|node_modules|dist|build|coverage)\/|(^|\/)FACTORY\.md$|(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/;
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rb|java|kt|rs|php|cs|vue|svelte)$/i;

/**
 * Deterministic check (no model): for every deliverable the requirement asked for, is there real evidence in what changed?
 * Returns the items still missing, each with the reason. An empty list means the work is complete enough to go to the tester.
 */
export function unmetItems(items: ChecklistItem[], changed: string[], readFile: (p: string) => string | null): string[] {
  const files = changed.filter((f) => !GENERATED.test(f));
  const has = (re: (f: string) => boolean) => files.some(re);
  const text = (() => { let cache: string | null = null; return () => cache ??= files.filter((f) => CODE.test(f) || /\.(html|css|scss|md|json)$/i.test(f)).map((f) => (readFile(f) ?? '').slice(0, 400_000)).join('\n').toLowerCase(); })();
  const unmet: string[] = [];
  for (const it of items) {
    let why = '';
    switch (it.kind) {
      case 'tests': if (!has(isTestFile)) why = 'no test file was added or changed'; break;
      case 'ui': if (!has((f) => UI_FILE.test(f) && !isTestFile(f))) why = 'no UI file (component, page, stylesheet) was added or changed'; break;
      case 'db': if (!has((f) => DB_FILE.test(f))) why = 'no schema or migration file was added or changed'; break;
      case 'docs': if (!has((f) => DOC_FILE.test(f))) why = 'README/docs were not updated'; break;
      case 'backend': if (!has((f) => CODE.test(f) && !isTestFile(f) && !UI_FILE.test(f) && !DB_FILE.test(f))) why = 'no backend source file was added or changed'; break;
      default: break;
    }
    const missingText = it.literals.filter((l) => l.trim() && !text().includes(l.trim().toLowerCase()));
    if (!why && missingText.length) why = `these exact texts are not in any changed file: ${missingText.map((l) => `"${l}"`).join(', ')}`;
    if (why) unmet.push(`[${it.kind}] ${it.title} — ${why}`);
  }
  unmet.push(...vacuousTests(files, readFile));
  return unmet;
}

/**
 * Tests that cannot fail prove nothing. Cheap, deterministic detection (no model) in the test files the agent added or changed:
 *  - an assertion of a literal against itself, e.g. expect("a").toContain("a") or expect(true).toBe(true)
 *  - a test that silently returns when the data it needs is missing (if (!x) return;), so it passes without exercising any code
 *  - a test that is skipped or empty
 */
export function vacuousTests(changed: string[], readFile: (p: string) => string | null): string[] {
  const out: string[] = [];
  for (const f of changed.filter(isTestFile)) {
    const src = readFile(f); if (!src) continue;
    const why: string[] = [];
    if (/expect\(\s*(["'`])([^"'`\n]{3,})\1\s*\)\s*\.\s*(toContain|toBe|toEqual|toMatch|toStrictEqual)\(\s*\1\2\1\s*\)/.test(src)) why.push('asserts a string literal against itself (expect("x").toContain("x"))');
    if (/expect\(\s*(true|1)\s*\)\s*\.\s*(toBe|toEqual)\(\s*\1\s*\)/.test(src)) why.push('expect(true).toBe(true) proves nothing');
    if (/^\s*if\s*\(\s*!\s*[\w.]+\s*\)\s*return\s*;?\s*$/m.test(src)) why.push('returns early when its data is missing, so it passes without testing anything: create the data the test needs instead');
    if (/toBeGreaterThanOrEqual\(\s*0\s*\)|toBeGreaterThan\(\s*-1\s*\)|toBeLessThanOrEqual\(\s*Infinity\s*\)/.test(src)) why.push('asserts something that is always true (>= 0 on a length, > -1)');
    if (/expect\(\s*\[\s*\d{3}\s*(,\s*\d{3}\s*)+\]\s*\)\s*\.\s*toContain\(/.test(src)) why.push('accepts both success and failure status codes, so it cannot detect a wrong result');
    if (/\b(it|test)\.(skip|todo)\(|\bxit\(|\bxtest\(/.test(src)) why.push('contains a skipped or todo test');
    if (/\b(it|test)\(\s*(["'`])[^"'`]*\2\s*,\s*(async\s*)?\(\s*\)\s*=>\s*\{\s*(\/\/[^\n]*\s*)*\}\s*\)/.test(src)) why.push('contains an empty test body');
    if (why.length) out.push(`[tests quality] ${f} — ${why.join('; ')}`);
  }
  return out;
}

export const checklistForPrompt = (items: ChecklistItem[]) => items.map((it, n) => `${n + 1}. [${it.kind}] ${it.title}${it.literals.length ? ` (must contain the exact text: ${it.literals.map((l) => `"${l}"`).join(', ')})` : ''}`).join('\n');

/** Used when the model cannot produce a checklist: still demand code AND tests, which every real change needs. */
export const FALLBACK_CHECKLIST: ChecklistItem[] = [
  { id: '1', title: 'Implement the requested change', kind: 'backend', literals: [] },
  { id: '2', title: 'Add tests for the new behaviour', kind: 'tests', literals: [] },
];
