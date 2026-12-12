import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../src/app.module';
import { LLM_PROVIDER } from '../../src/llm/llm.service';
import { PrismaService } from '../../src/database/prisma.service';
import { TaskRunner } from '../../src/orchestration/task-runner.service';
import { ApprovalsService } from '../../src/orchestration/approvals.service';
import { RepositoryService } from '../../src/repository-management/repository.service';
import { FactoryLock } from '../../src/orchestration/factory-lock.service';
import { git } from './fixture-repo';
import { ScriptedLlm } from './scripted-llm';
import { CODE_AGENT_RUNNER } from '../../src/agents/code-agent.runner';
import { ScriptedAgent } from './scripted-agent';

export const ORCH_FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'orch-fixture', version: '1.0.0', scripts: { test: 'node test/check.js' } }),
  'src/flag.ts': `export const FLAG = 'init';\n`,
  'src/app.ts': `import { FLAG } from './flag';\nexport function status(): string { return 'flag=' + FLAG; }\n`,
  'test/check.js': `const fs = require('fs');\nconst m = /FLAG = '(\\w+)'/.exec(fs.readFileSync(__dirname + '/../src/flag.ts', 'utf8'));\nif (!m || m[1] !== 'ok') { console.error('FLAG IS ' + (m && m[1])); process.exit(1); }\nconsole.log('ok');\n`,
  '.gitignore': 'node_modules\n',
};

export function makeOrchRepo(name: string, opts: { remote?: boolean; rejectPush?: boolean; files?: Record<string, string> } = { remote: true }) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `orch-${name}-`));
  const dir = path.join(base, name);
  fs.mkdirSync(dir);
  git(dir, 'init', '-b', 'main');
  for (const [p, c] of Object.entries({ ...ORCH_FILES, ...(opts.files ?? {}) })) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), c); }
  git(dir, 'add', '-A'); git(dir, 'commit', '-m', 'initial');
  let remote: string | undefined;
  if (opts.remote !== false) {
    remote = path.join(base, 'remote.git');
    git(base, 'init', '--bare', '-b', 'main', remote);
    git(dir, 'remote', 'add', 'origin', remote); git(dir, 'push', '-u', 'origin', 'main');
    if (opts.rejectPush) { const hook = path.join(remote, 'hooks', 'pre-receive'); fs.writeFileSync(hook, '#!/bin/sh\necho "remote: push rejected by policy" >&2\nexit 1\n'); fs.chmodSync(hook, 0o755); }
  }
  return { dir, remote, base, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

export function installDefaults(llm: ScriptedLlm) {
  llm.handlers['requirements'] = () => ({ functional: ['Set FLAG to ok'], technical: [], acceptanceCriteria: ['FLAG equals ok'], constraints: [], assumptions: [], clarifications: [] });
  llm.handlers['planner'] = () => ({ summary: 'Set the flag to ok', files: [{ path: 'src/flag.ts', action: 'modify', reason: 'holds the flag', symbols: ['FLAG'] }], apiChanges: [], tests: [], sequence: ['edit src/flag.ts'], newDependencies: [] });
  llm.handlers['impact'] = () => ({ riskLevel: 'low', rationale: 'trivial' });
  llm.handlers['tester.acceptance'] = () => ({ criteria: [{ criterion: 'FLAG equals ok', status: 'met', evidence: 'check passed' }] });
  llm.handlers['checklist'] = () => ({ items: [{ title: 'Implement the change', kind: 'backend', literals: [] }] });
  llm.handlers['reviewer'] = () => ({ verdict: 'approve', summary: 'looks fine', issues: [], checks: { requirementCompliance: 'pass' } });
  llm.handlers['publisher.message'] = () => ({ subject: 'feat: set flag to ok', body: 'Sets FLAG to ok.' });
  llm.handlers['coder.*'] = () => ({ summary: 'set flag', edits: [{ path: 'src/flag.ts', action: 'write', content: "export const FLAG = 'ok';\n" }] });
}

export async function makeApp() {
  const llm = new ScriptedLlm(); installDefaults(llm); const agent = new ScriptedAgent();
  const mod = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(LLM_PROVIDER).useValue(llm).overrideProvider(CODE_AGENT_RUNNER).useValue(agent).compile();
  const app = mod.createNestApplication(); await app.init();
  const prisma = app.get(PrismaService), runner = app.get(TaskRunner), approvals = app.get(ApprovalsService), repos = app.get(RepositoryService), lock = app.get(FactoryLock);
  const register = (dir: string, name: string) => repos.register({ name, localPath: dir });
  async function waitFor(taskId: string, pred: (t: any) => boolean, ms = 60_000) {
    const end = Date.now() + ms; let t: any;
    while (Date.now() < end) { t = await prisma.task.findUniqueOrThrow({ where: { id: taskId } }); if (pred(t)) return t; await new Promise((r) => setTimeout(r, 100)); }
    throw new Error(`timeout waiting for task ${taskId}; last status ${t?.status} stage ${t?.currentStage} err ${t?.error}`);
  }
  const terminal = (t: any) => ['COMPLETED', 'FAILED', 'CANCELLED'].includes(t.status);
  const pendingApproval = async (taskId: string) => { const end = Date.now() + 30_000; while (Date.now() < end) { const a = await prisma.approval.findFirst({ where: { taskId, status: 'PENDING' } }); if (a) { await waitFor(taskId, (t) => t.status.startsWith('AWAITING')); return a; } await new Promise((r) => setTimeout(r, 100)); } throw new Error('no pending approval'); };
  const lockFree = async () => { const end = Date.now() + 10_000; while (Date.now() < end) { if (!(await lock.current())?.taskId) return; await new Promise((r) => setTimeout(r, 50)); } throw new Error('lock never released'); };
  const events = (taskId: string) => prisma.taskEvent.findMany({ where: { taskId }, orderBy: { id: 'asc' } });
  return { app, llm, agent, prisma, runner, approvals, repos, lock, register, waitFor, terminal, pendingApproval, events, lockFree, close: async () => { await lockFree().catch(() => undefined); await app.close(); } };
}
