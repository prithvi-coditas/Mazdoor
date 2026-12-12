'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { STAGES, type Task } from '@/lib/types';
import { STATUS_STYLE, cx, fmtMs } from './ui';

/** Bottom status bar. Each chip reflects `task.stages[stage].status` as reported by the backend. */
export function WorkflowPanel({ task, repoName }: { task: Task | null; repoName?: string }) {
  const [serverAgentMode, setServerAgentMode] = useState(false);
  useEffect(() => { api.health().then((h) => setServerAgentMode(!!h.agentMode)).catch(() => {}); }, []);
  return (
    <div className="border-t border-line bg-panel px-4 py-3">
      <div className="mb-2 flex items-center justify-between text-[11px] text-muted">
        <span className="font-semibold uppercase tracking-wide">Workflow {task ? <>· <span className="font-mono normal-case">{task.id.slice(-8)}</span> · {task.status.replace('_', ' ').toLowerCase()}</> : ''}</span>
        {task && task.retryCount > 0 && <span className="text-amber-300">correction cycles used: {task.retryCount}</span>}
      </div>
      {(() => {
        // Stages the agent handles internally are skipped; showing them as permanent "pending" boxes is just noise.
        const agentMode = serverAgentMode || task?.stages?.planner?.status === 'SKIPPED' || /agent run/i.test(task?.stages?.planner?.message ?? '');
        const shown = STAGES.filter((s) => (task?.stages?.[s.id]?.status ?? 'PENDING') !== 'SKIPPED' && !(agentMode && ['requirements', 'planner', 'impact'].includes(s.id)));
        return (
          <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${Math.max(shown.length, 1)}, minmax(0, 1fr))` }}>
            {shown.map((s, i) => {
              const st = task?.stages?.[s.id]; const status = (st?.status ?? 'PENDING') as keyof typeof STATUS_STYLE; const sty = STATUS_STYLE[status];
              const dur = st?.startedAt && st?.endedAt ? new Date(st.endedAt).getTime() - new Date(st.startedAt).getTime() : null;
              const name = agentMode && s.id === 'coder' ? 'Agent' : s.label;
              return (
                <div key={s.id} title={st?.message ?? ''} className={cx('relative overflow-hidden rounded-md border px-2 py-1.5', status === 'RUNNING' ? 'border-accent bg-accent/10' : status === 'AWAITING_APPROVAL' ? 'border-amber-400/70 bg-amber-400/10' : status === 'FAILED' ? 'border-rose-500/50 bg-rose-500/5' : 'border-line bg-raised')}>
                  {status === 'RUNNING' && <div className="bar-run absolute inset-x-0 top-0 h-0.5" />}
                  <div className="flex items-center gap-1.5"><span className={cx('h-2 w-2 shrink-0 rounded-full', sty.dot)} /><span className="text-[10px] text-muted">{i + 1}</span></div>
                  <div className="mt-0.5 truncate text-[11px] font-medium">{name}</div>
                  <div className={cx('text-[10px]', sty.text)}>{sty.label}{dur != null ? ` · ${fmtMs(dur)}` : ''}</div>
                </div>
              );
            })}
          </div>
        );
      })()}
      {!task && <div className="mt-2 text-[11px] text-muted">No task selected{repoName ? ` for ${repoName}` : ''}. Submit a requirement to start the workflow.</div>}
    </div>
  );
}
