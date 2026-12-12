import * as fs from 'fs';
import * as path from 'path';
import { execFileSafe } from '../common/exec';
import { LlmProvider, LlmRequest, LlmResponse } from './llm.types';

/**
 * Uses the local Claude Code binary in print mode with ALL tools disabled: it is a pure text-completion backend.
 * File changes are never made by the CLI; the Coder returns structured edits that deterministic code applies.
 */
export class ClaudeCodeCliProvider extends LlmProvider {
  readonly name = 'claude-cli';
  private cwd: string;
  constructor(private bin: string, scratchDir: string, private model?: string) {
    super();
    this.cwd = path.join(scratchDir, 'llm-scratch');
    fs.mkdirSync(this.cwd, { recursive: true });   // neutral cwd: no repo CLAUDE.md / settings leak into prompts
  }
  async complete(req: LlmRequest): Promise<LlmResponse> {
    // lean: no user settings / MCP servers / skills / browser integration — they would be re-sent as ~38k tokens of context on every single call
    const args = ['-p', '--output-format', 'json', '--tools', '', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disable-slash-commands', '--no-chrome', '--system-prompt', req.system];
    if (this.model) args.push('--model', this.model);
    const r = await execFileSafe(this.bin, args, { cwd: this.cwd, input: req.prompt, timeoutMs: req.timeoutMs ?? 300_000 });
    if (r.timedOut) throw new Error(`claude CLI timed out (${req.purpose})`);
    let parsed: any;
    try { parsed = JSON.parse(r.stdout); } catch { throw new Error(`claude CLI returned non-JSON (code ${r.code}): ${(r.stdout + r.stderr).slice(0, 400)}`); }
    if (parsed.is_error) throw new Error(`claude CLI error: ${String(parsed.result).slice(0, 400)}`);
    const u = parsed.usage ?? {};
    return {
      text: String(parsed.result ?? ''),
      costUsd: parsed.total_cost_usd ?? 0,
      usage: { inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0), outputTokens: u.output_tokens ?? 0 },
    };
  }
}
