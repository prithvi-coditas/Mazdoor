// node scripts/e2e-run.mjs <port> <name> <path> "<requirement>"  → registers, runs one task, prints timings/cost/tokens
const [port, name, p, ...req] = process.argv.slice(2);
const API = `http://localhost:${port}/api`;
const j = async (u, o) => { const r = await fetch(API + u, { ...o, headers: { 'content-type': 'application/json' } }); const t = await r.text(); if (!r.ok) throw new Error(t); return JSON.parse(t); };
const repo = await j('/repositories', { method: 'POST', body: JSON.stringify({ name, localPath: p }) });
const t0 = Date.now();
const task = await j(`/repositories/${repo.id}/tasks`, { method: 'POST', body: JSON.stringify({ requirement: req.join(' ') }) });
let t;
for (;;) {
  t = await j(`/tasks/${task.id}`);
  const pend = t.approvals.find((a) => a.status === 'PENDING');
  if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(t.status) || pend) { if (pend) console.log('PENDING APPROVAL', pend.kind, pend.reason.slice(0, 200)); break; }
  await new Promise((r) => setTimeout(r, 2000));
}
const rep = (await j(`/tasks/${task.id}/report`)) ?? {};
const runs = await j(`/tasks/${task.id}/runs`);
console.log(JSON.stringify({ repoId: repo.id, taskId: task.id, status: t.status, error: t.error, wallSec: Math.round((Date.now() - t0) / 1000), costUsd: rep.tokenUsage?.costUsd, llmCalls: rep.tokenUsage?.llmCalls, agent: rep.agent, tests: rep.tests?.summary, files: rep.filesChanged?.map((f) => f.path), publishing: rep.publishing?.status, stageSec: rep.stageDurationsMs && Object.fromEntries(Object.entries(rep.stageDurationsMs).map(([k, v]) => [k, Math.round(v / 1000)])), perRun: runs.map((r) => `${r.agent}${r.attempt > 1 ? '#' + r.attempt : ''}:$${(r.costUsd ?? 0).toFixed(3)}/${r.llmCalls}c`) }, null, 1));
