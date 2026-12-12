import * as fs from 'fs';
import { unlinkNodeModules, workspaceManifests } from '../common/workspace';
import * as path from 'path';
import { Inject, Injectable } from '@nestjs/common';
import { AppConfig, CONFIG } from '../config/config';
import { execFileSafe } from '../common/exec';
import { sha256 } from '../common/hash';

export interface DepsResult { status: 'skipped' | 'up_to_date' | 'installed'; manager?: string; reason?: string; ms?: number; ignoreScripts?: boolean; nodeVersion?: string; unresolved?: string[] }
const STAMP = '.factory-deps-hash';

/**
 * Installs project dependencies only when they changed. The fingerprint is SHA-256(package.json + lockfile), stored inside
 * node_modules itself, so it can never be out of sync with what is actually installed (delete node_modules → reinstall).
 * Uses frozen/lockfile installs so the repository's own files are never rewritten (no dirty tree).
 */
@Injectable()
export class DependenciesService {
  constructor(@Inject(CONFIG) private cfg: AppConfig) {}

  workspaceManifests(dir: string): string[] { return workspaceManifests(dir); }

  fingerprint(dir: string, extra = ''): { hash: string; manager: 'npm' | 'yarn' | 'pnpm'; lock: boolean } | null {
    const pkgPath = path.join(dir, 'package.json');
    if (!fs.existsSync(pkgPath)) return null;
    const lockOf: Array<['pnpm' | 'yarn' | 'npm', string]> = [['pnpm', 'pnpm-lock.yaml'], ['yarn', 'yarn.lock'], ['npm', 'package-lock.json']];
    const found = lockOf.find(([, f]) => fs.existsSync(path.join(dir, f)));
    const members = this.workspaceManifests(dir).filter((m) => m !== 'package.json').map((m) => fs.readFileSync(path.join(dir, m)));   // a workspace member's dependencies changing means a reinstall
    const parts = [fs.readFileSync(pkgPath), ...members, found ? fs.readFileSync(path.join(dir, found[1])) : Buffer.from('no-lock'), Buffer.from(extra)];   // extra: node version + scripts policy, so changing either reinstalls
    return { hash: sha256(Buffer.concat(parts)), manager: found?.[0] ?? 'npm', lock: !!found };
  }

  /** Environment repair: discard the install stamp so the next ensure() does a clean, lockfile-exact reinstall. */
  async repair(dir: string, log: (m: string) => void | Promise<void> = () => {}, runtime?: { version: string; env: NodeJS.ProcessEnv }, signal?: AbortSignal): Promise<DepsResult> {
    try { fs.rmSync(path.join(dir, 'node_modules', STAMP), { force: true }); } catch { /* nothing to discard */ }
    await log('Repairing the environment: clean reinstall of dependencies');
    return this.ensure(dir, log, runtime, signal);
  }

  async ensure(dir: string, log: (m: string) => void | Promise<void> = () => {}, runtime?: { version: string; env: NodeJS.ProcessEnv }, signal?: AbortSignal): Promise<DepsResult> {
    if (!this.cfg.INSTALL_DEPS) return { status: 'skipped', reason: 'INSTALL_DEPS=false' };
    const nodeVersion = runtime?.version ?? process.version.replace(/^v/, '');
    const fp = this.fingerprint(dir, `node=${nodeVersion}|ignoreScripts=${this.cfg.INSTALL_IGNORE_SCRIPTS}`);
    if (!fp) return { status: 'skipped', reason: 'no package.json' };
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const anyDeps = this.workspaceManifests(dir).some((m) => { try { const j = JSON.parse(fs.readFileSync(path.join(dir, m), 'utf8')); return Object.keys({ ...j.dependencies, ...j.devDependencies }).length > 0; } catch { return false; } });
    if (!anyDeps) return { status: 'skipped', reason: 'no dependencies declared' };   // in a workspace, the root often declares none: its members do
    const nm = path.join(dir, 'node_modules'); const stampFile = path.join(nm, STAMP);
    if (fs.existsSync(stampFile) && fs.readFileSync(stampFile, 'utf8').trim() === fp.hash) return { status: 'up_to_date', manager: fp.manager, nodeVersion, unresolved: await this.unresolved(dir, Object.keys(pkg.dependencies ?? {}), runtime?.env) };

    const ignore = this.cfg.INSTALL_IGNORE_SCRIPTS;
    const [bin, args]: [string, string[]] = fp.manager === 'pnpm' ? ['pnpm', ['install', '--frozen-lockfile', ...(ignore ? ['--ignore-scripts'] : [])]]
      : fp.manager === 'yarn' ? ['yarn', ['install', '--frozen-lockfile', ...(ignore ? ['--ignore-scripts'] : [])]]
      : fp.lock ? ['npm', ['ci', '--no-audit', '--no-fund', ...(ignore ? ['--ignore-scripts'] : [])]]
      : ['npm', ['install', '--no-package-lock', '--no-audit', '--no-fund', ...(ignore ? ['--ignore-scripts'] : [])]];   // never write a lockfile into the repo
    await log(`Installing dependencies with ${bin} ${args[0]} on Node ${nodeVersion}${ignore ? ' (install scripts disabled)' : ''}: ${fs.existsSync(nm) ? 'dependency files changed' : 'node_modules is missing'}`);
    const r = await execFileSafe(bin, args, { cwd: dir, timeoutMs: this.cfg.INSTALL_TIMEOUT_MS, env: { ...(runtime?.env ?? process.env), CI: 'true', NO_COLOR: '1', HUSKY: '0' }, signal });   // HUSKY=0: never install git hooks into the clone
    if (signal?.aborted) throw new Error('Cancelled');
    if (r.code !== 0) throw new Error(`${bin} ${args[0]} failed${r.timedOut ? ' (timed out)' : ''} (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(-800)}`);
    fs.mkdirSync(nm, { recursive: true });
    fs.writeFileSync(stampFile, fp.hash);
    const unresolved = await this.unresolved(dir, Object.keys(pkg.dependencies ?? {}), runtime?.env);
    if (unresolved.length) await log(`Warning: ${unresolved.length} declared dependenc${unresolved.length === 1 ? 'y is' : 'ies are'} installed but cannot be loaded: ${unresolved.join(', ')}${ignore ? ' (install scripts are disabled; git dependencies need them to build)' : ' (a git dependency whose build failed is the usual cause)'}`);
    return { status: 'installed', manager: fp.manager, ms: r.durationMs, ignoreScripts: ignore, nodeVersion, unresolved };
  }

  /**
   * After the agent changed the dependency set: install into the task's own isolated work area (replacing the shared node_modules link, so the
   * source clone and other branches are never touched) and let the package manager update the lockfile, which becomes part of the commit.
   */
  async syncAfterChange(dir: string, log: (m: string) => void | Promise<void> = () => {}, runtime?: { version: string; env: NodeJS.ProcessEnv }, signal?: AbortSignal): Promise<{ status: 'installed' | 'skipped'; manager?: string; ms?: number }> {
    if (!this.cfg.INSTALL_DEPS) return { status: 'skipped' };
    const fp = this.fingerprint(dir); if (!fp) return { status: 'skipped' };
    unlinkNodeModules(dir);   // the shared (linked) node_modules of the root AND of every workspace member: an install here must not write into the source clone
    const ignore = this.cfg.INSTALL_IGNORE_SCRIPTS ? ['--ignore-scripts'] : [];
    const [bin, args]: [string, string[]] = fp.manager === 'pnpm' ? ['pnpm', ['install', ...ignore]] : fp.manager === 'yarn' ? ['yarn', ['install', ...ignore]] : ['npm', ['install', '--no-audit', '--no-fund', ...ignore]];
    await log(`Dependencies changed: running ${bin} install in the isolated work area (the lockfile will be updated)`);
    const r = await execFileSafe(bin, args, { cwd: dir, timeoutMs: this.cfg.INSTALL_TIMEOUT_MS, env: { ...(runtime?.env ?? process.env), CI: 'true', NO_COLOR: '1', HUSKY: '0' }, signal });
    if (signal?.aborted) throw new Error('Cancelled');
    if (r.code !== 0) throw new Error(`${bin} install failed after the dependency change (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(-800)}`);
    return { status: 'installed', manager: fp.manager, ms: r.durationMs };
  }

  /**
   * Declared dependencies that are missing, or installed but whose runtime entry point does not exist (the classic unbuilt git dependency).
   * Type-only packages (@types/*, or packages without a runtime entry) are never reported: they are not supposed to be loadable.
   */
  async unresolved(dir: string, names: string[], env?: NodeJS.ProcessEnv): Promise<string[]> {
    if (!names.length || !fs.existsSync(path.join(dir, 'node_modules'))) return [];
    const script = `
const fs=require('fs'),path=require('path');const names=${JSON.stringify(names)};const bad=[];
const exists=(d,f)=>typeof f==='string'&&[f,f+'.js',f+'.cjs',f+'.mjs',f+'.json',f+'.node',path.join(f,'index.js')].some(c=>fs.existsSync(path.join(d,c)));
const targets=(e)=>{if(typeof e==='string')return[e];if(Array.isArray(e))return e.flatMap(targets);if(e&&typeof e==='object'){const root=('.' in e)?e['.']:e;return(typeof root==='string')?[root]:Object.values(root||{}).flatMap(targets);}return[];};
for(const n of names){
  if(n.startsWith('@types/'))continue;
  const dir=path.join(process.cwd(),'node_modules',...n.split('/'));
  const pj=path.join(dir,'package.json');
  if(!fs.existsSync(pj)){bad.push(n);continue;}
  let p;try{p=JSON.parse(fs.readFileSync(pj,'utf8'));}catch{bad.push(n);continue;}
  const entries=[...(p.exports?targets(p.exports):[]),...(p.main?[p.main]:[]),...(p.module?[p.module]:[])].filter(x=>typeof x==='string'&&!x.includes('*'));
  if(!entries.length)continue;                       // no runtime entry declared (types-only, CLI-only, data package): nothing to verify
  if(!entries.some(e=>exists(dir,e.startsWith('./')?e.slice(2):e)))bad.push(n);
}
console.log(JSON.stringify(bad));`;
    const r = await execFileSafe('node', ['-e', script], { cwd: dir, env: env ?? process.env, timeoutMs: 60_000 });
    try { return JSON.parse(r.stdout.trim().split('\n').pop() ?? '[]'); } catch { return []; }
  }
}
