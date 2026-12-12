'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { API, api } from './api';
import type { AgentRun, FEvent, FactoryState, Repo, Task } from './types';

/**
 * Single source of UI truth. Everything shown comes from the backend: initial loads over REST,
 * then live Server-Sent Events. No timers advance progress; a stage is "running" only if the backend said so.
 */
export function useFactory() {
  const [repos, setRepos] = useState<Repo[]>([]);
  const [factory, setFactory] = useState<FactoryState | null>(null);
  const [tasks, setTasks] = useState<Record<string, Task>>({});
  const [taskIdsByRepo, setTaskIdsByRepo] = useState<Record<string, string[]>>({});
  const [events, setEvents] = useState<Record<string, FEvent[]>>({});
  const [runs, setRuns] = useState<Record<string, AgentRun[]>>({});
  const [connected, setConnected] = useState(false);
  const timers = useRef<Record<string, any>>({});

  const refreshRepos = useCallback(async () => { try { setRepos(await api.repos()); setFactory(await api.factory()); } catch { /* backend down */ } }, []);
  const refreshTask = useCallback(async (id: string) => {
    const [t, r] = await Promise.all([api.task(id), api.runs(id)]);
    setTasks((m) => ({ ...m, [id]: t })); setRuns((m) => ({ ...m, [id]: r }));
    setTaskIdsByRepo((m) => (m[t.repoId]?.includes(id) ? m : { ...m, [t.repoId]: [id, ...(m[t.repoId] ?? [])] }));
  }, []);
  const debounced = useCallback((key: string, fn: () => void, ms = 250) => { clearTimeout(timers.current[key]); timers.current[key] = setTimeout(fn, ms); }, []);

  const loadRepo = useCallback(async (repoId: string) => {
    const list: Task[] = await api.tasks(repoId);
    setTaskIdsByRepo((m) => ({ ...m, [repoId]: list.map((t) => t.id) }));
    for (const t of list.slice(0, 6)) { refreshTask(t.id); api.events(t.id).then((ev) => setEvents((m) => ({ ...m, [t.id]: ev }))); }
  }, [refreshTask]);

  useEffect(() => { refreshRepos(); }, [refreshRepos]);

  useEffect(() => {
    const es = new EventSource(`${API}/api/events/stream`);
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.addEventListener('factory', (m) => {
      const e: FEvent = JSON.parse((m as MessageEvent).data);
      if (e.taskId && e.type !== 'lock.changed') {
        setEvents((s) => { const cur = s[e.taskId!] ?? []; if (e.id && cur.some((x) => x.id === e.id)) return s; return { ...s, [e.taskId!]: [...cur, e] }; });
        if (e.type === 'task.created' || e.type.startsWith('stage.') || e.type === 'task.status' || e.type.startsWith('approval.')) debounced(`t:${e.taskId}`, () => refreshTask(e.taskId!), 150);
      }
      if (e.type === 'task.created' || e.type === 'task.status' || e.type === 'lock.changed' || e.type === 'repo.updated' || e.type === 'stage.started') debounced('repos', refreshRepos, 300);
    });
    return () => es.close();
  }, [debounced, refreshRepos, refreshTask]);

  // light polling of git status (dirty/behind) only; progress itself is event-driven
  useEffect(() => { const i = setInterval(refreshRepos, 15000); return () => clearInterval(i); }, [refreshRepos]);

  return { repos, factory, tasks, taskIdsByRepo, events, runs, connected, refreshRepos, loadRepo, refreshTask };
}
