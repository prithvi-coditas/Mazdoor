import { randomUUID } from 'crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AppConfig, CONFIG } from '../config/config';
import { execFileSafe } from '../common/exec';
import { usageStore } from '../llm/llm.types';

export const CODE_AGENT_RUNNER = 'CODE_AGENT_RUNNER_TOKEN';

export interface AgentRunInput {
  worktree: string; prompt: string; systemAppend: string; env: NodeJS.ProcessEnv;
  resumeSessionId?: string; allowedBash: string[]; signal?: AbortSignal;
  /** the factory knows this run must change files (a task, or a correction after failed checks): a run that ends with no edit is not accepted */
  expectChanges?: boolean;
  /** asked when the model wants to finish: the deliverables still missing (empty = done). While any are missing the final reply is refused and the model is told what remains. */
  finishGate?: () => Promise<string[]>;
}
export interface AgentRunResult {
  sessionId: string; resultText: string; turns: number; costUsd: number;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number }; denials: Array<{ tool: string; input: string }>; isError: boolean; stopReason?: string;
  /** one short line per tool call (what it did and how it ended): lets a human see why a run took the turns it did */
  trace?: string[];
}

/** The tool-using coding agent. Swappable: the real implementation drives the local `claude` CLI; tests inject a scripted stand-in. */
export abstract class CodeAgentRunner { abstract run(input: AgentRunInput): Promise<AgentRunResult> }

/** Which runner does the coding step: AGENT_RUNNER, or (auto) the one that matches LLM_PROVIDER. Lazy, so an unused runner is never constructed. */
export function pickRunner(cfg: Pick<AppConfig, 'AGENT_RUNNER' | 'LLM_PROVIDER'>, cli: () => CodeAgentRunner, llm: () => CodeAgentRunner): CodeAgentRunner {
  const useLlm = cfg.AGENT_RUNNER === 'llm' || (cfg.AGENT_RUNNER === 'auto' && cfg.LLM_PROVIDER === 'openai-compatible');
  return useLlm ? llm() : cli();
}

/** Things the agent may never read or write, whatever the repository's content tells it to do. */
export const AGENT_DENY = [
  'Read(~/.ssh/**)', 'Read(~/.aws/**)', 'Read(~/.gnupg/**)', 'Read(~/.config/**)', 'Read(~/.npmrc)', 'Read(~/.netrc)', 'Read(~/.claude/**)', 'Read(~/.docker/**)', 'Read(~/.kube/**)',
  'Read(**/.env)', 'Read(**/.env.*)', 'Read(**/*.pem)', 'Read(**/id_rsa*)', 'Edit(**/.env)', 'Edit(**/.env.*)', 'Write(**/.env)', 'Write(**/.env.*)', 'Edit(**/.git/**)', 'Write(**/.git/**)',
  'WebFetch', 'WebSearch',
];

/** Read-only exploration + the project's own check commands. Anything else (curl, rm, git commit/push, npm install…) is refused by the CLI. */
export function allowedBashFor(scripts: string[]): string[] {
  const names = scripts.filter((s) => /^(test|lint|typecheck|type-check|check-types|build|tsc)(:[\w-]+)?$/.test(s));
  return ['npm test', 'npx tsc', 'npx jest', 'npx vitest', 'node --test', 'git diff', 'git status', 'git log', 'git show', ...names.flatMap((n) => [`npm run ${n}`, `pnpm run ${n}`, `pnpm ${n}`]), 'pnpm test', 'pnpm exec vitest', 'pnpm exec tsc', 'pnpm -r test', 'pnpm -r run test'];
}

/**
 * Lean flags matter: with default settings the CLI loads every user-level MCP server, skill and tool definition into EVERY turn
 * (~38k tokens measured). No settings + no MCP + a fixed tool list cuts the base context to ~17k, and a realistic edit task from $0.59 to $0.15.
 */
export function agentArgs(cfg: Pick<AppConfig, 'AGENT_MODEL' | 'AGENT_MAX_BUDGET_USD'>, i: AgentRunInput, sessionId: string): string[] {
  const a = ['-p', '--output-format', 'json', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disable-slash-commands', '--no-chrome',
    '--tools', 'Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash', '--permission-mode', 'acceptEdits',
    '--allowedTools', 'Read', 'Grep', 'Glob', 'Edit', 'Write', ...i.allowedBash.map((c) => `Bash(${c}:*)`),
    '--disallowedTools', ...AGENT_DENY, '--append-system-prompt', i.systemAppend,
    '--max-budget-usd', String(cfg.AGENT_MAX_BUDGET_USD)];
  if (cfg.AGENT_MODEL) a.push('--model', cfg.AGENT_MODEL);
  a.push(...(i.resumeSessionId ? ['--resume', i.resumeSessionId] : ['--session-id', sessionId]));
  return a;
}

@Injectable()
export class ClaudeCodeRunner extends CodeAgentRunner {
  constructor(@Inject(CONFIG) private cfg: AppConfig) { super(); }

  async run(i: AgentRunInput): Promise<AgentRunResult> {
    const sessionId = i.resumeSessionId ?? randomUUID();
    const r = await execFileSafe(this.cfg.CLAUDE_CLI_PATH, agentArgs(this.cfg, i, sessionId), { cwd: i.worktree, input: i.prompt, env: i.env, timeoutMs: this.cfg.AGENT_RUN_TIMEOUT_MS, signal: i.signal });
    if (r.timedOut) throw new Error(`The coding agent timed out after ${Math.round(this.cfg.AGENT_RUN_TIMEOUT_MS / 60000)} minutes`);
    const jsonStart = r.stdout.indexOf('{');
    let d: any;
    try { d = JSON.parse(r.stdout.slice(Math.max(0, jsonStart))); } catch { throw new Error(`The coding agent returned no result (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 400)}`); }
    const u = d.usage ?? {};
    const res: AgentRunResult = {
      sessionId: d.session_id ?? sessionId, resultText: String(d.result ?? ''), turns: d.num_turns ?? 0, costUsd: d.total_cost_usd ?? 0,
      usage: { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 },
      denials: (d.permission_denials ?? []).map((x: any) => ({ tool: String(x.tool_name), input: JSON.stringify(x.tool_input ?? {}).slice(0, 160) })), isError: !!d.is_error, stopReason: d.stop_reason,
    };
    const store = usageStore.getStore();
    if (store) { store.calls += 1; store.costUsd += res.costUsd; store.inputTokens += res.usage.input + res.usage.cacheWrite + res.usage.cacheRead; store.outputTokens += res.usage.output; store.byPurpose.agent = (store.byPurpose.agent ?? 0) + res.turns; }
    return res;
  }
}
