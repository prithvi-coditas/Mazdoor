import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Inject, Injectable } from '@nestjs/common';
import { AppConfig, CONFIG, FACTORY_ENV_KEYS } from '../config/config';
import { execFileSafe } from '../common/exec';
import * as semver from 'semver';

export class NodeMissingError extends Error { constructor(message: string, public spec: string, public range: string) { super(message); } }

export interface NodeRuntime { version: string; binDir: string; source: string; env: NodeJS.ProcessEnv }

/**
 * Picks the Node.js a repository asks for (.nvmrc, .node-version, .tool-versions, package.json engines) from the versions already
 * installed on this machine (nvm / fnm), and returns an environment whose PATH makes npm, node and every script use it.
 * The factory never installs Node itself: if the required version is missing it says exactly what to install.
 */
@Injectable()
export class NodeRuntimeService {
  constructor(@Inject(CONFIG) private cfg: AppConfig) {}
  requestedSpec(dir: string): { spec: string; source: string } | null {
    const read = (f: string) => { try { return fs.readFileSync(path.join(dir, f), 'utf8').trim(); } catch { return null; } };
    for (const f of ['.nvmrc', '.node-version']) { const v = read(f)?.split('\n')[0].trim(); if (v) return { spec: v, source: f }; }
    const tv = read('.tool-versions')?.split('\n').find((l) => /^(nodejs|node)\s/.test(l));
    if (tv) return { spec: tv.split(/\s+/)[1], source: '.tool-versions' };
    try { const e = JSON.parse(read('package.json') ?? '{}').engines?.node; if (e) return { spec: String(e), source: 'package.json engines' }; } catch { /* ignore */ }
    return null;
  }

  installed(): Array<{ version: string; binDir: string }> {
    const home = os.homedir(); const out: Array<{ version: string; binDir: string }> = [];
    const scan = (root: string, bin: (d: string) => string) => { try { for (const d of fs.readdirSync(root)) { const v = semver.valid(d); if (v) { const b = bin(path.join(root, d)); if (fs.existsSync(path.join(b, 'node'))) out.push({ version: v, binDir: b }); } } } catch { /* dir missing */ } };
    scan(path.join(process.env.NVM_DIR ?? path.join(home, '.nvm'), 'versions', 'node'), (d) => path.join(d, 'bin'));
    for (const r of [path.join(home, 'Library/Application Support/fnm/node-versions'), path.join(home, '.local/share/fnm/node-versions'), path.join(home, '.fnm/node-versions')]) scan(r, (d) => path.join(d, 'installation', 'bin'));
    out.push({ version: process.version.replace(/^v/, ''), binDir: path.dirname(process.execPath) });
    return out;
  }

  /**
   * resolve(), and when the required Node is simply not installed, install it with nvm (user-level, no sudo, nothing outside ~/.nvm) and resolve again.
   * Anything unexpected (no nvm, no network, the installed version still doesn't satisfy) falls back to the original "install it yourself" error.
   */
  async ensure(dir: string, log: (m: string) => void | Promise<void> = () => {}, signal?: AbortSignal): Promise<NodeRuntime> {
    try { return this.resolve(dir); } catch (e: any) {
      if (!(e instanceof NodeMissingError) || !this.cfg.INSTALL_NODE) throw e;
      const nvmSh = path.join(process.env.NVM_DIR ?? path.join(os.homedir(), '.nvm'), 'nvm.sh');
      if (!fs.existsSync(nvmSh)) throw new Error(`${e.message}\n(nvm was not found at ${nvmSh}, so it cannot be installed automatically.)`);
      const target = this.installTarget(e.spec, e.range); if (!target) throw e;
      await log(`Node ${e.spec} is not installed here: installing ${target} with nvm`);
      const r = await execFileSafe('bash', ['-c', 'source "$1" >/dev/null 2>&1; nvm install "$2"', '_', nvmSh, target], { cwd: os.homedir(), timeoutMs: this.cfg.INSTALL_TIMEOUT_MS, signal, env: { ...process.env, NO_COLOR: '1' } });
      if (signal?.aborted) throw new Error('Cancelled');
      if (r.code !== 0) throw new Error(`${e.message}\n(Automatic install of Node ${target} failed: ${(r.stderr || r.stdout).trim().slice(-300)})`);
      return this.resolve(dir);
    }
  }

  /** What to hand to `nvm install`: a plain version/major as written, or the lowest major a range allows. Never anything shell-ish. */
  installTarget(spec: string, range: string): string | null {
    const s = spec.replace(/^v/, '').trim();
    if (/^\d+(\.\d+){0,2}$/.test(s)) return s;
    const min = semver.minVersion(range);
    return min ? String(min.major) : null;
  }

  resolve(dir: string, installed = this.installed()): NodeRuntime {
    const req = this.requestedSpec(dir);
    // The factory's own settings must never reach the target app's commands: PORT would collide with the factory's own server, DATABASE_URL would point its tests at the factory's database, LLM_API_KEY is a secret.
    const make = (version: string, binDir: string, source: string): NodeRuntime => { const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}` }; for (const k of FACTORY_ENV_KEYS) delete env[k]; delete env.TEST_DATABASE_URL; return { version, binDir, source, env }; };
    const current = make(process.version.replace(/^v/, ''), path.dirname(process.execPath), req ? `${req.source}: ${req.spec} (current Node satisfies)` : 'backend default (repo does not pin a version)');
    if (!req) return { ...current, source: 'backend default (repo does not pin a version)' };
    let spec = req.spec.replace(/^v/, '');
    if (/^(lts\/.*|node|stable|latest)$/i.test(spec)) return { ...current, source: `${req.source}: ${req.spec} → current Node` };
    const range = semver.validRange(/^\d+(\.\d+)?$/.test(spec) ? `${spec}.x` : spec);
    if (!range) return { ...current, source: `${req.source}: unrecognised "${req.spec}" → current Node` };
    const best = installed.filter((i) => semver.satisfies(i.version, range)).sort((a, b) => semver.rcompare(a.version, b.version))[0];
    if (!best) throw new NodeMissingError(`This repository requires Node ${req.spec} (from ${req.source}) but no matching version is installed here. Install it (for example \`nvm install ${spec}\`) and retry. Installed: ${[...new Set(installed.map((i) => i.version))].sort(semver.rcompare).join(', ')}`, req.spec, range);
    return make(best.version, best.binDir, `${req.source}: ${req.spec} → Node ${best.version}`);
  }
}
