'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Card, Pill, cx, fmtMs, short } from './ui';

export function ContextPanel({ repoId, refreshKey }: { repoId: string; refreshKey: string }) {
  const [d, setD] = useState<any>(null); const [branch, setBranch] = useState<string | undefined>();
  useEffect(() => { api.context(repoId, branch).then(setD).catch(() => setD(null)); }, [repoId, refreshKey, branch]);
  if (!d) return <div className="p-6 text-sm text-muted">Loading context index…</div>;
  if (!d.branch) return <div className="p-6 text-sm text-muted">Nothing indexed yet. The first task builds a lightweight file/symbol inventory; chunks and embeddings are created only for code a requirement touches.</div>;
  const c = d.counts;
  return (
    <div className="space-y-4 p-4">
      <div className="flex flex-wrap items-center gap-2 text-xs"><span className="text-muted">Branch</span>{d.branches.map((b: any) => <button key={b.name} onClick={() => setBranch(b.name)} className={cx('rounded px-2 py-1', d.branch.name === b.name ? 'bg-accent/25 text-accent' : 'bg-raised text-muted')}>{b.name} <span className="font-mono">{short(b.lastIndexedSha, 7)}</span></button>)}<span className="text-muted">Contexts are isolated per branch; identical content shares embeddings.</span></div>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-6">{[['Inventory files', c.files], ['Symbols', c.symbols], ['Dependency edges', c.dependencies], ['Chunks (this branch)', c.chunks], ['Files indexed on demand', `${c.indexedFiles}/${c.files}`], ['Embeddings (shared)', c.embeddings]].map(([k, v]) => <div key={k as string} className="rounded-lg border border-line bg-panel px-3 py-2"><div className="text-[10px] uppercase tracking-wide text-muted">{k}</div><div className="text-lg font-semibold">{v}</div></div>)}</div>
      <Card title="Indexing jobs (durable, idempotent, retried)">
        <table className="w-full text-xs"><thead className="text-left text-muted"><tr><th className="py-1">Kind</th><th>Commit</th><th>Status</th><th>Attempts</th><th>Chunks +/~/−/↪</th><th>Embeddings new/reused</th><th>LLM</th><th>Time</th></tr></thead><tbody>
          {d.jobs.map((j: any) => <tr key={j.id} className="border-t border-line"><td className="py-1">{j.kind}</td><td className="font-mono">{short(j.commitSha, 7)}</td><td><Pill tone={j.status === 'SUCCEEDED' ? 'green' : j.status === 'FAILED' ? 'red' : 'amber'}>{j.status}</Pill>{j.error && <div className="text-rose-300">{String(j.error).slice(0, 80)}</div>}</td><td>{j.attempts}</td><td>{j.stats ? `${j.stats.chunksAdded}/${j.stats.chunksModified}/${j.stats.chunksDeleted}/${j.stats.chunksRenamed}` : '—'}</td><td>{j.stats ? `${j.stats.embeddingsComputed}/${j.stats.embeddingsReused}` : '—'}</td><td>{j.stats?.llmCalls ?? '—'}</td><td>{j.stats?.ms ? fmtMs(j.stats.ms) : '—'}</td></tr>)}</tbody></table>
      </Card>
      <Card title="Snapshots (a commit is indexed only when its snapshot is VERIFIED)">
        <table className="w-full text-xs"><thead className="text-left text-muted"><tr><th className="py-1">Commit</th><th>Kind</th><th>Status</th><th>Files</th><th>Created</th></tr></thead><tbody>
          {d.snapshots.map((s: any) => <tr key={s.id} className="border-t border-line"><td className="py-1 font-mono">{short(s.commitSha)}{d.branch.lastIndexedSha === s.commitSha && s.status === 'VERIFIED' && <Pill tone="green"> active</Pill>}</td><td>{s.kind}</td><td><Pill tone={s.status === 'VERIFIED' ? 'green' : s.status === 'FAILED' ? 'red' : 'amber'}>{s.status}</Pill></td><td>{s.fileCount}</td><td className="text-muted">{new Date(s.createdAt).toLocaleTimeString()}</td></tr>)}</tbody></table>
      </Card>
      <Card title="Files — lightweight inventory for all, chunks only where a requirement needed them">
        <table className="w-full text-xs"><thead className="text-left text-muted"><tr><th className="py-1">Path</th><th>Symbols</th><th>Chunks</th><th>Hash (sha-256)</th><th>State</th></tr></thead><tbody>
          {d.files.map((f: any) => <tr key={f.path} className="border-t border-line align-top"><td className="py-1"><span className="font-mono">{f.path}</span>{f.purpose && <div className="text-muted">{f.purpose}</div>}{f.error && <div className="text-rose-300">{f.error}</div>}</td><td>{f.symbols}</td><td>{f.chunks}</td><td className="font-mono text-muted">{f.hash}</td><td><div className="flex flex-col gap-0.5"><Pill tone={f.freshness === 'FRESH' ? 'green' : 'red'}>{f.freshness}</Pill><Pill tone={f.indexed ? 'green' : f.stale ? 'amber' : 'zinc'}>{f.indexed ? 'chunks valid' : f.stale ? 'chunks stale (excluded)' : 'not indexed (lazy)'}</Pill></div></td></tr>)}</tbody></table>
      </Card>
    </div>
  );
}

export function MetricsPanel({ repoId }: { repoId: string }) {
  const [d, setD] = useState<any>(null);
  useEffect(() => { api.metrics().then(setD).catch(() => setD(null)); }, [repoId]);
  if (!d) return <div className="p-6 text-sm text-muted">Loading metrics…</div>;
  const t = d.totals;
  return (
    <div className="space-y-4 p-4">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-5">{[['Tasks', `${t.completed}/${t.tasks} completed`], ['Context LLM calls', t.contextLlmCalls], ['Embeddings new/reused', `${t.embeddingsComputed}/${t.embeddingsReused}`], ['Total LLM calls', t.totalLlmCalls], ['Files reused vs rebuilt', `${t.filesReused} / ${t.filesRegenerated}`], ['Tokens', t.tokens ? t.tokens.toLocaleString() : 'n/a']].map(([k, v]) => <div key={k as string} className="rounded-lg border border-line bg-panel px-3 py-2"><div className="text-[10px] uppercase tracking-wide text-muted">{k}</div><div className="text-lg font-semibold">{v}</div></div>)}</div>
      <Card title="Per-task: does persistent context reduce repeated analysis? (all repositories, chronological)">
        <table className="w-full text-xs"><thead className="text-left text-muted"><tr><th className="py-1">#</th><th>Repo</th><th>Status</th><th>Inventory</th><th>Files in scope</th><th>Reused</th><th>Indexed</th><th>Chunks → Planner</th><th>Embeddings new/reused</th><th>Retrieval</th><th>Planner tokens</th><th>Context LLM</th><th>Total LLM</th><th>Retries</th><th>Duration</th></tr></thead><tbody>
          {d.tasks.map((r: any) => <tr key={r.taskId} className="border-t border-line"><td className="py-1">{r.n}</td><td>{r.repo}</td><td><Pill tone={r.status === 'COMPLETED' ? 'green' : 'red'}>{r.status}</Pill></td><td>{r.initialIndexing ? <Pill tone="amber">bootstrap / reconcile</Pill> : '—'}</td><td>{r.filesInScope}</td><td>{r.reusedFiles}</td><td>{r.regeneratedFiles}</td><td>{r.selectedChunks}</td><td>{r.embeddingsComputed}/{r.embeddingsReused}</td><td>{r.retrievalMs == null ? '—' : fmtMs(r.retrievalMs)}</td><td>{(r.plannerTokens ?? 0).toLocaleString()}</td><td>{r.contextLlmCalls}</td><td>{r.totalLlmCalls}</td><td>{r.coderRetries}</td><td>{fmtMs(r.durationMs)}</td></tr>)}</tbody></table>
        <div className="mt-2 text-[11px] text-muted">{d.note}</div>
      </Card>
    </div>
  );
}
