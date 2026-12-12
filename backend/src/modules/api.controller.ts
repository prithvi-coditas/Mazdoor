import { Body, Controller, Delete, Get, Inject, Param, Post, Query } from '@nestjs/common';
import { AppConfig, CONFIG } from '../config/config';
import { z } from 'zod';
import { PrismaService } from '../database/prisma.service';
import { GitService } from '../git/git.service';
import { RepositoryService } from '../repository-management/repository.service';
import { TaskRunner } from '../orchestration/task-runner.service';
import { ApprovalsService } from '../orchestration/approvals.service';
import { FactoryLock } from '../orchestration/factory-lock.service';
import { ReportService } from '../orchestration/report.service';
import { STAGES, STAGE_LABELS } from '../common/types';
import { LlmService } from '../llm/llm.service';
import { execFileSafe } from '../common/exec';

const RegisterBody = z.object({ name: z.string().max(80).optional(), localPath: z.string().optional(), remoteUrl: z.string().optional(), branch: z.string().max(100).optional() });
const TaskBody = z.object({ requirement: z.string().trim().min(5).max(8000), branch: z.string().trim().regex(/^[\w./-]{1,100}$/).optional() });
const PropagateBody = z.object({ targets: z.array(z.string().trim().regex(/^[\w./-]{1,100}$/)).min(1).max(12) });
const DecisionBody = z.object({ decision: z.enum(['APPROVED', 'REJECTED']), comment: z.string().max(4000).optional() });

@Controller('api')
export class ApiController {
  constructor(private prisma: PrismaService, private repos: RepositoryService, private runner: TaskRunner, private approvals: ApprovalsService, private lock: FactoryLock, private reports: ReportService, private llm: LlmService, private git: GitService, @Inject(CONFIG) private cfg: AppConfig) {}

  @Get('health') health() { return { ok: true, llmProvider: this.llm.providerName, agentMode: this.cfg.AGENT_MODE === 'agent', mode: this.cfg.AGENT_MODE, agentRunner: this.cfg.AGENT_RUNNER === 'llm' || (this.cfg.AGENT_RUNNER === 'auto' && this.cfg.LLM_PROVIDER === 'openai-compatible') ? 'llm' : 'claude-cli', stages: STAGES.map((s) => ({ id: s, label: STAGE_LABELS[s] })) }; }

  /** Opens the OS-native folder chooser on the machine running the backend (local-first app) and returns the absolute path. */
  @Post('system/pick-folder') async pickFolder() {
    const prompt = 'Select the git repository folder';
    const [bin, args] = process.platform === 'darwin' ? ['osascript', ['-e', `POSIX path of (choose folder with prompt "${prompt}")`]] as const
      : process.platform === 'linux' ? ['zenity', ['--file-selection', '--directory', `--title=${prompt}`]] as const : [null, []] as const;
    if (!bin) throw new Error('Folder picker is not supported on this OS; type the path instead');
    const r = await execFileSafe(bin, [...args], { timeoutMs: 5 * 60_000 });
    if (r.code !== 0) { if (/cancel/i.test(r.stderr) || r.code === 1) return { path: null }; throw new Error(`Folder picker failed: ${r.stderr.slice(0, 200)}`); }
    return { path: r.stdout.trim().replace(/\/$/, '') || null };
  }

  // ---- repositories
  @Get('repositories') list() { return this.repos.list(); }
  @Post('repositories') register(@Body() body: unknown) { return this.repos.register(RegisterBody.parse(body)); }
  @Delete('repositories/:id') removeRepo(@Param('id') id: string) { return this.repos.remove(id); }
  @Get('repositories/:id') get(@Param('id') id: string) { return this.repos.get(id); }
  @Get('repositories/:id/branches') async branches(@Param('id') id: string) { const r = await this.prisma.repository.findUniqueOrThrow({ where: { id } }); return { default: r.defaultBranch, branches: (await this.git.remoteBranches(r.localPath)).sort() }; }
  @Get('repositories/:id/context') context(@Param('id') id: string, @Query('branch') branch?: string) { return this.repos.contextSummary(id, branch); }
  @Get('repositories/:id/tasks') tasks(@Param('id') id: string) { return this.prisma.task.findMany({ where: { repoId: id }, orderBy: { createdAt: 'desc' }, take: 50, include: { approvals: { where: { status: 'PENDING' } } } }); }

  // ---- tasks
  @Post('repositories/:id/tasks') async submit(@Param('id') id: string, @Body() body: unknown) { const b = TaskBody.parse(body); return this.runner.submit(id, b.requirement, b.branch); }
  @Get('tasks/:id') async task(@Param('id') id: string) { return this.prisma.task.findUniqueOrThrow({ where: { id }, include: { approvals: { orderBy: { createdAt: 'asc' } }, report: true } }); }
  @Get('tasks/:id/runs') runs(@Param('id') id: string) { return this.prisma.agentRun.findMany({ where: { taskId: id }, orderBy: { startedAt: 'asc' } }); }
  @Post('tasks/:id/propagate') propagate(@Param('id') id: string, @Body() body: unknown) { return this.runner.propagate(id, PropagateBody.parse(body).targets); }
  @Post('tasks/:id/cancel') async cancel(@Param('id') id: string) { await this.runner.cancel(id); return { ok: true }; }
  @Get('tasks/:id/report') async report(@Param('id') id: string) { return (await this.prisma.executionReport.findUnique({ where: { taskId: id } }))?.data ?? null; }

  @Get('repositories/:id/retrievals') retrievals(@Param('id') id: string) { return this.prisma.retrievalRun.findMany({ where: { repoId: id }, orderBy: { createdAt: 'desc' }, take: 20 }); }
  @Get('indexing-jobs/:id/events') jobEvents(@Param('id') id: string) { return this.prisma.indexingEvent.findMany({ where: { jobId: id }, orderBy: { id: 'asc' } }); }

  // ---- approvals
  @Post('approvals/:id/decide') decide(@Param('id') id: string, @Body() body: unknown) { const b = DecisionBody.parse(body); return this.approvals.decide(id, b.decision, b.comment); }

  // ---- factory
  @Get('factory/state') async state() {
    const lock = await this.lock.current();
    const queue = await this.prisma.task.findMany({ where: { status: 'QUEUED' }, orderBy: { createdAt: 'asc' }, select: { id: true, repoId: true, requirement: true, createdAt: true } });
    const holder = lock?.taskId ? await this.prisma.task.findUnique({ where: { id: lock.taskId }, select: { id: true, repoId: true, status: true, currentStage: true, requirement: true } }) : null;
    return { lock: { held: !!lock?.taskId, since: lock?.acquiredAt ?? null }, running: holder, queue };
  }
  @Get('metrics') metrics(@Query('repoId') repoId?: string) { return this.reports.metrics(repoId); }
}
