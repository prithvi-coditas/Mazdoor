'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { STAGES, type AgentRun, type Approval, type FEvent, type Task } from '@/lib/types';
import { ImpactCard, PlanCard, PublishCard, RequirementsCard, ResearchCard, ReviewCard, SyncCard, TesterCard } from './AgentOutputs';
import { Card, Mono, Pill, cx, fmtMs, short } from './ui';

const label = (id?: string | null) => STAGES.find((s) => s.id === id)?.label ?? id ?? 'Coordinator';
const lastRun = (runs: AgentRun[], agent: string) => [...runs].reverse().find((r) => r.agent === agent && r.output);
const all = (runs: AgentRun[], agent: string) => runs.filter((r) => r.agent === agent && r.output);
const cut = (t: string, n = 120) => (t.length > n ? t.slice(0, n - 1) + '…' : t);

/** One-line, human-readable result of a stage, derived from real persisted output. */
function summarize(stage: string, runs: AgentRun[]): string {
  const r = lastRun(runs, stage); const o = r?.output; if (!o) return '';
  switch (stage) {
    case 'repo_sync': return `Synced to ${short(o.sha, 8)}${o.node ? ` · Node ${o.node}` : ''}${o.deps ? ` · dependencies ${String(o.deps.status).replace('_', ' ')}${o.deps.status === 'installed' ? ` (${o.deps.manager})` : ''}` : ''}${o.readiness ? ` · ${o.readiness.ready ? 'ready' : 'NOT ready'}: ${o.readiness.summary}${o.readiness.cached ? ' (cached)' : ''}` : ''}${o.externalChanges > 0 ? ` · ${o.externalChanges} change(s) made outside the factory` : ''}`;
    case 'researcher': { if (o.mode === 'light') return `${o.hints.length} likely starting point(s) · no model call${o.bootstrap ? ` · inventory built (${o.bootstrap.files} files)` : ''}`; const p = o.package; if (!p) return ''; const c = p.chunks ?? []; return `${c.length || p.files?.length} chunks (~${p.retrieval?.estimatedTokens ?? '?'} tokens) · ${p.freshness.reused.length} files reused · ${p.freshness.created.length + p.freshness.regenerated.length} indexed now`; }
    case 'requirements': return `${o.functional?.length ?? 0} requirements · ${o.acceptanceCriteria?.length ?? 0} acceptance criteria${o.assumptions?.length ? ` · ${o.assumptions.length} assumption(s)` : ''}`;
    case 'planner': return `${cut(o.summary ?? '', 90)} · ${o.files?.length ?? 0} file(s)`;
    case 'impact': return `${o.riskLevel} risk${o.approvalRequired ? ' · approval required' : ' · no approval needed'}`;
    case 'coder': if (o.turns) return `Agent · ${o.turns} turns · $${(o.costUsd ?? 0).toFixed(2)} · edited ${o.changedFiles?.length ?? 0} file(s): ${cut((o.changedFiles ?? []).join(', '), 70)}`; if (String(o.summary).startsWith('Cherry-picked')) return o.summary; return `Edited ${o.changedFiles?.length ?? 0} file(s): ${cut((o.changedFiles ?? []).join(', '), 80)}`;
    case 'tester': return o.status === 'BLOCKED' ? `Blocked by the environment · ${(o.blockedReasons ?? [])[0] ?? ''}` : `${String(o.status).replace('_', ' ')} · ${o.passedCount}/${o.executed} checks${o.preexistingFailures?.length ? ` · ${o.preexistingFailures.length} already failing before this change` : ''}`;
    case 'reviewer': return `${o.approved ? 'Approved' : 'Rejected'}${o.issues?.length ? ` · ${o.issues.length} comment(s)` : ''}`;
    case 'publisher': return `${String(o.status).replace(/_/g, ' ').toLowerCase()} · ${short(o.commitSha, 8)}`;
    case 'context_sync': return o.chunks ? `chunks +${o.chunks.added} ~${o.chunks.modified} −${o.chunks.deleted} · embeddings ${o.embeddings.reused} reused / ${o.embeddings.computed} new` : String(o.status).toLowerCase();
    default: return '';
  }
}

function Detail({ stage, runs }: { stage: string; runs: AgentRun[] }) {
  const r = lastRun(runs, stage); if (!r) return null;
  if (stage === 'researcher') return r.output?.mode === 'light' ? <Card title="Starting points (no model call)"><div className="space-y-1 text-xs">{r.output.hints.map((h: any) => <div key={h.path}><Mono>{h.path}</Mono> <span className="text-muted">{h.why.join(' · ')}</span></div>)}{!r.output.hints.length && <span className="text-muted">none</span>}</div></Card> : <ResearchCard run={r} />;
  if (stage === 'requirements') return <RequirementsCard run={r} />;
  if (stage === 'planner') return <PlanCard run={r} />;
  if (stage === 'impact') return <ImpactCard run={r} />;
  if (stage === 'tester') return <>{all(runs, 'tester').map((x) => <TesterCard key={x.id} run={x} />)}</>;
  if (stage === 'reviewer') return <>{all(runs, 'reviewer').map((x) => <ReviewCard key={x.id} run={x} />)}</>;
  if (stage === 'publisher') return <PublishCard run={r} />;
  if (stage === 'context_sync') return <SyncCard run={r} />;
  if (stage === 'coder') return <Card title={all(runs, 'coder')[0]?.output?.turns ? 'Coding agent' : 'Coder'}><div className="space-y-1 text-xs">{all(runs, 'coder').map((x) => <div key={x.id}><Pill>attempt {x.attempt}</Pill>{x.output.turns ? <> <Pill tone="blue">{x.output.turns} turns</Pill> <Pill>${(x.output.costUsd ?? 0).toFixed(3)}</Pill>{x.output.denials?.length > 0 && <> <Pill tone="amber">{x.output.denials.length} command(s) refused</Pill></>}</> : null} {x.output.summary}<div className="mt-0.5">{x.output.changedFiles.map((f: string) => <Mono key={f}>{f}</Mono>)}</div></div>)}</div></Card>;
  return null;
}

function Spinner() { return <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-accent border-t-transparent" />; }

function StepRow({ stage, status, message, runs, live, retry, durMs }: { stage: string; status: string; message?: string; runs: AgentRun[]; live?: string; retry: number; durMs: number | null }) {
  const [open, setOpen] = useState(false);
  const summary = summarize(stage, runs); const hasDetail = !!lastRun(runs, stage) && stage !== 'repo_sync';
  const icon = status === 'RUNNING' ? <Spinner /> : status === 'COMPLETED' ? <span className="text-emerald-400">✓</span> : status === 'FAILED' ? <span className="text-rose-400">✗</span> : status === 'AWAITING_APPROVAL' ? <span className="text-amber-400">●</span> : <span className="text-muted">·</span>;
  return (
    <div>
      <button disabled={!hasDetail} onClick={() => setOpen(!open)} className={cx('flex w-full items-start gap-2 rounded px-2 py-1 text-left text-sm', hasDetail && 'hover:bg-raised')}>
        <span className="mt-0.5 w-4 shrink-0 text-center">{icon}</span>
        <span className="w-36 shrink-0 font-medium">{label(stage)}</span>
        <span className={cx('min-w-0 flex-1 break-words', status === 'FAILED' ? 'text-rose-300' : status === 'RUNNING' || status === 'AWAITING_APPROVAL' ? 'text-muted' : 'text-zinc-300')}>
          {status === 'RUNNING' || status === 'AWAITING_APPROVAL' ? (live || message || 'working…') : status === 'FAILED' ? cut(message || summary, 160) : summary}
          {retry > 1 && <span className="ml-2 text-amber-300">attempt {retry}</span>}
        </span>
        {durMs != null && <span className="shrink-0 text-[11px] text-muted">{fmtMs(durMs)}</span>}
        {hasDetail && <span className="shrink-0 text-muted">{open ? '▾' : '▸'}</span>}
      </button>
      {open && <div className="ml-6 mt-1 space-y-2 pb-2">{<Detail stage={stage} runs={runs} />}</div>}
    </div>
  );
}

export function TaskThread({ task, events, runs, onChanged }: { task: Task; events: FEvent[]; runs: AgentRun[]; onChanged: () => void }) {
  const [showLog, setShowLog] = useState(false);
  const pending = (task.approvals ?? []).filter((a) => a.status === 'PENDING');
  const active = ['QUEUED', 'RUNNING', 'AWAITING_APPROVAL', 'AWAITING_INTERVENTION'].includes(task.status);
  const lastLog = (stage: string) => [...events].reverse().find((e) => e.stage === stage && e.type === 'log')?.message;
  const started = STAGES.filter((s) => !['PENDING', 'SKIPPED'].includes(task.stages?.[s.id]?.status ?? 'PENDING'));
  const logEvents = events.filter((e) => e.type === 'log' || e.type === 'stage.failed' || e.type === 'task.status' || e.type === 'approval.decided' || e.type === 'stage.started');
  return (
    <div className="space-y-2">
      <div className="flex justify-end"><div className="max-w-[85%] rounded-2xl rounded-br-sm bg-accent/20 px-4 py-2.5 text-sm"><div className="mb-1 flex items-center gap-2 text-[11px] text-muted"><span>You</span><span className="font-mono">{task.id.slice(-8)}</span></div>{task.requirement}</div></div>

      {task.status === 'QUEUED' && <div className="px-2 text-sm text-muted">Queued — the factory runs one task at a time and will start this when the lock is free.</div>}

      <div className="rounded-lg border border-line bg-panel py-1">
        {started.map((s) => {
          const st = task.stages[s.id]; const n = all(runs, s.id).length;
          const dur = st.startedAt && st.endedAt ? new Date(st.endedAt).getTime() - new Date(st.startedAt).getTime() : null;
          return <StepRow key={s.id} stage={s.id} status={st.status} message={st.message} runs={runs} live={lastLog(s.id)} retry={['coder', 'tester', 'reviewer'].includes(s.id) ? n : 0} durMs={dur} />;
        })}
        {!started.length && !active && <div className="px-3 py-2 text-sm text-muted">Nothing ran.</div>}
      </div>

      {pending.map((a) => <ApprovalCard key={a.id} a={a} onDone={onChanged} />)}

      {!active && <Result task={task} onChanged={onChanged} />}
      <button onClick={() => setShowLog(!showLog)} className="px-2 text-[11px] text-muted hover:text-zinc-300">{showLog ? 'hide' : 'show'} raw log ({logEvents.length})</button>
      {showLog && <EventLog events={logEvents} />}
    </div>
  );
}

function Result({ task, onChanged }: { task: Task; onChanged: () => void }) {
  const [open, setOpen] = useState(false); const [sync, setSync] = useState(false);
  const r = task.report?.data;
  const ok = task.status === 'COMPLETED';
  const files = r?.filesChanged?.length ?? 0;
  return (
    <div className={cx('rounded-lg border px-3 py-2 text-sm', ok ? 'border-emerald-500/30 bg-emerald-500/5' : 'border-rose-500/40 bg-rose-500/5')}>
      <div className="flex items-start gap-2"><span className={ok ? 'text-emerald-400' : 'text-rose-400'}>{ok ? '✓' : '✗'}</span>
        <div className="min-w-0 flex-1">{ok ? <>Done — committed <Mono>{short(task.commitSha, 8)}</Mono> · {files} file(s) changed{r?.tests ? ` · tests ${String(r.tests.status).toLowerCase().replace('_', ' ')}` : ''}{r?.publishing?.pushed && task.workBranch ? <> · pushed branch <Mono>{task.workBranch}</Mono></> : ''}</> : <>{task.status === 'CANCELLED' ? 'Cancelled' : 'Failed'}: {cut(task.error ?? '', 240)}{task.commitSha && <> · commit <Mono>{short(task.commitSha, 8)}</Mono> kept locally</>}</>}</div>
        {ok && task.kind !== 'propagate' && task.commitSha && task.workBranch && <button onClick={() => setSync(true)} className="shrink-0 rounded bg-accent/20 px-2 py-0.5 text-xs text-accent hover:bg-accent/30">Apply to other branches…</button>}
        {r && <button onClick={() => setOpen(!open)} className="shrink-0 text-xs text-muted hover:text-zinc-200">{open ? 'hide report' : 'full report'}</button>}</div>
      {open && r && <div className="mt-2"><ReportCard r={r} /></div>}
      {sync && <SyncModal task={task} onClose={() => setSync(false)} onDone={() => { setSync(false); onChanged(); }} />}
    </div>
  );
}

function EventLog({ events }: { events: FEvent[] }) {
  const [open, setOpen] = useState(true);
  if (!events.length) return null;
  return (
    <div className="rounded-lg border border-line bg-panel">
      <button onClick={() => setOpen(!open)} className="flex w-full items-center justify-between px-3 py-2 text-xs font-semibold uppercase tracking-wide text-muted"><span>Execution log · {events.length} events</span><span>{open ? '▾' : '▸'}</span></button>
      {open && <div className="max-h-72 space-y-0.5 overflow-y-auto border-t border-line px-3 py-2 font-mono text-[11.5px]">
        {events.map((e, i) => (<div key={e.id ?? i} className={cx('flex gap-2', e.level === 'error' || e.type === 'stage.failed' ? 'text-rose-300' : e.level === 'warn' ? 'text-amber-300' : e.type === 'stage.started' ? 'text-accent' : 'text-zinc-300')}>
          <span className="w-24 shrink-0 truncate text-muted">{label(e.stage)}</span><span className="min-w-0 break-words">{e.type === 'stage.started' ? `▶ ${label(e.stage)} started` : e.message}</span></div>))}
      </div>}
    </div>
  );
}

function ApprovalCard({ a, onDone }: { a: Approval; onDone: () => void }) {
  const [comment, setComment] = useState(''); const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  const decide = async (d: 'APPROVED' | 'REJECTED', override?: string) => { setBusy(true); setErr(''); try { await api.decide(a.id, d, override ?? (comment || undefined)); onDone(); } catch (e: any) { setErr(e.message); } finally { setBusy(false); } };
  const titles: Record<string, string> = { risk: 'Approval required — risky change', intervention: 'Human intervention required', clarification: 'Clarification needed', no_tests: 'No automated checks ran', env_blocked: 'Repository not ready: commands cannot run' };
  const ok: Record<string, string> = { risk: 'Approve & continue', intervention: 'Resolved — retry', clarification: 'Send answer', no_tests: 'Publish anyway', env_blocked: 'Retry checks (I fixed it)' };
  return (
    <Card title={titles[a.kind] ?? 'Approval'} tone="amber" right={<Pill tone="amber">waiting on you</Pill>}>
      {a.kind === 'clarification' && a.details?.questions ? <div className="mb-2 space-y-2">{a.details.questions.map((q: any, i: number) => <div key={i}><div className="text-sm font-medium">{q.question}</div>{q.options?.length > 0 && <div className="mt-1 flex flex-wrap gap-1.5">{q.options.map((o: string) => <button key={o} type="button" onClick={() => setComment(o)} className={cx('rounded-full border px-2.5 py-0.5 text-xs', comment === o ? 'border-amber-400 bg-amber-400/20 text-amber-200' : 'border-line text-muted hover:border-amber-400')}>{o}</button>)}</div>}</div>)}</div> : <div className="mb-2 text-sm">{a.reason}</div>}
      {a.details?.dirty && <pre className="mb-2 max-h-32 overflow-auto rounded bg-raised p-2 font-mono text-[11px]">{a.details.dirty.join('\n')}</pre>}
      {a.kind === 'env_blocked' && a.details?.checks && <div className="mb-2 space-y-1">{a.details.checks.map((c: any, i: number) => <div key={i} className="rounded bg-raised p-2 text-xs"><div className="font-mono">{c.command}</div><div className="text-amber-200">{(c.diagnosis ?? []).join(' · ')}</div><pre className="mt-1 max-h-28 overflow-auto font-mono text-[11px] text-zinc-400">{c.output}</pre></div>)}<div className="text-xs text-muted">This is not something the Coder can fix. Fix the environment (dependencies, Node version, credentials, lint config) then choose Retry, or publish without validation.</div></div>}
      {a.details?.lastFailure && <pre className="mb-2 max-h-40 overflow-auto rounded bg-raised p-2 font-mono text-[11px]">{a.details.lastFailure}</pre>}
      <textarea value={comment} onChange={(e) => setComment(e.target.value)} placeholder={a.kind === 'clarification' ? 'Your answer…' : 'Optional comment / guidance…'} rows={2} className="mb-2 w-full rounded-md border border-line bg-bg px-3 py-2 text-xs outline-none focus:border-amber-400" />
      {err && <div className="mb-2 text-xs text-rose-300">{err}</div>}
      <div className="flex gap-2"><button disabled={busy} onClick={() => decide('APPROVED')} className="rounded-md bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-black disabled:opacity-50">{ok[a.kind] ?? 'Approve'}</button>{a.kind === 'env_blocked' && <button disabled={busy} onClick={() => decide('APPROVED', 'publish anyway')} className="rounded-md bg-amber-500/20 px-3 py-1.5 text-xs font-semibold text-amber-200 disabled:opacity-50">Continue without validation</button>}<button disabled={busy} onClick={() => decide('REJECTED')} className="rounded-md bg-rose-500/20 px-3 py-1.5 text-xs font-semibold text-rose-300 disabled:opacity-50">Reject / stop task</button></div>
    </Card>
  );
}

function ReportCard({ r }: { r: any }) {
  const ctx = r.context; const tok = r.tokenUsage;
  const stat = (k: string, v: any, sub?: string) => <div className="rounded-md bg-raised px-3 py-2"><div className="text-[10px] uppercase tracking-wide text-muted">{k}</div><div className="text-base font-semibold">{v}</div>{sub && <div className="text-[10px] text-muted">{sub}</div>}</div>;
  return (
    <Card title="Execution report" tone={r.status === 'COMPLETED' ? 'green' : 'red'} right={<Pill tone={r.status === 'COMPLETED' ? 'green' : 'red'}>{r.status}</Pill>}>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        {stat('Duration', fmtMs(r.durationMs))}{stat('Commit', short(r.gitCommitSha, 8), r.publishing?.status)}{stat('Coder retries', r.coderRetries, `${r.coderAttempts} attempt(s)`)}
        {stat('Tests', r.tests ? `${r.tests.passed}/${r.tests.executed} checks` : '—', r.tests?.status)}
        {stat('Files reused', ctx.reusedFiles, `of ${ctx.filesInScope} in scope · valid chunks`)}{stat('Indexed on demand', ctx.createdFiles + ctx.regeneratedFiles, `${ctx.regeneratedFiles} refreshed · ${ctx.createdFiles} new`)}
        {stat('Chunks to Planner', ctx.chunks?.selected ?? '—', ctx.chunks ? `${ctx.chunks.direct} direct · ${ctx.chunks.indirect} indirect · ${ctx.chunks.informational} info` : undefined)}{stat('Embeddings', ctx.indexing ? `${ctx.indexing.embeddingsReused} reused / ${ctx.indexing.embeddingsComputed} new` : '—', `${ctx.contextLlmCalls} context LLM calls`)}{stat('Retrieval', ctx.retrieval ? fmtMs(ctx.retrieval.ms) : '—', ctx.retrieval ? `~${ctx.retrieval.estimatedTokens} tokens · planner used ${(ctx.plannerTokens ?? 0).toLocaleString()}` : undefined)}{stat('Tokens', tok.available ? (tok.inputTokens + tok.outputTokens).toLocaleString() : 'n/a', tok.available ? `${tok.llmCalls} LLM calls` : 'provider did not report usage')}
      </div>
      <div className="mt-3 grid gap-3 text-xs md:grid-cols-2">
        <div><div className="mb-1 font-semibold text-muted">Files changed</div>{r.filesChanged.length ? r.filesChanged.map((f: any) => <div key={f.path}><Pill tone={f.status === 'A' ? 'green' : f.status === 'D' ? 'red' : 'blue'}>{f.status}</Pill> <Mono>{f.path}</Mono></div>) : <span className="text-muted">none committed</span>}</div>
        <div><div className="mb-1 font-semibold text-muted">Symbols changed (AST diff)</div>{r.symbolsChanged.length ? r.symbolsChanged.map((s: any, i: number) => <div key={i}><Pill tone={s.change === 'added' ? 'green' : s.change === 'removed' ? 'red' : 'blue'}>{s.change}</Pill> <Mono>{s.symbol}</Mono></div>) : <span className="text-muted">—</span>}</div>
      </div>
      {r.implementationSummary && <div className="mt-3 text-xs"><div className="mb-1 font-semibold text-muted">Implementation summary</div>{r.implementationSummary}</div>}
      {r.remainingRisks.length > 0 && <div className="mt-3 text-xs"><div className="mb-1 font-semibold text-muted">Remaining risks</div><ul className="list-disc pl-5">{r.remainingRisks.map((x: string, i: number) => <li key={i}>{x}</li>)}</ul></div>}
    </Card>
  );
}

function SyncModal({ task, onClose, onDone }: { task: Task; onClose: () => void; onDone: () => void }) {
  const [branches, setBranches] = useState<string[] | null>(null); const [picked, setPicked] = useState<string[]>([]); const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  useEffect(() => { api.branches(task.repoId).then((b) => setBranches(b.branches.filter((x) => x !== (task.targetBranch ?? b.default) && x !== task.workBranch && !x.startsWith('factory/')))).catch((e) => setErr(e.message)); }, [task.repoId, task.targetBranch, task.workBranch]);
  const go = async () => { setBusy(true); setErr(''); try { await api.propagate(task.id, picked); onDone(); } catch (e: any) { setErr(e.message); setBusy(false); } };
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4" onClick={onClose}>
      <div className="w-full max-w-md rounded-xl border border-line bg-panel p-5" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 text-sm font-semibold">Apply this change to other branches</div>
        <div className="mb-3 text-xs text-muted">For each branch the factory fetches it fresh, creates a new branch from it, applies the commit (the model resolves conflicts), runs tests and review, and pushes the new branch. The target branches themselves are never modified. Runs one branch at a time.</div>
        {!branches && !err && <div className="text-xs text-muted">Loading branches…</div>}
        <div className="max-h-56 space-y-1 overflow-y-auto">{branches?.map((b) => <label key={b} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm hover:bg-raised"><input type="checkbox" checked={picked.includes(b)} onChange={(e) => setPicked(e.target.checked ? [...picked, b] : picked.filter((x) => x !== b))} />{b}</label>)}{branches?.length === 0 && <div className="text-xs text-muted">No other branches found on the remote.</div>}</div>
        {err && <div className="mt-3 rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">{err}</div>}
        <div className="mt-4 flex justify-end gap-2"><button onClick={onClose} className="rounded-md px-3 py-1.5 text-xs text-muted hover:bg-raised">Cancel</button><button disabled={busy || !picked.length} onClick={go} className="rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-black disabled:opacity-40">{busy ? 'Queuing…' : `Apply to ${picked.length || ''} branch${picked.length === 1 ? '' : 'es'}`}</button></div>
      </div>
    </div>
  );
}
