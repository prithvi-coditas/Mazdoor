import * as fs from 'fs';
import * as path from 'path';
import { Inject, Injectable } from '@nestjs/common';
import { AppConfig, CONFIG } from '../config/config';
import { PrismaService } from '../database/prisma.service';
import { execFileSafe } from '../common/exec';
import { sha256 } from '../common/hash';
import { InterventionRequired } from '../common/types';

type Log = (m: string) => void | Promise<void>;
type Env = NodeJS.ProcessEnv;

const MIGRATE = ['db:reset', 'db:migrate', 'migrate', 'db:push', 'db:setup', 'db:init'];
const SEED = ['db:seed', 'seed'];

/**
 * Gets the TARGET application's environment ready before any check runs:
 *  - pnpm (via corepack, no global install) when the repo uses it;
 *  - a PostgreSQL database for the app: APP_DATABASE_URL, else `docker compose up` when Docker + a compose file exist,
 *    else a dedicated database on the factory's own Postgres server (no Docker needed);
 *  - the repo's own schema scripts (db:reset / db:migrate / db:seed ...) discovered from package.json;
 *  - gitignored .env files from .env.example, pointed at that database.
 * Everything here is deterministic: it costs no model tokens.
 */
@Injectable()
export class AppEnvironmentService {
  constructor(@Inject(CONFIG) private cfg: AppConfig, private prisma: PrismaService) {}

  // ------------------------------------------------------------------ pnpm
  /** Makes `pnpm` resolvable in env.PATH (mutates env). Uses corepack from the same Node. */
  async ensurePnpm(dir: string, env: Env, log: Log, signal?: AbortSignal): Promise<void> {
    if (!fs.existsSync(path.join(dir, 'pnpm-lock.yaml')) && !fs.existsSync(path.join(dir, 'pnpm-workspace.yaml')) && !/^pnpm@/.test(this.readJson(path.join(dir, 'package.json'))?.packageManager ?? '')) return;
    const e = { ...env, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' };
    if ((await execFileSafe('pnpm', ['-v'], { cwd: dir, env: e, timeoutMs: 30_000, signal })).code === 0) return;
    const bin = path.join(this.cfg.workdir, 'bin'); fs.mkdirSync(bin, { recursive: true });
    const shim = path.join(bin, 'pnpm');
    fs.writeFileSync(shim, '#!/bin/sh\nCOREPACK_ENABLE_DOWNLOAD_PROMPT=0 exec corepack pnpm "$@"\n', { mode: 0o755 });
    env.PATH = `${bin}${path.delimiter}${env.PATH ?? ''}`;
    const r = await execFileSafe('pnpm', ['-v'], { cwd: dir, env: { ...env, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' }, timeoutMs: 120_000, signal });
    if (r.code !== 0) throw new InterventionRequired(`This repository uses pnpm but it could not be provided through corepack: ${(r.stderr || r.stdout).trim().slice(-300)}. Install pnpm (for example \`npm i -g pnpm\`) and retry.`);
    await log(`pnpm ${r.stdout.trim()} provided through corepack`);
  }

  // ------------------------------------------------------------------ database
  private usesDatabase(dir: string): boolean {
    const pkgs = this.packageDirs(dir).map((d) => this.readJson(path.join(d, 'package.json')) ?? {});
    const deps = new Set(pkgs.flatMap((p) => Object.keys({ ...p.dependencies, ...p.devDependencies })));
    if (['pg', 'postgres', 'drizzle-orm', 'drizzle-kit', '@prisma/client', 'knex', 'typeorm', 'kysely', 'slonik'].some((d) => deps.has(d))) return true;
    return this.packageDirs(dir).some((d) => /DATABASE_URL/.test(this.read(path.join(d, '.env.example')) ?? ''));
  }

  private dbName(dir: string) { return `app_${sha256(path.resolve(dir)).slice(0, 10)}`; }

  private async composeDatabase(dir: string, env: Env, log: Log, signal?: AbortSignal): Promise<string | null> {
    const file = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
    if (!file || !/postgres/i.test(fs.readFileSync(file, 'utf8'))) return null;
    if ((await execFileSafe('docker', ['info'], { cwd: dir, env, timeoutMs: 15_000, signal })).code !== 0) return null;   // docker missing or not running
    await log('Starting PostgreSQL with docker compose');
    const up = await execFileSafe('docker', ['compose', '-f', file, 'up', '-d', '--wait'], { cwd: dir, env, timeoutMs: 300_000, signal });
    if (up.code !== 0) throw new InterventionRequired(`docker compose up failed: ${(up.stderr || up.stdout).trim().slice(-400)}`);
    const fromEnv = [path.join(dir, '.env'), path.join(dir, '.env.example')].map((f) => this.read(f)?.match(/^DATABASE_URL=(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, '')).find(Boolean);
    return fromEnv ?? null;
  }

  /** A dedicated database on the factory's own Postgres server (credentials from DATABASE_URL). Dropped and re-created when `fresh`. */
  private async sharedServerDatabase(dir: string, fresh: boolean): Promise<string> {
    const u = new URL(this.cfg.DATABASE_URL); const name = this.dbName(dir);
    if (fresh) await this.prisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    const exists = (await this.prisma.$queryRawUnsafe<Array<{ n: number }>>(`SELECT 1 AS n FROM pg_database WHERE datname = '${name}'`)).length > 0;
    if (!exists) await this.prisma.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    u.pathname = `/${name}`; u.search = '';
    return u.toString();
  }

  /**
   * Prepares (or fully resets) the application database for `dir` and exposes it to every later command through env.DATABASE_URL (mutates env).
   * Returns a one-line summary, or null when the app does not use a database.
   */
  async prepare(dir: string, env: Env, log: Log, opts: { fresh: boolean; signal?: AbortSignal }): Promise<string | null> {
    if (this.cfg.APP_DB_MODE === 'off' || !this.usesDatabase(dir)) return null;
    let url = this.cfg.APP_DATABASE_URL || (await this.composeDatabase(dir, env, log, opts.signal));
    let how = this.cfg.APP_DATABASE_URL ? 'APP_DATABASE_URL' : url ? 'docker compose' : '';
    if (!url) {
      try { url = await this.sharedServerDatabase(dir, opts.fresh); how = `database ${this.dbName(dir)} on the factory's Postgres`; }
      catch (e: any) { throw new InterventionRequired(`The application needs PostgreSQL but none is available (no Docker, and the factory's own database refused: ${String(e.message).slice(0, 200)}). Set APP_DATABASE_URL in backend/.env.`); }
    }
    const testUrl = this.testUrlFor(url);   // many repos refuse to reset a database whose name does not end in _test
    const ports = await this.remapPorts(dir);
    env.DATABASE_URL = url; env.TEST_DATABASE_URL = testUrl;
    for (const [k, v] of Object.entries(ports.values)) env[k] = v;
    this.materializeEnvFiles(dir, { DATABASE_URL: url, TEST_DATABASE_URL: testUrl, ...ports.values }, ports.map);
    const ran = await this.runSchemaScripts(dir, env, log, opts.signal);
    return `Database ready via ${how}${ran.length ? `; ran ${ran.join(', ')}` : '; the repo has no migrate/seed scripts'}`;
  }

  /** The application's test database: same server, name = <app db>_test. */
  testUrlFor(url: string): string { const u = new URL(url); u.pathname = `${u.pathname}_test`; return u.toString(); }

  /**
   * Ports in .env.example that would collide with the factory's own server (its API port and 3000) are moved to free ports,
   * and every URL that pointed at the old port follows (e.g. API_PORT=4000 and VITE_API_TARGET=http://localhost:4000).
   */
  async remapPorts(dir: string): Promise<{ values: Record<string, string>; map: Record<string, string> }> {
    const reserved = new Set([String(this.cfg.PORT), '3000', '4000']);
    const map: Record<string, string> = {}; const values: Record<string, string> = {};
    for (const d of this.packageDirs(dir)) {
      for (const line of (this.read(path.join(d, '.env.example')) ?? '').split('\n')) {
        const m = line.match(/^([A-Z0-9_]*PORT)=["']?(\d+)["']?\s*$/);
        if (m && reserved.has(m[2])) { map[m[2]] ??= String(await this.freePort()); values[m[1]] = map[m[2]]; }
      }
    }
    return { values, map };
  }
  private freePort(): Promise<number> {
    return new Promise((resolve, reject) => { const s = require('net').createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); s.on('error', reject); });
  }

  /** Writes .env from .env.example (only where .env is gitignored, so nothing local is ever committed) with our values; URLs follow remapped ports. */
  materializeEnvFiles(dir: string, values: Record<string, string>, portMap: Record<string, string> = {}) {
    for (const d of this.packageDirs(dir)) {
      const ex = path.join(d, '.env.example'); const target = path.join(d, '.env');
      if (!fs.existsSync(ex)) continue;
      if (fs.existsSync(target) && !fs.readFileSync(target, 'utf8').includes('# written by the factory')) continue;   // never overwrite a human's file
      if (!this.gitIgnored(dir, path.relative(dir, target))) continue;
      const seen = new Set<string>();
      let out = fs.readFileSync(ex, 'utf8').split('\n').map((line) => {
        const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
        if (!m) return line;
        seen.add(m[1]);
        if (m[1] in values) return `${m[1]}=${values[m[1]]}`;
        let v = m[2]; for (const [from, to] of Object.entries(portMap)) v = v.replace(new RegExp(`(localhost|127\\.0\\.0\\.1):${from}\\b`, 'g'), `$1:${to}`);
        return `${m[1]}=${v}`;
      }).join('\n');
      if (!seen.has('DATABASE_URL') && values.DATABASE_URL) out = `${out.replace(/\n?$/, '\n')}DATABASE_URL=${values.DATABASE_URL}\n`;
      fs.writeFileSync(target, `# written by the factory\n${out}`);
    }
  }

  /** Copies the .env files already written in the main clone into a worktree (same relative paths), so both see the same database and ports. */
  copyEnvFiles(fromDir: string, toDir: string) {
    for (const d of this.packageDirs(fromDir)) {
      const src = path.join(d, '.env'); const rel = path.relative(fromDir, src);
      if (fs.existsSync(src) && (this.read(src) ?? '').includes('# written by the factory')) { try { fs.mkdirSync(path.dirname(path.join(toDir, rel)), { recursive: true }); fs.copyFileSync(src, path.join(toDir, rel)); } catch { /* best effort */ } }
    }
  }

  private gitIgnored(dir: string, rel: string) {
    try { return require('child_process').spawnSync('git', ['check-ignore', '-q', rel], { cwd: dir }).status === 0; } catch { return false; }
  }

  private async runSchemaScripts(dir: string, env: Env, log: Log, signal?: AbortSignal): Promise<string[]> {
    const dirs = this.packageDirs(dir);
    const find = (names: string[]) => {
      for (const n of names) for (const d of dirs) if (this.readJson(path.join(d, 'package.json'))?.scripts?.[n]) return { d, n };   // root first, then workspaces
      return null;
    };
    const plan = [find(MIGRATE), find(SEED)].filter(Boolean) as Array<{ d: string; n: string }>;
    if (plan[0]?.n === 'db:reset') plan.splice(1);                  // a reset script already migrates (and usually seeds)
    const ran: string[] = [];
    for (const s of plan) {
      await log(`Database: npm run ${s.n}${s.d === dir ? '' : ` (in ${path.relative(dir, s.d)})`}`);
      const r = await execFileSafe('npm', ['run', s.n, '--silent'], { cwd: s.d, env, timeoutMs: 300_000, signal });
      if (signal?.aborted) throw new Error('Cancelled');
      if (r.code !== 0) throw new InterventionRequired(`Database script "${s.n}" failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(-500)}`);
      ran.push(s.n);
    }
    return ran;
  }

  /** Root plus the usual workspace folders (apps/*, packages/*), one level deep. */
  private packageDirs(dir: string): string[] {
    const out = [dir];
    for (const g of ['apps', 'packages', 'services']) {
      try { for (const e of fs.readdirSync(path.join(dir, g), { withFileTypes: true })) if (e.isDirectory() && fs.existsSync(path.join(dir, g, e.name, 'package.json'))) out.push(path.join(dir, g, e.name)); } catch { /* none */ }
    }
    return out;
  }
  private read(f: string) { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } }
  private readJson(f: string) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
}
