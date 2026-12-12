'use client';
import { useState } from 'react';
import type { AgentRun } from '@/lib/types';
import { Card, List, Mono, Pill, cx, fmtMs } from './ui';

const last = (runs: AgentRun[], agent: string) => [...runs].reverse().find((r) => r.agent === agent && r.output);

export function ResearchCard({ run }: { run: AgentRun }) {
  const o = run.output; const p = o?.package; if (!p) return null; const f = p.freshness;
  // tasks that ran before the chunk-based engine have no chunks/retrieval/indexing: render them without crashing
  const chunks: any[] = p.chunks ?? []; const r = p.retrieval ?? { estimatedTokens: 0, limits: { tokenBudget: 0 }, vectorHits: 0, indexedChunksBefore: 0, ms: 0 }; const ix = p.indexing ?? { embeddingsComputed: 0, embeddingsReused: 0, llmCalls: 0 };
  const cls = (c: string) => chunks.filter((k: any) => k.class === c);
  const tone = (c: string) => (c === 'direct' ? 'blue' : c === 'indirect' ? 'amber' : 'zinc');
  return (
    <Card title={`Researcher · hybrid retrieval on ${p.branch ?? 'main'}`} right={<Pill tone={f.status === 'VERIFIED' ? 'green' : 'amber'}>{f.status}</Pill>}>
      <div className="mb-2 flex flex-wrap gap-1.5 text-xs">
        <Pill>commit {p.commitSha.slice(0, 8)}</Pill><Pill tone="green">{f.reused.length} files reused</Pill><Pill tone="blue">{f.created.length + f.regenerated.length} indexed on demand</Pill>
        <Pill>{chunks.length} chunks · ~{r.estimatedTokens} tokens (limit {r.limits.tokenBudget})</Pill><Pill>{r.vectorHits} vector hits / {r.indexedChunksBefore} chunks indexed before</Pill><Pill>{r.ms}ms</Pill>
        {ix.embeddingsComputed + ix.embeddingsReused > 0 && <Pill tone="green">embeddings: {ix.embeddingsReused} reused · {ix.embeddingsComputed} new</Pill>}
        {ix.llmCalls > 0 && <Pill tone="amber">{ix.llmCalls} LLM calls to index</Pill>}{o.bootstrap && <Pill tone="amber">{o.bootstrap.kind}: inventory only</Pill>}
      </div>
      {(['direct', 'indirect', 'informational'] as const).map((c) => cls(c).length > 0 && (
        <div key={c} className="mb-2"><div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted">{c} context · {cls(c).length}</div>
          <div className="space-y-1">{cls(c).map((k: any) => (<div key={k.id} className="rounded border border-line bg-raised px-2 py-1 text-xs"><div className="flex flex-wrap items-center gap-1.5"><Pill tone={tone(c) as any}>{k.kind}</Pill><Mono>{k.path}:{k.lines[0]}-{k.lines[1]}</Mono><span className="font-medium">{k.qualifiedName === '<module>' ? '(module)' : k.qualifiedName}</span><span className="text-muted">score {k.score}</span></div>
            <div className="mt-0.5 text-muted">{k.why.join(' · ')}</div>{k.semantics?.responsibilities && <div className="mt-0.5">{Array.isArray(k.semantics.responsibilities) ? k.semantics.responsibilities.join('; ') : k.semantics.responsibilities}</div>}</div>))}</div></div>))}
      {p.excluded?.length > 0 && <div className="mt-2 rounded border border-amber-500/30 bg-amber-500/10 p-2 text-xs text-amber-200">Excluded rather than served stale: {p.excluded.map((e: any) => `${e.path} (${e.reason})`).join('; ')}</div>}
      {p.architecture && <div className="mt-2 border-t border-line pt-2 text-xs text-muted">{p.architecture.summary}</div>}
    </Card>
  );
}
export function RequirementsCard({ run }: { run: AgentRun }) {
  const r = run.output; if (!r) return null;
  return (<Card title="Requirements"><div className="grid gap-3 md:grid-cols-2"><div><div className="mb-1 text-xs font-semibold text-muted">Functional</div><List items={r.functional} /></div><div><div className="mb-1 text-xs font-semibold text-muted">Acceptance criteria</div><List items={r.acceptanceCriteria} /></div>
    <div><div className="mb-1 text-xs font-semibold text-muted">Technical</div><List items={r.technical} empty="—" /></div><div><div className="mb-1 text-xs font-semibold text-muted">Constraints / assumptions</div><List items={[...r.constraints, ...r.assumptions.map((a: string) => `Assumption: ${a}`)]} empty="—" /></div></div></Card>);
}
export function PlanCard({ run }: { run: AgentRun }) {
  const p = run.output; if (!p) return null;
  return (<Card title="Implementation plan"><div className="mb-2">{p.summary}</div>
    <div className="space-y-1">{p.files.map((f: any) => (<div key={f.path} className="flex items-start gap-2 text-xs"><Pill tone={f.action === 'create' ? 'green' : f.action === 'delete' ? 'red' : 'blue'}>{f.action}</Pill><div><Mono>{f.path}</Mono> <span className="text-muted">{f.symbols?.join(', ')}</span><div className="text-muted">{f.reason}</div></div></div>))}</div>
    {p.tests?.length > 0 && <div className="mt-2 text-xs"><div className="font-semibold text-muted">Tests</div>{p.tests.map((t: any) => <div key={t.path}><Pill>{t.action}</Pill> <Mono>{t.path}</Mono> <span className="text-muted">{t.description}</span></div>)}</div>}
    {p.sequence?.length > 0 && <div className="mt-2 text-xs"><div className="font-semibold text-muted">Sequence</div><ol className="list-decimal pl-5">{p.sequence.map((s: string, i: number) => <li key={i}>{s}</li>)}</ol></div>}
  </Card>);
}
export function ImpactCard({ run }: { run: AgentRun }) {
  const r = run.output; if (!r) return null;
  const tone = r.riskLevel === 'high' ? 'red' : r.riskLevel === 'medium' ? 'amber' : 'green';
  return (<Card title="Impact & risk report" tone={r.approvalRequired ? 'amber' : undefined} right={<div className="flex gap-1"><Pill tone={tone as any}>{r.riskLevel} risk</Pill>{r.approvalRequired && <Pill tone="amber">approval required</Pill>}</div>}>
    {r.approvalRequired && <div className="mb-2 rounded border border-amber-500/30 bg-amber-500/10 p-2 text-xs text-amber-200"><b>Why approval is required:</b><List items={r.approvalReasons} /></div>}
    <div className="grid gap-3 text-xs md:grid-cols-2">
      <div><div className="mb-1 font-semibold text-muted">Affected files</div><List items={r.affectedFiles} /></div><div><div className="mb-1 font-semibold text-muted">Dependent modules (graph)</div><List items={r.deterministic?.dependents} empty="none" /></div>
      <div><div className="mb-1 font-semibold text-muted">Regression areas</div><List items={r.regressionAreas} empty="none" /></div><div><div className="mb-1 font-semibold text-muted">Security</div><List items={r.securityImplications} empty="none identified" /></div>
      <div><div className="mb-1 font-semibold text-muted">API contract / breaking</div><List items={[...r.apiContractChanges, ...r.breakingChanges]} empty="none" /></div><div><div className="mb-1 font-semibold text-muted">Suggested extra tests</div><List items={r.suggestedTests} empty="none" /></div>
    </div></Card>);
}
export function TesterCard({ run }: { run: AgentRun }) {
  const r = run.output; if (!r) return null;
  const tone = r.status === 'PASSED' ? 'green' : r.status === 'FAILED' ? 'red' : 'amber';
  return (<Card title={`Tester · attempt ${run.attempt}`} tone={r.status === 'FAILED' ? 'red' : undefined} right={<Pill tone={tone as any}>{r.status.replace('_', ' ')}</Pill>}>
    <div className="mb-2 text-xs text-muted">{r.summary}</div>
    <div className="space-y-1">{r.checks.map((c: any, i: number) => <CheckRow key={i} c={c} />)}</div>
    {r.acceptance?.length > 0 && <div className="mt-2 border-t border-line pt-2 text-xs"><div className="mb-1 font-semibold text-muted">Acceptance criteria (LLM-assessed from evidence)</div>{r.acceptance.map((a: any, i: number) => <div key={i} className="flex gap-2"><Pill tone={a.status === 'met' ? 'green' : a.status === 'unmet' ? 'red' : 'zinc'}>{a.status}</Pill><span>{a.criterion}</span></div>)}</div>}
  </Card>);
}
function CheckRow({ c }: { c: any }) {
  const [open, setOpen] = useState(c.status === 'failed');
  return (<div className="rounded border border-line bg-raised"><button onClick={() => setOpen(!open)} className="flex w-full items-center justify-between px-2 py-1 text-left text-xs"><span><Mono>{c.command}</Mono></span><span className="flex items-center gap-2 text-muted">{fmtMs(c.durationMs)}{c.kind && <Pill tone={c.kind === 'change' ? 'red' : 'amber'}>{c.kind === 'change' ? 'caused by this change' : c.kind === 'preexisting' ? 'already failing before' : 'environment'}</Pill>}<Pill tone={c.status === 'passed' ? 'green' : c.status === 'skipped' ? 'zinc' : 'red'}>{c.status}{c.exitCode != null ? ` (${c.exitCode})` : ''}</Pill></span></button>{(open && (c.outputTail || c.reason)) && <pre className="max-h-60 overflow-auto border-t border-line p-2 font-mono text-[11px] text-zinc-300">{c.reason ?? c.outputTail}</pre>}</div>);
}
export function ReviewCard({ run }: { run: AgentRun }) {
  const r = run.output; if (!r) return null;
  return (<Card title={`Independent review · attempt ${run.attempt}`} tone={r.approved ? 'green' : 'red'} right={<Pill tone={r.approved ? 'green' : 'red'}>{r.approved ? 'approved' : 'rejected'}</Pill>}>
    <div className="mb-2 text-xs">{r.summary}</div>
    <div className="mb-2 flex flex-wrap gap-1">{Object.entries(r.checks ?? {}).map(([k, v]) => <Pill key={k} tone={v === 'pass' ? 'green' : v === 'fail' ? 'red' : 'amber'}>{k}: {String(v)}</Pill>)}</div>
    {[...(r.guardIssues ?? []).map((g: string) => ({ severity: 'blocker', description: `Policy: ${g}` })), ...r.issues].map((i: any, n: number) => <div key={n} className="flex gap-2 text-xs"><Pill tone={i.severity === 'minor' ? 'zinc' : 'red'}>{i.severity}</Pill><span>{i.file && <Mono>{i.file}</Mono>} {i.description}{i.suggestion && <span className="text-muted"> — {i.suggestion}</span>}</span></div>)}
  </Card>);
}
export function PublishCard({ run }: { run: AgentRun }) {
  const r = run.output; if (!r) return null;
  return (<Card title="Publisher" tone={r.pushed ? 'green' : 'amber'} right={<Pill tone={r.pushed ? 'green' : 'amber'}>{r.status}</Pill>}><div className="text-xs">{r.message}</div><div className="mt-1 text-xs text-muted">commit <Mono>{r.commitSha?.slice(0, 12)}</Mono></div></Card>);
}
export function SyncCard({ run }: { run: AgentRun }) {
  const r = run.output; if (!r) return null;
  return (<Card title="Context synchronisation" tone={r.status === 'VERIFIED' ? 'green' : 'red'} right={<Pill tone={r.status === 'VERIFIED' ? 'green' : 'red'}>{r.status}</Pill>}>
    <div className="flex flex-wrap gap-1 text-xs"><Pill>{r.mode}</Pill><Pill>{r.filesChanged} files</Pill><Pill>{r.filesDeleted} deleted</Pill>{r.chunks && <><Pill tone="blue">chunks +{r.chunks.added} ~{r.chunks.modified} −{r.chunks.deleted} ↪{r.chunks.renamed}</Pill><Pill tone="green">{r.chunks.unchanged} unchanged</Pill><Pill tone="green">embeddings {r.embeddings.reused} reused / {r.embeddings.computed} new</Pill></>}<Pill>{r.llmCalls} LLM calls</Pill></div>
    <div className="mt-2 grid gap-2 text-xs md:grid-cols-3"><div><div className="font-semibold text-muted">Directly changed</div><List items={r.change?.direct} empty="—" /></div><div><div className="font-semibold text-muted">Structurally impacted</div><List items={r.change?.structural} empty="—" /></div><div><div className="font-semibold text-muted">Semantic-only (no downstream impact)</div><List items={r.change?.semanticOnly} empty="—" /></div></div>
    {r.failed?.length > 0 && <div className="mt-2 text-xs text-rose-300">Failed: {r.failed.map((f: any) => `${f.path}: ${f.error}`).join('; ')}</div>}
  </Card>);
}

export function outputsFor(runs: AgentRun[]) {
  return { research: last(runs, 'researcher'), requirements: last(runs, 'requirements'), planner: last(runs, 'planner'), impact: last(runs, 'impact'), testers: runs.filter((r) => r.agent === 'tester' && r.output), reviewers: runs.filter((r) => r.agent === 'reviewer' && r.output), publisher: last(runs, 'publisher'), sync: last(runs, 'context_sync') };
}
