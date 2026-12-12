import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';

/** package.json files of the root and of its workspace members (pnpm-workspace.yaml packages / package.json workspaces), relative to dir. */
export function workspaceManifests(dir: string): string[] {
  const out = ['package.json'];
  const read = (f: string) => { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return ''; } };
  let globs: string[] = [...read('pnpm-workspace.yaml').matchAll(/^\s*-\s*["']?([^"'\s#]+)["']?/gm)].map((m) => m[1]);
  try { const ws = JSON.parse(read('package.json') || '{}').workspaces; globs = globs.concat(Array.isArray(ws) ? ws : ws?.packages ?? []); } catch { /* ignore */ }
  for (const g of globs.filter((x) => typeof x === 'string' && !x.startsWith('!'))) {
    if (/\/\*+$/.test(g)) { const base = g.replace(/\/\*+$/, ''); try { for (const e of fs.readdirSync(path.join(dir, base), { withFileTypes: true })) if (e.isDirectory() && fs.existsSync(path.join(dir, base, e.name, 'package.json'))) out.push(`${base}/${e.name}/package.json`); } catch { /* none */ } }
    else if (fs.existsSync(path.join(dir, g, 'package.json'))) out.push(`${g.replace(/\/$/, '')}/package.json`);
  }
  return [...new Set(out)];
}

/** Directories (relative) that may hold a node_modules: the root and every workspace member. */
export const packageDirsOf = (dir: string) => workspaceManifests(dir).map((m) => path.dirname(m));

/**
 * Makes an isolated copy of a repository usable without a second install: links the installed node_modules of the root AND of every
 * workspace member (pnpm keeps one inside each app) into the copy. Existing entries are left alone.
 */
export function linkNodeModules(fromDir: string, toDir: string) {
  for (const rel of packageDirsOf(fromDir)) {
    const src = path.join(fromDir, rel, 'node_modules'); const dst = path.join(toDir, rel, 'node_modules');
    try { if (fs.existsSync(src) && !fs.existsSync(dst)) { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.symlinkSync(src, dst, 'dir'); } } catch { /* best effort */ }
  }
  excludeNodeModules(toDir);
}

/**
 * A symlink named node_modules is NOT matched by the usual "node_modules/" .gitignore line (that pattern only matches directories), so it would be
 * staged and committed. The repository's local exclude file (never part of a commit) makes git ignore it at any depth, files and links alike.
 */
export function excludeNodeModules(dir: string) {
  try {
    const r = spawnSync('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) return;
    const file = path.resolve(dir, r.stdout.trim());
    const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (!/^node_modules$/m.test(cur)) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}node_modules\n`); }
  } catch { /* best effort */ }
}

/** Removes ONLY the symlinked node_modules (the shared ones) so an install in this copy cannot write through into the source clone. */
export function unlinkNodeModules(dir: string) {
  for (const rel of packageDirsOf(dir)) {
    const nm = path.join(dir, rel, 'node_modules');
    try { if (fs.lstatSync(nm).isSymbolicLink()) fs.unlinkSync(nm); } catch { /* none */ }
  }
}
