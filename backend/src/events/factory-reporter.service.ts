import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Subscription } from 'rxjs';
import { EventBus, FactoryEvent } from './event-bus.service';
import { STAGES } from '../common/types';
import { AppConfig, CONFIG } from '../config/config';
import { PrismaService } from '../database/prisma.service';

/** Pulls passed/failed test counts out of vitest / jest / node:test output. */
export function parseTestCounts(out: string): { passed: number; failed: number } | null {
  const num = (line: string, word: string) => Number(line.match(new RegExp(`(\\d+) ${word}`))?.[1] ?? 0);
  const v = out.match(/^\s*Tests\s{2,}(.+)$/m);                       // vitest: "Tests  3 failed | 41 passed (44)"
  if (v) return { passed: num(v[1], 'passed'), failed: num(v[1], 'failed') };
  const j = out.match(/^\s*Tests:\s+(.+\d+ total.*)$/m);               // jest: "Tests: 3 failed, 41 passed, 44 total"
  if (j) return { passed: num(j[1], 'passed'), failed: num(j[1], 'failed') };
  const p = out.match(/^# pass (\d+)/m); const f = out.match(/^# fail (\d+)/m);   // node --test
  if (p) return { passed: Number(p[1]), failed: f ? Number(f[1]) : 0 };
  return null;
}

/**
 * A browsable link to a pushed branch, from the repository's remote URL. Credentials embedded in the URL are NEVER carried over.
 * Known hosts get their branch page; unknown hosts get the repository root.
 */
export function repoWebUrl(remote: string | null | undefined, branch?: string | null): string | null {
  if (!remote) return null;
  let host = ''; let repoPath = '';
  const scp = remote.match(/^[\w.-]+@([^:/]+):(.+)$/);                       // git@host:org/repo.git
  if (scp) { host = scp[1]; repoPath = scp[2]; }
  else { try { const u = new URL(remote); host = u.hostname; repoPath = u.pathname; } catch { return null; } }   // https://user:token@host/org/repo.git, ssh://git@host/org/repo.git
  repoPath = repoPath.replace(/^\/+/, '').replace(/\.git$/, '').replace(/\/+$/, '');
  host = host.replace(/^ssh\./, '').replace(/^www\./, '');
  if (!host || !/^[\w.-]+\/[\w./-]+$/.test(repoPath)) return null;
  const base = `https://${host}/${repoPath}`; if (!branch) return base;
  const b = branch.split('/').map(encodeURIComponent).join('/');
  if (host === 'github.com') return `${base}/tree/${b}`;
  if (host === 'bitbucket.org') return `${base}/branch/${b}`;
  if (/gitlab/i.test(host)) return `${base}/-/tree/${b}`;
  return base;
}

type Status = 'working' | 'blocked' | 'waiting_on_human' | 'done';

/**
 * Reports factory progress to the Factory Floor server (Buildathon scoreboard).
 * Disabled unless FACTORY_FLOOR_URL and FACTORY_FLOOR_TOKEN are set. Never throws: reporting must not affect the factory.
 * The heartbeat runs on its own timer, independent of the agent loop.
 */
@Injectable()
export class FactoryReporter implements OnModuleInit, OnModuleDestroy {
  private log = new Logger('FactoryReporter');
  private url = process.env.FACTORY_FLOOR_URL ?? '';
  private token = process.env.FACTORY_FLOOR_TOKEN ?? '';
  private sub?: Subscription;
  private timer?: NodeJS.Timeout;
  private stage: string = STAGES[0];
  private status: Status = 'working';
  private now = 'Idle';
  private interventions = 0;
  private tasksDone = 0;
  private tasksTotal = 0;
  private busy = false;
  private sent: number[] = [];
  private pending: Record<string, unknown>[] = [];
  private links: Record<string, string> = {};
  /** base delay for re-sending the stages / the compulsory done event; tests shorten it */
  retryBaseMs = 5000;

  private since = new Date();
  constructor(private bus: EventBus, @Inject(CONFIG) private cfg: AppConfig, private prisma: PrismaService) {}

  onModuleInit() {
    if (!this.url || !this.token) return;
    this.since = this.sinceMarker();
    this.url = this.url.replace(/\/+$/, '') + (this.url.includes('/v1/events') ? '' : '/v1/events');
    void this.register();
    this.sub = this.bus.stream.subscribe((e) => { try { this.onEvent(e); } catch { /* ignore */ } });
    this.timer = setInterval(() => void this.heartbeat(), 60_000);
    this.timer.unref();
    this.log.log(`Reporting to ${this.url}`);
  }

  private pipelineEvent() { return { type: 'pipeline', stages: [...STAGES], stage: this.stage, status: this.status, now: this.now.slice(0, 200) }; }
  private sleep(ms: number) { return new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref?.(); }); }

  /** Tell the server our stages. Retried with backoff: a lost first message must not leave every later heartbeat rejected. */
  private async register() {
    for (let attempt = 0; attempt < 6; attempt++) {
      if (await this.send(this.pipelineEvent())) return;
      await this.sleep(this.retryBaseMs * 2 ** attempt);
    }
    this.log.warn('Could not register the stages with Factory Floor after several attempts; they will be re-sent when the server asks for them');
  }

  onModuleDestroy() { this.sub?.unsubscribe(); if (this.timer) clearInterval(this.timer); }

  private onEvent(e: FactoryEvent) {
    if (e.stage && (STAGES as readonly string[]).includes(e.stage)) this.stage = e.stage;
    const short = (e.message ?? '').slice(0, 200);
    switch (e.type) {
      case 'task.created': this.tasksTotal++; this.now = short || 'Task queued'; break;
      case 'stage.started': this.status = 'working'; this.now = `Running ${e.stage}`; return void this.heartbeat('stage_change');
      case 'stage.failed': this.status = 'blocked'; this.now = short; return void this.heartbeat('stage_change');
      case 'stage.awaiting_approval':
      case 'approval.requested': this.status = 'waiting_on_human'; this.now = short; return void this.heartbeat('stage_change');
      case 'approval.decided': this.interventions++; this.status = 'working'; this.now = short; return void this.heartbeat('human_intervention');
      case 'task.status': {
        const s = (e.data as { status?: string } | undefined)?.status;
        if (s === 'COMPLETED') { this.tasksDone++; this.status = 'done'; this.busy = false; return void this.rememberRepoLink(e.taskId).then(() => this.extras()).then((x) => this.send({ ...this.snapshot(), ...x, type: 'done', message: short || 'Task completed' })); }
        if (s === 'FAILED' || s === 'CANCELLED') { this.tasksDone++; this.busy = false; this.status = 'blocked'; this.now = short; return void this.heartbeat('stage_change'); }
        if (s === 'RUNNING') { this.status = 'working'; this.busy = true; }
        if (s === 'AWAITING_INTERVENTION') this.status = 'waiting_on_human';
        break;
      }
      case 'log': this.now = short; break;
    }
  }

  /** The repository link for the finished task: its pushed branch on the remote (web URL, no credentials). */
  private async rememberRepoLink(taskId?: string) {
    try {
      const t = await this.prisma.task.findFirst({ where: taskId ? { id: taskId } : { status: 'COMPLETED' }, orderBy: { endedAt: 'desc' }, select: { workBranch: true, branch: true, repo: { select: { remoteUrl: true } } } });
      const url = repoWebUrl(t?.repo?.remoteUrl, t?.workBranch ?? t?.branch); if (url) this.links = { ...this.links, repo: url };
    } catch { /* a missing link must never block the done event */ }
  }

  /** Totals start when reporting first started on this machine (kept across restarts), so they are true running totals. */
  private sinceMarker(): Date {
    const forced = process.env.FACTORY_FLOOR_SINCE ? new Date(process.env.FACTORY_FLOOR_SINCE) : null;
    if (forced && !isNaN(+forced)) return forced;                                            // explicit start of the run
    const f = path.join(this.cfg.workdir, 'factory-floor-since');
    const tokenId = createHash('sha256').update(this.token).digest('hex').slice(0, 12);       // a different team token = a different run: totals start again
    const write = (d: Date) => { try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `${d.toISOString()}\n${tokenId}\n`); } catch { /* ignore */ } };
    try {
      const [iso, id] = fs.readFileSync(f, 'utf8').trim().split('\n'); const d = new Date(iso);
      if (!isNaN(+d)) {
        if (id === tokenId) return d;
        if (id === undefined) { write(d); return d; }                                         // file written before the token was recorded: keep its start
        const now = new Date(); write(now); this.log.log('Usage totals restart: the team token changed since the last run'); return now;
      }
    } catch { /* first start */ }
    const now = new Date(); write(now); return now;
  }

  private model() { return this.cfg.LLM_PROVIDER === 'openai-compatible' ? this.cfg.LLM_MODEL : (this.cfg.AGENT_MODEL || this.cfg.ANTHROPIC_MODEL); }

  /** usage + test counts from what the factory really recorded; never throws. */
  private async extras(): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    try {
      const a = await this.prisma.agentRun.aggregate({ where: { startedAt: { gte: this.since } }, _sum: { tokensIn: true, tokensOut: true, llmCalls: true, costUsd: true } });
      const s = a._sum;
      out.usage = { llm_calls: s.llmCalls ?? 0, by_model: [{ model: this.model() || 'unknown', input_tokens: s.tokensIn ?? 0, output_tokens: s.tokensOut ?? 0, ...(s.costUsd ? { cost_usd: Number(s.costUsd.toFixed(4)) } : {}) }] };
      const t = await this.prisma.agentRun.findFirst({ where: { agent: 'tester', startedAt: { gte: this.since } }, orderBy: { startedAt: 'desc' } });
      const checks = ((t?.output as any)?.checks ?? []) as Array<{ name: string; outputTail?: string }>;
      const counts = parseTestCounts(checks.find((c) => c.name === 'test')?.outputTail ?? '');
      if (counts) out.tests = counts;
    } catch { /* reporting must never fail the factory */ }
    return out;
  }

  private snapshot() {
    return {
      stage: this.stage, status: this.status, now: this.now.slice(0, 200), human_interventions: this.interventions,
      agents_active: this.status === 'working' && this.busy ? 1 : 0,
      progress: { done: this.tasksDone, total: Math.max(this.tasksTotal, this.tasksDone) },
      ...(Object.keys(this.links).length ? { links: this.links } : {}),
    };
  }

  private async heartbeat(type: 'heartbeat' | 'stage_change' | 'human_intervention' = 'heartbeat') {
    return this.send({ ...this.snapshot(), ...(await this.extras()), type });
  }

  /** Respects the 30 messages/minute limit; drops excess extra messages (the next heartbeat carries the full state). Resolves true when the server accepted it. */
  private chain: Promise<unknown> = Promise.resolve();
  private send(event: Record<string, unknown>): Promise<boolean> {
    const attempts = event.type === 'done' ? 4 : 1;           // done is compulsory: it is retried when the network or the server fails
    const run = async () => { for (let a = 0; a < attempts; a++) { const r = await this.post(event); if (r !== 'retry') return r === 'ok'; await this.sleep(this.retryBaseMs * 2 ** a / 2); } return false; };
    const p = this.chain.then(run).catch(() => false);
    this.chain = p;
    return p;
  }

  private async post(event: Record<string, unknown>, afterRegister = false): Promise<'ok' | 'rejected' | 'retry' | 'dropped'> {
    const t = Date.now();
    this.sent = this.sent.filter((x) => t - x < 60_000);
    if (this.sent.length >= 28 && event.type !== 'done' && event.type !== 'pipeline') return 'dropped';
    this.sent.push(t);
    try {
      const res = await fetch(this.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok || res.status === 202) return 'ok';
      const text = (await res.text()).slice(0, 300);
      if (res.status === 400 && /send your stages first/i.test(text) && event.type !== 'pipeline' && !afterRegister) {
        // the server has no stages for us (first message lost, or it forgot them): register again, then repeat this message
        this.log.warn('Factory Floor has no stages for this team yet: registering them and retrying');
        if ((await this.post(this.pipelineEvent(), true)) === 'ok') return this.post(event, true);
        return 'rejected';
      }
      this.log.warn(`Report rejected: HTTP ${res.status} ${text}`);
      return res.status >= 500 || res.status === 429 ? 'retry' : 'rejected';
    } catch (e: any) {
      if (event.type === 'pipeline' || event.type === 'done') this.log.warn(`Could not send a ${event.type} event: ${String(e?.message ?? e).slice(0, 120)}`);
      return 'retry';       // never crash the factory over a report
    }
  }
}
