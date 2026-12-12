import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { GitService } from '../git/git.service';
import { TsExtractor } from '../context-engine/extractor/ts-extractor';
import { AST_LANGUAGES, languageOf } from '../context-engine/scanner/scanner';

/** Builds the per-task report purely from persisted facts (agent runs, git, DB). Nothing is estimated or invented. */
@Injectable()
export class ReportService {
  private extractor = new TsExtractor();
  constructor(private prisma: PrismaService, private git: GitService) {}

  async build(taskId: string, final?: { status: string; error: string | null }) {
    const task = await this.prisma.task.findUniqueOrThrow({ where: { id: taskId }, include: { repo: true, agentRuns: { orderBy: { startedAt: 'asc' } }, approvals: true } });
    const runs = task.agentRuns;
    const last = (agent: string) => [...runs].reverse().find((r) => r.agent === agent && r.output)?.output as any;
    const all = (agent: string) => runs.filter((r) => r.agent === agent);
    const jobs = await this.prisma.indexingJob.findMany({ where: { payload: { path: ['taskId'], equals: taskId } }, orderBy: { createdAt: 'asc' } });
    const js = (k: string) => jobs.reduce((n, j) => n + (Number((j.stats as any)?.[k]) || 0), 0);
    const research = last('researcher'), plan = last('planner'), impact = last('impact'), coder = last('coder'), tester = last('tester'), reviewer = last('reviewer'), publish = last('publisher'), sync = last('context_sync'), repoSync = last('repo_sync');

    let filesChanged: Array<{ status: string; path: string; oldPath?: string }> = []; const symbolsChanged: Array<{ file: string; symbol: string; change: string }> = [];
    if (task.baseSha && task.commitSha) {
      try {
        filesChanged = await this.git.changedFiles(task.repo.localPath, task.baseSha, task.commitSha);
        for (const f of filesChanged) {
          const lang = languageOf(f.path); if (!lang || !AST_LANGUAGES.has(lang)) continue;
          const before = f.status === 'A' ? null : await this.git.showFile(task.repo.localPath, task.baseSha, f.oldPath ?? f.path);
          const after = f.status === 'D' ? null : await this.git.showFile(task.repo.localPath, task.commitSha, f.path);
          try {
            const b = new Map((before ? this.extractor.extract(f.path, before).symbols : []).map((s) => [s.qualifiedName, s.bodyHash]));
            const a = new Map((after ? this.extractor.extract(f.path, after).symbols : []).map((s) => [s.qualifiedName, s.bodyHash]));
            for (const [q, h] of a) { if (!b.has(q)) symbolsChanged.push({ file: f.path, symbol: q, change: 'added' }); else if (b.get(q) !== h) symbolsChanged.push({ file: f.path, symbol: q, change: 'modified' }); }
            for (const q of b.keys()) if (!a.has(q)) symbolsChanged.push({ file: f.path, symbol: q, change: 'removed' });
          } catch { /* unparsable file: file-level change still reported */ }
        }
      } catch { /* commit not reachable from the repo; leave empty rather than guess */ }
    }

    const tokensByAgent: Record<string, { in: number; out: number; calls: number }> = {};
    for (const r of runs) { const t = (tokensByAgent[r.agent] ??= { in: 0, out: 0, calls: 0 }); t.in += r.tokensIn; t.out += r.tokensOut; t.calls += r.llmCalls; }
    const totals = Object.values(tokensByAgent).reduce((a, t) => ({ in: a.in + t.in, out: a.out + t.out, calls: a.calls + t.calls }), { in: 0, out: 0, calls: 0 });
    const ctxPkg = research?.package;
    // indexing jobs run in the worker, outside any agent's usage scope: add them explicitly so cost is never under-reported
    if (jobs.length) tokensByAgent['indexing'] = { in: js('tokensIn'), out: js('tokensOut'), calls: js('llmCalls') };
    totals.in += js('tokensIn'); totals.out += js('tokensOut'); totals.calls += js('llmCalls');
    const contextLlm = ['researcher', 'context_sync', 'repo_sync'].reduce((n, a) => n + (tokensByAgent[a]?.calls ?? 0), 0) + js('llmCalls');
    const stages = task.stages as Record<string, any>;
    const durationMs = task.startedAt ? (task.endedAt ?? new Date()).getTime() - task.startedAt.getTime() : null;
    const status = final?.status ?? task.status; const taskError = final ? final.error : task.error;
    const risks = [...(impact?.regressionAreas ?? []).map((x: string) => `Regression area: ${x}`), ...(impact?.securityImplications ?? []).map((x: string) => `Security: ${x}`),
      ...(reviewer?.issues ?? []).filter((i: any) => i.severity === 'minor').map((i: any) => `Reviewer (minor): ${i.description}`),
      ...(tester?.acceptance ?? []).filter((a: any) => a.status === 'unverified').map((a: any) => `Acceptance criterion not verified: ${a.criterion}`),
      ...(tester?.status === 'NOT_RUN' ? ['No automated checks were executed'] : []),
      ...(publish && !publish.pushed ? [`Not pushed: ${publish.message}`] : []), ...(sync?.status === 'FAILED' ? ['Context synchronisation failed; index will be reconciled at the next repository sync'] : []),
      ...(taskError ? [`Task error: ${taskError}`] : [])];

    const report = {
      taskId: task.id, status, userRequirement: task.requirement,
      repository: { id: task.repo.id, name: task.repo.name, baseCommitSha: task.baseSha, branch: task.targetBranch ?? task.repo.defaultBranch },
      gitCommitSha: task.commitSha, filesChanged, symbolsChanged,
      implementationSummary: [plan?.summary, coder?.summary].filter(Boolean).join(' — ') || null,
      tests: tester ? { status: tester.status, executed: tester.executed, passed: tester.passedCount, failed: tester.failedCount, checks: tester.checks.map((c: any) => ({ command: c.command, status: c.status, exitCode: c.exitCode, durationMs: c.durationMs, reason: c.reason })), acceptance: tester.acceptance, summary: tester.summary } : null,
      reviewer: reviewer ? { verdict: reviewer.verdict, approved: reviewer.approved, issueCounts: { blocker: reviewer.issues.filter((i: any) => i.severity === 'blocker').length, major: reviewer.issues.filter((i: any) => i.severity === 'major').length, minor: reviewer.issues.filter((i: any) => i.severity === 'minor').length }, summary: reviewer.summary } : null,
      coderRetries: task.retryCount, coderAttempts: all('coder').length,
      context: {
        initialIndexing: research?.bootstrap ?? null,
        hashesChecked: ctxPkg?.freshness?.hashesChecked ?? 0, filesInScope: ctxPkg?.files?.length ?? 0,
        reusedFiles: ctxPkg?.freshness?.reused?.length ?? 0, regeneratedFiles: (ctxPkg?.freshness?.regenerated?.length ?? 0), createdFiles: ctxPkg?.freshness?.created?.length ?? 0,
        reuseRatio: ctxPkg?.files?.length ? +((ctxPkg.freshness.reused.length) / ctxPkg.files.length).toFixed(3) : null,
        freshness: ctxPkg?.freshness?.status ?? null, selectionMethod: ctxPkg?.selection?.method ?? null,
        externalChangesDetected: repoSync?.externalChanges ?? 0,
        postPublishSync: sync ? { status: sync.status, mode: sync.mode, filesChanged: sync.filesChanged, regenerated: sync.regenerated?.length ?? 0, reused: sync.reused?.length ?? 0, change: sync.change, attempts: sync.attempts } : null,
        contextLlmCalls: contextLlm,
        chunks: { selected: ctxPkg?.chunks?.length ?? 0, direct: ctxPkg?.chunks?.filter((c: any) => c.class === 'direct').length ?? 0, indirect: ctxPkg?.chunks?.filter((c: any) => c.class === 'indirect').length ?? 0, informational: ctxPkg?.chunks?.filter((c: any) => c.class === 'informational').length ?? 0 },
        indexing: { jobs: jobs.length, llmCalls: js('llmCalls'), embeddingsComputed: js('embeddingsComputed'), embeddingsReused: js('embeddingsReused'), chunksAdded: js('chunksAdded'), chunksModified: js('chunksModified'), chunksUnchanged: js('chunksUnchanged'), chunksDeleted: js('chunksDeleted'), chunksRenamed: js('chunksRenamed'), msTotal: js('ms') },
        retrieval: ctxPkg?.retrieval ? { ms: ctxPkg.retrieval.ms, vectorHits: ctxPkg.retrieval.vectorHits, estimatedTokens: ctxPkg.retrieval.estimatedTokens, indexedChunksBefore: ctxPkg.retrieval.indexedChunksBefore, inventoryFiles: ctxPkg.retrieval.inventoryFiles } : null,
        plannerTokens: all('planner').reduce((n, r) => n + r.tokensIn + r.tokensOut, 0),
      },
      agent: (() => { const rs = all('coder').filter((r) => (r.output as any)?.turns); return rs.length ? { runs: rs.length, turns: rs.reduce((n, r) => n + ((r.output as any).turns ?? 0), 0), costUsd: +rs.reduce((n, r) => n + ((r.output as any).costUsd ?? 0), 0).toFixed(4) } : null; })(),
      tokenUsage: { costUsd: +runs.reduce((n, r) => n + r.costUsd, 0).toFixed(4), available: totals.in + totals.out > 0, inputTokens: totals.in, outputTokens: totals.out, llmCalls: totals.calls, byAgent: tokensByAgent },
      durationMs, stageDurationsMs: Object.fromEntries(Object.entries(stages).filter(([, s]) => s.startedAt && s.endedAt).map(([k, s]) => [k, new Date(s.endedAt).getTime() - new Date(s.startedAt).getTime()])),
      publishing: publish ? { status: publish.status, pushed: publish.pushed, integrated: publish.integrated, message: publish.message } : { status: 'NOT_PUBLISHED' },
      approvals: task.approvals.map((a) => ({ kind: a.kind, status: a.status, reason: a.reason })),
      remainingRisks: risks,
    };
    await this.prisma.executionReport.upsert({ where: { taskId }, create: { taskId, repoId: task.repoId, data: report as any }, update: { data: report as any } });
    return report;
  }

  /** Cross-task metrics: do later tasks need less repository analysis than earlier ones? Computed from stored reports only. */
  async metrics(repoId?: string) {
    const reports = await this.prisma.executionReport.findMany({ where: repoId ? { repoId } : {}, orderBy: { createdAt: 'asc' }, include: { task: { select: { createdAt: true, repo: { select: { name: true } } } } } });
    const rows = reports.map((r, i) => { const d = r.data as any; return { n: i + 1, taskId: r.taskId, repo: r.task.repo.name, at: r.task.createdAt, status: d.status, durationMs: d.durationMs, filesInScope: d.context.filesInScope, reusedFiles: d.context.reusedFiles, regeneratedFiles: d.context.regeneratedFiles + d.context.createdFiles, reuseRatio: d.context.reuseRatio, contextLlmCalls: d.context.contextLlmCalls, embeddingsComputed: d.context.indexing?.embeddingsComputed ?? 0, embeddingsReused: d.context.indexing?.embeddingsReused ?? 0, selectedChunks: d.context.chunks?.selected ?? 0, retrievalMs: d.context.retrieval?.ms ?? null, plannerTokens: d.context.plannerTokens ?? 0, totalLlmCalls: d.tokenUsage.llmCalls, tokens: d.tokenUsage.inputTokens + d.tokenUsage.outputTokens, tokensAvailable: d.tokenUsage.available, coderRetries: d.coderRetries, initialIndexing: !!d.context.initialIndexing }; });
    const sum = (k: keyof (typeof rows)[number]) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
    return { tasks: rows, totals: { embeddingsComputed: sum('embeddingsComputed'), embeddingsReused: sum('embeddingsReused'), tasks: rows.length, completed: rows.filter((r) => r.status === 'COMPLETED').length, contextLlmCalls: sum('contextLlmCalls'), totalLlmCalls: sum('totalLlmCalls'), tokens: sum('tokens'), filesReused: sum('reusedFiles'), filesRegenerated: sum('regeneratedFiles'), coderRetries: sum('coderRetries') },
      note: 'Computed only from persisted execution reports. Token counts are included only where the LLM provider reported usage.' };
  }
}
