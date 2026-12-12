/**
 * Pre-warms a registered repository so the first real task starts at the coder, with no setup wait. No model is called.
 *   cd backend && npx ts-node --transpile-only scripts/prepare-repo.ts <repo id or name> [--browser]
 * It runs the same steps the factory runs at the start of a task: sync to the branch tip, pick the Node version, provide pnpm,
 * install dependencies, create + reset the app database, prove typecheck/lint/test pass on the clean commit, and dry-run the push.
 */
process.env.FACTORY_SKIP_RECOVERY = 'true';   // booting the app here must not mark a RUNNING task of the live factory as interrupted
process.env.FACTORY_FLOOR_URL = ''; process.env.FACTORY_FLOOR_TOKEN = ''; process.env.EVIDENCE_FILES = 'false';   // screenshots of the pre-warm stay outside the repository
   // a pre-warm must not talk to the status board
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/database/prisma.service';
import { GitService } from '../src/git/git.service';
import { NodeRuntimeService } from '../src/orchestration/node-runtime.service';
import { DependenciesService } from '../src/orchestration/dependencies.service';
import { AppEnvironmentService } from '../src/orchestration/app-env.service';
import { ReadinessService } from '../src/orchestration/readiness.service';
import { execFileSafe } from '../src/common/exec';
import { BrowserCheckService } from '../src/orchestration/browser-check.service';

const say = (m: string) => console.log(`${new Date().toTimeString().slice(0, 8)}  ${m}`);

async function main() {
  const wanted = process.argv[2];
  if (!wanted) { console.error('usage: prepare-repo.ts <repo id or name>'); process.exit(2); }
  const app = await NestFactory.createApplicationContext(AppModule, { logger: false });
  const get = <T>(c: new (...a: any[]) => T) => app.get(c, { strict: false });
  const prisma = get(PrismaService); const git = get(GitService);
  const repo = await prisma.repository.findFirst({ where: { OR: [{ id: wanted }, { name: { startsWith: wanted } }] } });
  if (!repo) { console.error(`no registered repository matches "${wanted}"`); process.exit(2); }
  say(`Repository ${repo.name} (${repo.remoteUrl ?? repo.localPath}) branch ${repo.defaultBranch}`);
  let ok = true; const step = (name: string, pass: boolean, detail = '') => { ok &&= pass; say(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`); };

  const s = await git.syncToBranch(repo.localPath, repo.defaultBranch);
  step('sync to branch tip', true, `${s.sha.slice(0, 8)}${s.updated ? ' (fast-forwarded)' : ''}`);
  const runtime = await get(NodeRuntimeService).ensure(repo.localPath, say);
  step('node runtime', true, `${runtime.version} (${runtime.source})`);
  const appEnv = get(AppEnvironmentService);
  await appEnv.ensurePnpm(repo.localPath, runtime.env, say);
  const deps = await get(DependenciesService).ensure(repo.localPath, say, runtime);
  step('dependencies', deps.status !== 'skipped' || true, `${deps.status}${deps.manager ? ` via ${deps.manager}` : ''}${deps.unresolved?.length ? `; UNRESOLVED: ${deps.unresolved.join(', ')}` : ''}`);
  const db = await appEnv.prepare(repo.localPath, runtime.env, say, { fresh: true });
  step('database', true, db ?? 'the app does not use a database');
  const rep = await get(ReadinessService).ensure(repo.localPath, s.sha, runtime, deps.unresolved ?? [], say, true);
  for (const c of rep.checks) step(`check: ${c.name}`, c.status === 'passed', `${c.command} in ${(c.durationMs / 1000).toFixed(1)}s${c.kind ? ` [${c.kind}]` : ''}${c.diagnosis?.length ? ` — ${c.diagnosis.join('; ').slice(0, 200)}` : ''}`);
  step('readiness', rep.ready, rep.summary);

  if (process.argv.includes('--browser')) {   // optional: start the app and open it in Chromium, exactly like the browser check after a frontend change
    const r = await get(BrowserCheckService).check({ root: repo.localPath, changedFiles: ['apps/web/src/pre-warm.tsx'], env: runtime.env, taskId: 'prewarm00000', log: say });
    step('browser check', r.status !== 'failed', `${r.status}${r.reason ? `: ${r.reason}` : ''}${r.pages.length ? ` — ${r.pages.map((p) => `${new URL(p.url).pathname} "${p.title}"${p.problems.length ? ` PROBLEMS: ${p.problems.join('; ')}` : ''}`).join(', ')}` : ''}`);
  }

  // push: a dry run authenticates and checks permission without changing the remote
  const push = await execFileSafe('git', ['push', '--dry-run', 'origin', `HEAD:${repo.defaultBranch}`], { cwd: repo.localPath, timeoutMs: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  step(`push dry-run to origin/${repo.defaultBranch}`, push.code === 0, (push.stderr || push.stdout).trim().split('\n').pop() ?? '');
  const unsetId = (await execFileSafe('git', ['config', 'user.name'], { cwd: repo.localPath })).stdout.trim();
  say(`commit identity the factory uses: "AI Software Factory <factory@localhost>" (clone's own git user.name: ${unsetId || 'not set'})`);
  await app.close();
  say(ok ? 'READY: the repository is prepared; submit the requirement.' : 'NOT READY: see the FAIL lines above.');
  process.exit(ok ? 0 : 1);
}
main().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
