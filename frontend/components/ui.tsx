import type { ReactNode } from 'react';
import type { StageStatus } from '@/lib/types';

export const cx = (...a: Array<string | false | null | undefined>) => a.filter(Boolean).join(' ');
export const short = (s?: string | null, n = 8) => (s ? s.slice(0, n) : '—');
export const fmtMs = (ms?: number | null) => (ms == null ? '—' : ms < 1000 ? `${ms}ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`);

export const STATUS_STYLE: Record<StageStatus, { dot: string; text: string; label: string }> = {
  PENDING: { dot: 'bg-zinc-600', text: 'text-zinc-400', label: 'Pending' },
  RUNNING: { dot: 'bg-accent running-ring', text: 'text-accent', label: 'Running' },
  COMPLETED: { dot: 'bg-emerald-400', text: 'text-emerald-300', label: 'Completed' },
  FAILED: { dot: 'bg-rose-500', text: 'text-rose-300', label: 'Failed' },
  AWAITING_APPROVAL: { dot: 'bg-amber-400 running-ring', text: 'text-amber-300', label: 'Awaiting approval' },
  SKIPPED: { dot: 'bg-zinc-500', text: 'text-zinc-400', label: 'Skipped' },
};

export function Pill({ children, tone = 'zinc' }: { children: ReactNode; tone?: 'zinc' | 'green' | 'red' | 'amber' | 'blue' }) {
  const t = { zinc: 'bg-zinc-800 text-zinc-300', green: 'bg-emerald-500/15 text-emerald-300', red: 'bg-rose-500/15 text-rose-300', amber: 'bg-amber-500/15 text-amber-300', blue: 'bg-accent/15 text-accent' }[tone];
  return <span className={cx('inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium', t)}>{children}</span>;
}
export function Card({ title, right, children, tone }: { title: ReactNode; right?: ReactNode; children: ReactNode; tone?: 'amber' | 'red' | 'green' }) {
  const b = tone === 'amber' ? 'border-amber-500/40' : tone === 'red' ? 'border-rose-500/40' : tone === 'green' ? 'border-emerald-500/30' : 'border-line';
  return (<div className={cx('rounded-lg border bg-panel', b)}><div className="flex items-center justify-between border-b border-line px-3 py-2"><div className="text-xs font-semibold uppercase tracking-wide text-muted">{title}</div>{right}</div><div className="p-3 text-sm">{children}</div></div>);
}
export function List({ items, empty }: { items?: string[]; empty?: string }) {
  if (!items?.length) return empty ? <div className="text-muted">{empty}</div> : null;
  return <ul className="list-disc space-y-0.5 pl-5">{items.map((x, i) => <li key={i}>{x}</li>)}</ul>;
}
export function Mono({ children }: { children: ReactNode }) { return <code className="rounded bg-raised px-1 py-0.5 font-mono text-[12px]">{children}</code>; }
