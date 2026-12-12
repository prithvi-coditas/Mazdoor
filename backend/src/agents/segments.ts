import { ChecklistItem } from './completeness';
import { isTestFile } from './test-requirement';

/**
 * A task too big for one agent run is built in SEGMENTS inside the same work area. The checklist already says what is asked for;
 * grouping it needs no model: data + backend first (with their tests), then UI (with its tests), docs with the last segment.
 */
export interface Segment { index: number; total: number; title: string; items: ChecklistItem[] }

const UI_HINT = /\b(ui|component|components|web|tab|tabs|button|buttons|screen|page|pages|frontend|accessible|aria|render|drawing|layout|form|dialog)\b/i;
const isUiItem = (i: ChecklistItem) => i.kind === 'ui' || ((i.kind === 'tests' || i.kind === 'other') && UI_HINT.test(i.title));

export function splitIntoSegments(items: ChecklistItem[]): Segment[] {
  const docs = items.filter((i) => i.kind === 'docs');
  const rest = items.filter((i) => i.kind !== 'docs');
  const ui = rest.filter(isUiItem);
  const back = rest.filter((i) => !isUiItem(i));
  const groups: Array<{ title: string; items: ChecklistItem[] }> = [];
  if (back.length && ui.length) { groups.push({ title: 'data and backend', items: back }); groups.push({ title: 'web UI', items: [...ui, ...docs] }); }
  else groups.push({ title: ui.length ? 'web UI' : 'backend', items: [...rest, ...docs] });
  return groups.map((g, n) => ({ index: n + 1, total: groups.length, title: g.title, items: g.items }));
}

/** What an agent starting a later segment needs to know about the earlier ones: files, what they export, and the API routes they register. Built from the files, not from memory. */
export function buildHandoff(changed: string[], readFile: (p: string) => string | null): string {
  const files = changed.filter((f) => !/(^|\/)(factory-logs|node_modules|dist)\/|(^|\/)FACTORY\.md$|lock(\.json|\.yaml|b)?$/.test(f)).slice(0, 40);
  const lines: string[] = []; const routes: string[] = [];
  for (const f of files) {
    const src = readFile(f) ?? '';
    const names = [...src.matchAll(/^export\s+(?:async\s+)?(?:default\s+)?(?:function|const|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]).slice(0, 8);
    lines.push(`- ${f}${isTestFile(f) ? ' (test)' : ''}${names.length ? `: exports ${names.join(', ')}` : ''}`);
    for (const m of src.matchAll(/\b(?:app|router|fastify|server)\.(get|post|put|patch|delete)\(\s*["'`]([^"'`]+)["'`]/g)) routes.push(`${m[1].toUpperCase()} ${m[2]}  (${f})`);
  }
  return [
    'PREVIOUS SEGMENTS ARE ALREADY DONE AND IN THE REPOSITORY. Do not redo or re-read them unless you need an exact signature; build on them.',
    files.length ? `Files created or changed so far:\n${lines.join('\n')}` : 'No files changed yet.',
    routes.length ? `API routes already implemented (check the file for the exact request and response shapes):\n${[...new Set(routes)].slice(0, 30).map((r) => `- ${r}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n');
}
