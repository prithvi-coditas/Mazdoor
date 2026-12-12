import * as fs from 'fs';
import * as path from 'path';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { ChecklistItem, unmetItems } from '../agents/completeness';

export interface AgentLogEntry { at: string; prompt: string; result: string }
const MARK = '<!-- factory:tasks -->';

/**
 * Writes the evidence the judges read from the repository itself: factory-logs/ (events, agent prompts, run summary) and FACTORY.md.
 * Deterministic: built from what was really recorded in the database, no model involved.
 */
@Injectable()
export class DeliveryDocsService {
  constructor(private prisma: PrismaService) {}

  async write(root: string, taskId: string, agentLog: AgentLogEntry[], extra: { systemPrompt?: string; checklist?: ChecklistItem[]; changed?: string[] } = {}) {
    const task = await this.prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    const [events, runs, approvals] = await Promise.all([
      this.prisma.taskEvent.findMany({ where: { taskId }, orderBy: { id: 'asc' } }),
      this.prisma.agentRun.findMany({ where: { taskId }, orderBy: { startedAt: 'asc' } }),
      this.prisma.approval.findMany({ where: { taskId }, orderBy: { createdAt: 'asc' } }),
    ]);
    const dir = path.join(root, 'factory-logs', `task-${task.id.slice(0, 10)}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'events.log'), events.map((e) => `${e.createdAt.toISOString()} [${e.level}] ${e.stage ?? '-'} ${e.type}: ${e.message}`).join('\n') + '\n');
    fs.writeFileSync(path.join(dir, 'agent-prompts.md'), [
      `# Agent prompts and replies — task ${task.id}`, `\n## Requirement\n\n${task.requirement}`,
      extra.systemPrompt ? `\n## System rules given to the agent\n\n${extra.systemPrompt}` : '',
      ...agentLog.map((l, i) => `\n## Turn ${i + 1} (${l.at})\n\n### Prompt\n\n${l.prompt}\n\n### Reply\n\n${l.result}`),
    ].join('\n') + '\n');
    const totals = runs.reduce((a, r) => ({ calls: a.calls + r.llmCalls, tin: a.tin + r.tokensIn, tout: a.tout + r.tokensOut, cost: a.cost + r.costUsd }), { calls: 0, tin: 0, tout: 0, cost: 0 });
    fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({
      taskId: task.id, requirement: task.requirement, baseSha: task.baseSha, branch: task.branch, startedAt: task.startedAt, totals,
      stages: task.stages, approvals: approvals.map((a) => ({ kind: a.kind, reason: a.reason, status: a.status, comment: a.comment, decidedBy: a.decidedBy })),
      runs: runs.map((r) => ({ agent: r.agent, attempt: r.attempt, status: r.status, llmCalls: r.llmCalls, tokensIn: r.tokensIn, tokensOut: r.tokensOut, costUsd: r.costUsd, error: r.error })),
    }, null, 2) + '\n');

    // FACTORY.md: static "how it works" header + one section per task (newest first)
    const testRun = [...runs].reverse().find((r) => r.agent === 'tester');
    const testSummary = (testRun?.output as any)?.summary ?? (testRun ? `tester ${testRun.status}` : 'not run');
    const stuck = events.filter((e) => e.level === 'error' || e.type === 'stage.failed' || e.type === 'stage.awaiting_approval').map((e) => `- ${e.stage ?? 'factory'}: ${e.message.slice(0, 240)}`);
    const section = [
      `### Task ${task.id.slice(0, 10)} — ${task.requirement.split('\n')[0].slice(0, 100)}`, '',
      `- **Requirement:** ${task.requirement.replace(/\n+/g, ' ').slice(0, 600)}`,
      ...(extra.checklist?.length ? [`- **Deliverables the factory derived from the requirement (and verified before testing):**`, ...extra.checklist.map((it) => `  - [${it.kind}] ${it.title}${it.literals.length ? ` (exact texts: ${it.literals.map((l) => `"${l}"`).join(', ')})` : ''}`), `  - Verification at publish time: ${(() => { const missing = unmetItems(extra.checklist!, extra.changed ?? [], (p) => { try { return fs.readFileSync(path.join(root, p), 'utf8'); } catch { return null; } }); return missing.length ? `still missing: ${missing.join(' | ')}` : 'every deliverable has evidence in the change'; })()}`] : []),
      `- **How it was tested:** ${String(testSummary).slice(0, 500)}`,
      `- **Independent review:** ${runs.some((r) => r.agent === 'reviewer' && r.status === 'COMPLETED') ? 'a separate reviewer stage checked the diff before the push' : 'not recorded'}`,
      `- **Cost:** ${totals.calls} model calls, ${totals.tin + totals.tout} tokens${totals.cost ? `, about $${totals.cost.toFixed(2)}` : ''}`,
      `- **Decisions and human input:** ${approvals.length ? '' : 'none'}`, ...approvals.map((a) => `  - ${a.kind}: ${a.reason.slice(0, 200)} → ${a.status.toLowerCase()}${a.comment ? ` ("${a.comment.slice(0, 200)}")` : ''}${a.decidedBy ? ` by ${a.decidedBy}` : ''}`),
      ...events.filter((e) => /^Auto-approved/.test(e.message)).map((e) => `  - factory decision: ${e.message.slice(0, 300)}`),
      `- **Where it got stuck:** ${stuck.length ? '' : 'nowhere'}`, ...stuck.slice(0, 12),
      `- **Full trail:** \`factory-logs/task-${task.id.slice(0, 10)}/\``, '',
    ].join('\n');
    const file = path.join(root, 'FACTORY.md');
    const header = [
      '# FACTORY', '',
      '## How this factory works',
      'A requirement is typed in once. After that, only the factory writes code: it syncs the repository into an isolated git worktree, installs dependencies, prepares the database and proves the existing checks pass (a baseline) before any model is called, then one coding agent explores, edits and runs the project\'s own tests. A deterministic tester re-runs typecheck, lint and tests on the real diff, a separate reviewer stage checks it, publish gates must pass, and only then does the factory commit under its own git identity and push.', '',
      '## How it tests its own work',
      'Baseline checks on the clean commit; the agent\'s own test runs; the factory\'s tester on a fresh database; a real-browser (Chromium) smoke check with screenshots when the frontend changed; an independent review; and gates that refuse to publish on failing tests or unapproved risky changes.', '',
      '## Tasks', MARK, '',
    ].join('\n');
    const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const body = old.includes(MARK) ? old.replace(MARK, `${MARK}\n\n${section}`) : `${old ? `${old.trimEnd()}\n\n---\n\n` : ''}${header.replace(MARK, `${MARK}\n\n${section}`)}`;
    fs.writeFileSync(file, body);
  }
}
