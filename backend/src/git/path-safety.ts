import * as fs from 'fs';
import * as path from 'path';

export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Resolves a user supplied repository path and ensures it is a real directory under an allowed root. */
export function validateRepoPath(input: string, allowedRoots: string[]): string {
  if (!input || input.includes('\0')) throw new Error('Invalid repository path');
  const real = fs.realpathSync(path.resolve(input));   // follows symlinks, throws if missing
  if (!fs.statSync(real).isDirectory()) throw new Error('Repository path is not a directory');
  const roots = allowedRoots.map((r) => { try { return fs.realpathSync(r); } catch { return r; } });
  if (!roots.some((r) => isInside(r, real))) throw new Error(`Repository path must be inside one of: ${roots.join(', ')}`);
  return real;
}

/** Resolve a repo-relative path from untrusted input (LLM) and prove it stays inside the worktree. */
export function resolveInside(root: string, rel: string): string {
  if (!rel || rel.includes('\0') || path.isAbsolute(rel)) throw new Error(`Unsafe path: ${rel}`);
  const abs = path.resolve(root, rel);
  if (!isInside(root, abs)) throw new Error(`Path escapes worktree: ${rel}`);
  const parts = path.relative(root, abs).split(path.sep);
  if (parts.includes('.git')) throw new Error(`Refusing to touch .git: ${rel}`);
  return abs;
}
