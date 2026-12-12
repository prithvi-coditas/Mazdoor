import * as fs from 'fs';
import * as path from 'path';
import { AgentRunInput, AgentRunResult, CodeAgentRunner } from '../../src/agents/code-agent.runner';

export interface ScriptedStep { files?: Record<string, string>; text: string; denials?: Array<{ tool: string; input: string }>; hold?: boolean }

/** TEST DOUBLE ONLY: stands in for the real Claude Code process. It edits files in the real work area; everything around it runs for real. */
export class ScriptedAgent extends CodeAgentRunner {
  runs: AgentRunInput[] = [];
  handler: (i: AgentRunInput, n: number) => ScriptedStep = () => ({ files: { 'src/flag.ts': "export const FLAG = 'ok';\n" }, text: 'Set the flag to ok.\nCOMMIT: feat(flag): set the flag to ok' });
  async run(i: AgentRunInput): Promise<AgentRunResult> {
    this.runs.push(i);
    const step = this.handler(i, this.runs.length);
    if (step.hold) await new Promise<void>((_, rej) => { i.signal?.addEventListener('abort', () => rej(new Error('agent killed')), { once: true }); });   // a long-running agent that only ends when cancelled
    for (const [f, c] of Object.entries(step.files ?? {})) { const abs = path.join(i.worktree, f); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, c); }
    return { sessionId: i.resumeSessionId ?? `sess-${this.runs.length}`, resultText: step.text, turns: 4, costUsd: 0.05, usage: { input: 10, output: 200, cacheRead: 30000, cacheWrite: 5000 }, denials: step.denials ?? [], isError: false };
  }
  reset() { this.runs = []; }
}
