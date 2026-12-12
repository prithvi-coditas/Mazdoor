'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { useFactory } from '@/lib/useFactory';
import { Sidebar } from '@/components/Sidebar';
import { TaskThread } from '@/components/TaskThread';
import { WorkflowPanel } from '@/components/WorkflowPanel';
import { ContextPanel, MetricsPanel } from '@/components/ContextPanel';
import { Pill, cx } from '@/components/ui';

export default function Home() {
  const f = useFactory();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [tab, setTab] = useState<'chat' | 'context' | 'metrics'>('chat');
  const [text, setText] = useState(''); const [cancelling, setCancelling] = useState(false); const [branch, setBranch] = useState(''); const [remoteBranches, setRemoteBranches] = useState<string[]>([]); const [sending, setSending] = useState(false); const [err, setErr] = useState('');
  const bottom = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  // auto-grow the message box with its content (up to ~12 lines, then it scrolls)
  useEffect(() => { const el = taRef.current; if (!el) return; el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 288)}px`; }, [text]);

  useEffect(() => { if (!activeId && f.repos.length) setActiveId(f.repos[0].id); }, [f.repos, activeId]);
  useEffect(() => { if (activeId) f.loadRepo(activeId); /* eslint-disable-next-line */ }, [activeId]);

  useEffect(() => { setBranch(''); setRemoteBranches([]); if (activeId) api.branches(activeId).then((b) => setRemoteBranches(b.branches)).catch(() => undefined); }, [activeId]);
  const repo = f.repos.find((r) => r.id === activeId) ?? null;
  const taskIds = (activeId && f.taskIdsByRepo[activeId]) || [];
  const tasks = useMemo(() => taskIds.map((id) => f.tasks[id]).filter(Boolean).sort((a, b) => a.createdAt.localeCompare(b.createdAt)), [taskIds, f.tasks]);
  const shown = tasks.slice(-6);
  // The workflow panel follows the task that is actually executing for this repo (else the latest) — switching repos never redirects a running task.
  const current = [...tasks].reverse().find((t) => ['RUNNING', 'AWAITING_APPROVAL', 'AWAITING_INTERVENTION'].includes(t.status)) ?? tasks[tasks.length - 1] ?? null;
  useEffect(() => { bottom.current?.scrollIntoView({ behavior: 'smooth' }); }, [shown.length, f.events[current?.id ?? '']?.length]);

  const busyElsewhere = f.factory?.lock.held && f.factory.running && f.factory.running.repoId !== activeId ? f.repos.find((r) => r.id === f.factory!.running!.repoId)?.name : null;

  // the task currently executing (or waiting on you) for the selected repo: the Run button becomes Cancel while it exists
  const running = current && ['QUEUED', 'RUNNING', 'AWAITING_APPROVAL', 'AWAITING_INTERVENTION'].includes(current.status) ? current : null;
  const cancel = async () => { if (!running) return; setCancelling(true); try { await api.cancel(running.id); await f.refreshTask(running.id); f.refreshRepos(); } catch (e: any) { setErr(e.message); } finally { setCancelling(false); } };

  const send = async () => {
    if (!activeId || text.trim().length < 5) return;
    setSending(true); setErr('');
    try { const t = await api.submit(activeId, text.trim(), branch.trim() || undefined); setText(''); await f.refreshTask(t.id); f.refreshRepos(); } catch (e: any) { setErr(e.message); } finally { setSending(false); }
  };

  return (
    <div className="flex h-screen">
      <Sidebar repos={f.repos} factory={f.factory} activeId={activeId} onSelect={(id) => { setActiveId(id); setTab('chat'); }} onChanged={f.refreshRepos} connected={f.connected} />
      <main className="flex min-w-0 flex-1 flex-col">
        {repo ? (<>
          <header className="flex items-center justify-between border-b border-line px-5 py-3">
            <div className="min-w-0"><div className="flex items-center gap-2"><h1 className="truncate text-base font-semibold">{repo.name}</h1><Pill>{repo.defaultBranch}</Pill>{repo.status?.state === 'dirty' && <Pill tone="amber">uncommitted changes</Pill>}</div>
              <div className="truncate font-mono text-[11px] text-muted">{repo.localPath}{repo.remoteUrl ? ` ⇄ ${repo.remoteUrl}` : ' (no remote)'}</div></div>
            <div className="flex gap-1 rounded-md bg-raised p-1 text-xs">{(['chat', 'context', 'metrics'] as const).map((t) => <button key={t} onClick={() => setTab(t)} className={cx('rounded px-3 py-1 capitalize', tab === t ? 'bg-accent/25 text-accent' : 'text-muted hover:text-zinc-200')}>{t === 'chat' ? 'Workspace' : t === 'context' ? 'Context index' : 'Metrics'}</button>)}</div>
          </header>
          <div className="flex-1 overflow-y-auto">
            {tab === 'chat' && <div className="mx-auto max-w-4xl space-y-8 px-5 py-5">
              {!shown.length && <div className="mt-16 text-center text-sm text-muted"><div className="mb-2 text-lg text-zinc-200">What should the factory build in {repo.name}?</div>Describe a requirement or development command. The agents will research, plan, assess risk, implement, test, review, commit and publish — and you’ll see every real step here.</div>}
              {shown.map((t) => <TaskThread key={t.id} task={t} events={f.events[t.id] ?? []} runs={f.runs[t.id] ?? []} onChanged={() => { f.refreshTask(t.id); f.refreshRepos(); }} />)}
              <div ref={bottom} />
            </div>}
            {tab === 'context' && <ContextPanel repoId={repo.id} refreshKey={`${repo.latestIndexedSha}:${current?.status}`} />}
            {tab === 'metrics' && <MetricsPanel repoId={repo.id} />}
          </div>
          <div className="border-t border-line bg-bg px-5 py-3">
            {busyElsewhere && <div className="mx-auto mb-2 max-w-4xl rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-200">The factory is currently working on <b>{busyElsewhere}</b>. A task submitted here will be queued and start automatically when the lock is released.</div>}
            <div className="mx-auto flex max-w-4xl items-end gap-2"><textarea ref={taRef} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(); }} rows={2} placeholder="Describe a requirement… (⌘/Ctrl + Enter to send)" className="flex-1 resize-none rounded-lg border border-line bg-panel px-3 py-2 text-sm outline-none focus:border-accent" />
              <select value={branch} onChange={(e) => setBranch(e.target.value)} title="Source branch: the task starts from this branch's fresh remote head and pushes a NEW branch" className="h-10 w-48 rounded-lg border border-line bg-panel px-2 text-xs outline-none focus:border-accent">
                <option value="">from {repo.defaultBranch} (default)</option>{remoteBranches.filter((b) => b !== repo.defaultBranch).map((b) => <option key={b} value={b}>from {b}</option>)}</select>
              {running
                ? <button onClick={cancel} disabled={cancelling} title="Stop the task that is running for this repository" className="h-10 rounded-lg border border-rose-500/50 bg-rose-500/15 px-4 text-sm font-semibold text-rose-300 hover:bg-rose-500/25 disabled:opacity-50">{cancelling ? 'Cancelling…' : 'Cancel'}</button>
                : <button onClick={send} disabled={sending || text.trim().length < 5} className="h-10 rounded-lg bg-accent px-4 text-sm font-semibold text-black disabled:opacity-40">{sending ? '…' : 'Run'}</button>}</div>
            {err && <div className="mx-auto mt-1 max-w-4xl text-xs text-rose-300">{err}</div>}
          </div>
          <WorkflowPanel task={current} repoName={repo.name} />
        </>) : <div className="grid flex-1 place-items-center text-sm text-muted">Add a repository to begin.</div>}
      </main>
    </div>
  );
}
