import { spawn } from 'child_process';

export interface ExecResult { code: number | null; stdout: string; stderr: string; timedOut: boolean; durationMs: number }
export interface ExecOptions { cwd?: string; timeoutMs?: number; input?: string; env?: NodeJS.ProcessEnv; maxBuffer?: number; signal?: AbortSignal }

/** Runs a binary with an argument array. Never uses a shell, so LLM/user text cannot inject commands. */
export function execFileSafe(file: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    const start = Date.now();
    const max = opts.maxBuffer ?? 20 * 1024 * 1024;
    const child = spawn(file, args, { cwd: opts.cwd, env: opts.env ?? process.env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });   // own process group so a kill takes the whole tree (npm → node → jest…)
    const killTree = () => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } } };
    let stdout = '', stderr = '', timedOut = false, done = false;
    const finish = (code: number | null) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, stdout, stderr, timedOut, durationMs: Date.now() - start }); };
    const timer = opts.timeoutMs ? setTimeout(() => { timedOut = true; killTree(); }, opts.timeoutMs) : undefined;
    if (opts.signal?.aborted) killTree(); else opts.signal?.addEventListener('abort', killTree, { once: true });
    child.stdout.on('data', (d) => { if (stdout.length < max) stdout += d.toString(); });
    child.stderr.on('data', (d) => { if (stderr.length < max) stderr += d.toString(); });
    child.on('error', (e) => { stderr += String(e); finish(-1); });
    child.on('close', (code) => finish(code));
    if (opts.input !== undefined) child.stdin.end(opts.input); else child.stdin.end();
  });
}
