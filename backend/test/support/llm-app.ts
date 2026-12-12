import { Test } from '@nestjs/testing';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/database/prisma.service';
import { TaskRunner } from '../../src/orchestration/task-runner.service';
import { ApprovalsService } from '../../src/orchestration/approvals.service';
import { RepositoryService } from '../../src/repository-management/repository.service';
import { FactoryLock } from '../../src/orchestration/factory-lock.service';
import { startFakeOpenAi, FakeReply } from './fake-openai';

const sys = (b: any) => String(b.messages?.[0]?.content ?? '');
const last = (b: any) => b.messages[b.messages.length - 1];

/** Replies shared by both modes: the reviewer, commit author, acceptance validator, researcher and the semantic indexer. */
export function commonReplies(b: any): FakeReply | null {
  const s = sys(b); const prompt = String(b.messages?.[1]?.content ?? '');
  if (/independent senior code reviewer/.test(s)) return { content: JSON.stringify({ verdict: 'approve', summary: 'ok', issues: [], checks: {}, testAdequacy: 'adequate', testGaps: [] }) };
  if (/delivery planner/.test(s)) return { content: JSON.stringify({ items: [{ title: 'Implement the change', kind: 'backend', literals: [] }] }) };
  if (/commit author/.test(s)) return { content: JSON.stringify({ subject: 'feat: set flag to ok', body: 'Sets FLAG.' }) };
  if (/acceptance validator/.test(s)) return { content: JSON.stringify({ criteria: [{ criterion: 'FLAG equals ok', status: 'met', evidence: 'check passed' }] }) };
  if (/select which files/.test(s)) return { content: JSON.stringify({ files: [{ path: 'src/flag.ts', reason: 'holds the flag' }] }) };
  if (/code-comprehension engine/.test(s)) { const names = JSON.parse(prompt.match(/Describe exactly these symbols \(.*?\): (\[.*\])\./)?.[1] ?? '[]'); return { content: JSON.stringify({ purpose: 'p', responsibilities: [], businessLogic: '', externalInteractions: [], databaseInteractions: [], apiInteractions: [], symbols: names.map((q: string) => ({ qualifiedName: q, responsibilities: 'r', businessLogic: '', sideEffects: [], validationRules: [], relatedSymbols: [] })), relationships: [] }) }; }
  if (/summarise software architecture/.test(s)) return { content: JSON.stringify({ summary: 's', modules: [], conventions: [] }) };
  return null;
}
export { sys, last };

/** The REAL app (real runners, real provider) pointed at a fake OpenAI-protocol server. Nothing is stubbed inside the app. */
export async function makeLlmApp(mode: 'agent' | 'pipeline', router: (b: any, n: number) => FakeReply | Promise<FakeReply>, env: Record<string, string> = {}) {
  const srv = await startFakeOpenAi(async (b, n) => { const r = commonReplies(b); if (r) return r; try { return await router(b, n); } catch (e: any) { return { status: 500, error: `test router: ${e.message}` }; } });
  const saved: Record<string, string | undefined> = {};
  const set = { LLM_PROVIDER: 'openai-compatible', LLM_BASE_URL: srv.url, LLM_MODEL: 'open-model', AGENT_MODE: mode, CLAUDE_CLI_PATH: '/nonexistent/claude', PUBLISH_MODE: 'branch', INSTALL_DEPS: 'false', MAX_CODER_RETRIES: '3', ...env };
  for (const [k, v] of Object.entries(set)) { saved[k] = process.env[k]; process.env[k] = v; }
  const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = mod.createNestApplication(); await app.init();
  const prisma = app.get(PrismaService), runner = app.get(TaskRunner), approvals = app.get(ApprovalsService), repos = app.get(RepositoryService), lock = app.get(FactoryLock);
  async function waitFor(taskId: string, pred: (t: any) => boolean, ms = 120_000) {
    const end = Date.now() + ms; let t: any;
    while (Date.now() < end) { t = await prisma.task.findUniqueOrThrow({ where: { id: taskId } }); if (pred(t)) return t; await new Promise((r) => setTimeout(r, 150)); }
    throw new Error(`timeout waiting for task ${taskId}; last status ${t?.status} stage ${t?.currentStage} err ${t?.error}`);
  }
  const terminal = (t: any) => ['COMPLETED', 'FAILED', 'CANCELLED'].includes(t.status);
  const events = (taskId: string) => prisma.taskEvent.findMany({ where: { taskId }, orderBy: { id: 'asc' } });
  const lockFree = async () => { const end = Date.now() + 10_000; while (Date.now() < end) { if (!(await lock.current())?.taskId) return; await new Promise((r) => setTimeout(r, 50)); } };
  return { srv, app, prisma, runner, approvals, repos, waitFor, terminal, events, register: (dir: string, name: string) => repos.register({ name, localPath: dir }),
    close: async () => { await lockFree(); await app.close(); await srv.close(); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } } };
}
