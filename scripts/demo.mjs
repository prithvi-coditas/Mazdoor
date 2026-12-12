// Drives the live factory through the API: node scripts/demo.mjs <step>
const API = 'http://localhost:4000/api';
const j = async (p, o) => { const r = await fetch(API + p, { ...o, headers: { 'content-type': 'application/json' } }); const t = await r.text(); if (!r.ok) throw new Error(t); return JSON.parse(t); };
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const demo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.data', 'demo');
const step = process.argv[2];
if (step === 'register') { for (const n of ['tiny-shop', 'notes-service']) { const r = await j('/repositories', { method: 'POST', body: JSON.stringify({ name: n, localPath: `${demo}/${n}` }) }); console.log(n, r.id); } }
if (step === 'submit') { const repos = await j('/repositories'); const id = (n) => repos.find((r) => r.name === n).id; const [name, ...req] = process.argv.slice(3); const t = await j(`/repositories/${id(name)}/tasks`, { method: 'POST', body: JSON.stringify({ requirement: req.join(' ') }) }); console.log(name, t.id, t.status); }
if (step === 'wait') { const id = process.argv[3]; for (;;) { const t = await j(`/tasks/${id}`); const pend = t.approvals.find((a) => a.status === 'PENDING'); if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(t.status) || pend) { console.log(t.status, t.error ?? '', pend ? `APPROVAL ${pend.id} [${pend.kind}] ${pend.reason}` : ''); break; } await new Promise((r) => setTimeout(r, 2000)); } }
if (step === 'approve') { console.log(await j(`/approvals/${process.argv[3]}/decide`, { method: 'POST', body: JSON.stringify({ decision: process.argv[4] ?? 'APPROVED', comment: process.argv[5] }) }).then((a) => a.status)); }
if (step === 'metrics') { const m = await j('/metrics'); console.table(m.tasks.map((r) => ({ n: r.n, repo: r.repo, status: r.status, bootstrap: r.initialIndexing, inScope: r.filesInScope, reused: r.reusedFiles, rebuilt: r.regeneratedFiles, ctxLLM: r.contextLlmCalls, totalLLM: r.totalLlmCalls, tokens: r.tokens, retries: r.coderRetries, sec: Math.round(r.durationMs / 1000) }))); console.log(m.totals); }
