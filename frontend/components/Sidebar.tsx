'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import type { FactoryState, Repo } from '@/lib/types';
import { Pill, cx, short } from './ui';

export function Sidebar({ repos, factory, activeId, onSelect, onChanged, connected }: { repos: Repo[]; factory: FactoryState | null; activeId: string | null; onSelect: (id: string) => void; onChanged: () => void; connected: boolean }) {
  const [adding, setAdding] = useState(false);
  return (
    <aside className="flex h-full w-72 shrink-0 flex-col border-r border-line bg-panel">
      <div className="border-b border-line p-4">
        <div className="flex items-center gap-2"><div className="grid h-7 w-7 place-items-center rounded-md bg-accent/20 text-accent">⚙</div><div className="text-sm font-semibold">AI Software Factory</div></div>
        <div className="mt-2 flex items-center gap-2 text-[11px] text-muted"><span className={cx('h-1.5 w-1.5 rounded-full', connected ? 'bg-emerald-400' : 'bg-rose-500')} />{connected ? 'Live event stream connected' : 'Backend unreachable'}</div>
        <div className="mt-2 rounded-md bg-raised px-2 py-1.5 text-[11px] text-muted">{factory?.lock.held ? <>🔒 Processing <b className="text-zinc-200">{repos.find((r) => r.id === factory.running?.repoId)?.name ?? '…'}</b>{factory.queue.length ? ` · ${factory.queue.length} queued` : ''}</> : 'Factory idle — lock free'}</div>
      </div>
      <div className="flex items-center justify-between px-4 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-wide text-muted">Applications<button onClick={() => setAdding(true)} className="rounded bg-accent/15 px-2 py-0.5 text-accent hover:bg-accent/25">+ Add</button></div>
      <div className="flex-1 space-y-1 overflow-y-auto px-2 pb-3">
        {repos.map((r) => {
          const busy = !!r.processing; const dirty = r.status?.state === 'dirty';
          return (
            <div key={r.id} className="group relative"><button onClick={() => onSelect(r.id)} className={cx('w-full rounded-lg border px-3 py-2 text-left transition', activeId === r.id ? 'border-accent/60 bg-accent/10' : 'border-transparent hover:bg-raised')}>
              <div className="flex items-center justify-between"><span className="truncate text-sm font-medium">{r.name}</span>
                {busy ? <span className="flex items-center gap-1 text-[11px] text-accent"><span className="h-2 w-2 rounded-full bg-accent running-ring" />{r.processing!.status === 'RUNNING' ? 'working' : 'waiting'}</span> : r.queued ? <Pill tone="amber">{r.queued} queued</Pill> : null}</div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted"><span>{r.activeBranch}</span><span>·</span><span className="font-mono">{short(r.status?.head, 7)}</span>
                {dirty && <Pill tone="amber">dirty tree</Pill>}
                {r.status?.indexState === 'indexed' && <Pill tone="green">indexed</Pill>}{r.status?.indexState === 'behind' && <Pill tone="amber">index behind</Pill>}{r.status?.indexState === 'not_indexed' && <Pill>not indexed</Pill>}
                {r.status?.state === 'unavailable' && <Pill tone="red">unavailable</Pill>}</div>
              {busy && <div className="mt-1.5 truncate text-[11px] text-accent">stage: {r.processing!.stage ?? '…'}</div>}
            </button>
            {!busy && <button title="Remove from factory (your code folder is not touched)" onClick={async () => { if (confirm(`Remove "${r.name}" from the factory?\n\nThis deletes its task history and index. Your code folder is NOT touched.`)) { try { await api.removeRepo(r.id); onChanged(); } catch (e: any) { alert(e.message); } } }} className="absolute right-2 top-2 hidden rounded px-1.5 text-xs text-muted hover:bg-rose-500/20 hover:text-rose-300 group-hover:block">✕</button>}</div>
          );
        })}
        {!repos.length && <div className="px-3 py-6 text-center text-sm text-muted">No repositories yet.<br />Add a local path or a remote URL.</div>}
      </div>
      {adding && <AddRepo onClose={() => setAdding(false)} onDone={(id) => { setAdding(false); onChanged(); onSelect(id); }} />}
    </aside>
  );
}

function AddRepo({ onClose, onDone }: { onClose: () => void; onDone: (id: string) => void }) {
  const [name, setName] = useState(''); const [url, setUrl] = useState(''); const [branch, setBranch] = useState('');
  const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  const submit = async () => {
    setBusy(true); setErr('');
    try { const r = await api.registerRepo({ name: name || undefined, branch: branch || undefined, remoteUrl: url.trim() }); onDone(r.id); }
    catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4" onClick={onClose}>
      <div className="w-full max-w-md rounded-xl border border-line bg-panel p-5" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 text-sm font-semibold">Register repository</div>
        <div className="mb-3 text-xs text-muted">The factory makes its own private clone, so nobody switching branches in your folders can affect its work. It uses your machine&apos;s existing git/SSH credentials.</div>
        <label className="mb-1 block text-[11px] text-muted">Git remote URL (https://… or git@host:org/repo.git)</label>
        <input autoFocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="git@github.com:org/repo.git" className="mb-3 w-full rounded-md border border-line bg-bg px-3 py-2 font-mono text-xs outline-none focus:border-accent" />
        <div className="grid grid-cols-2 gap-3"><div><label className="mb-1 block text-[11px] text-muted">Name (optional)</label><input value={name} onChange={(e) => setName(e.target.value)} className="w-full rounded-md border border-line bg-bg px-3 py-2 text-xs outline-none focus:border-accent" /></div>
          <div><label className="mb-1 block text-[11px] text-muted">Default branch (optional)</label><input value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="auto-detect" className="w-full rounded-md border border-line bg-bg px-3 py-2 text-xs outline-none focus:border-accent" /></div></div>
        {err && <div className="mt-3 rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">{err}</div>}
        <div className="mt-4 flex justify-end gap-2"><button onClick={onClose} className="rounded-md px-3 py-1.5 text-xs text-muted hover:bg-raised">Cancel</button><button disabled={busy || !url.trim()} onClick={submit} className="rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-black disabled:opacity-40">{busy ? 'Cloning…' : 'Clone & register'}</button></div>
      </div>
    </div>
  );
}
