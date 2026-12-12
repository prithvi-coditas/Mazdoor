import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AppConfig, CONFIG } from '../config/config';
import { execFileSafe } from '../common/exec';
import { resolveInside } from '../git/path-safety';
import { ChatHttpError, ChatMessage, ChatTool, OpenAiChatClient } from '../llm/openai-chat.client';
import { usageStore } from '../llm/llm.types';
import { AgentRunInput, AgentRunResult, CodeAgentRunner } from './code-agent.runner';
import { applyEdit } from './edit-apply';
import { isForbiddenPath } from './risk-policy';

const TOOLS: ChatTool[] = [
  { type: 'function', function: { name: 'list_files', description: 'List files in the repository (tracked and new). Optional path prefix to narrow it.', parameters: { type: 'object', properties: { path: { type: 'string', description: 'directory or path prefix, e.g. src/modules' } } } } },
  { type: 'function', function: { name: 'grep', description: 'Search file contents with a regular expression. Returns file:line:text matches.', parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string', description: 'optional directory or file to search in' } }, required: ['pattern'] } } },
  { type: 'function', function: { name: 'read_file', description: 'Read a file. Long files are returned in parts: use start_line/end_line to continue.', parameters: { type: 'object', properties: { path: { type: 'string' }, start_line: { type: 'integer' }, end_line: { type: 'integer' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'edit_file', description: 'Replace text in an existing file. old_text must be copied exactly from the file and match exactly ONE place (include surrounding lines if needed). Prefer this for every change to an existing file.', parameters: { type: 'object', properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } }, required: ['path', 'old_text', 'new_text'] } } },
  { type: 'function', function: { name: 'write_file', description: 'Create a NEW file (or fully replace a small one) with the given content.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } },
  { type: 'function', function: { name: 'run_check', description: 'Run one of the allowed project commands (tests, typecheck, build, git diff/status). Returns the exit code and the end of the output.', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } },
];

const TEXT_PROTOCOL = (allowed: string[]) => [
  'TOOLS. To use a tool, reply with ONE OR MORE blocks like this and nothing else, then wait for the result:',
  '```tool', '{"tool": "<name>", "args": { ... }}', '```',
  'Tools: list_files{path?}, grep{pattern, path?}, read_file{path, start_line?, end_line?}, edit_file{path, old_text, new_text}, write_file{path, content}, run_check{command}.',
  `Allowed run_check commands start with: ${allowed.join(' | ')}.`,
  'When you are completely finished, reply WITHOUT a tool block.',
].join('\n');

const NATIVE_NOTES = (allowed: string[]) => `TOOLS: use the provided functions to explore, edit and check. edit_file replaces text that must match exactly once. Allowed run_check commands start with: ${allowed.join(' | ')}. When you are completely finished, reply without calling a tool.`;

const SHELL_META = /[;&|`$<>\\\n\r(){}]/;
const MAX_OUT = 3500;
const READ_TOOLS = new Set(['list_files', 'grep', 'read_file']); const WRITE_TOOLS = new Set(['edit_file', 'write_file']);
const tailOf = (s: string, n = MAX_OUT) => (s.length > n ? `…[${s.length - n} earlier characters omitted]\n${s.slice(-n)}` : s);

/** Quote-aware split of a command line into argv (no shell is ever involved). */
export function splitCommand(cmd: string): string[] | null {
  const out: string[] = []; let cur = ''; let q: string | null = null; let has = false;
  for (const ch of cmd.trim()) {
    if (q) { if (ch === q) q = null; else cur += ch; }
    else if (ch === '"' || ch === "'") { q = ch; has = true; }
    else if (/\s/.test(ch)) { if (cur || has) { out.push(cur); cur = ''; has = false; } }
    else cur += ch;
  }
  if (q) return null; if (cur || has) out.push(cur); return out;
}

/**
 * The tool-using coding agent for ANY model behind an OpenAI-style endpoint. Same contract as the Claude CLI runner, so the Coordinator,
 * Tester and Reviewer cannot tell the difference. The model only PROPOSES tool calls; every read, search, edit and command is validated and
 * executed by this class, inside the task worktree, under the same deny/allow rules as the CLI runner.
 */
@Injectable()
export class LlmToolAgentRunner extends CodeAgentRunner {
  private sessions = new Map<string, ChatMessage[]>();
  private textMode: boolean;
  private _client?: OpenAiChatClient;
  constructor(@Inject(CONFIG) private cfg: AppConfig) { super(); this.textMode = cfg.LLM_TOOL_CALLING === 'text'; }
  /** Built on first use: with the default Claude CLI setup this runner exists but is never asked for, so missing LLM_* settings must not matter. */
  private get client() { return (this._client ??= new OpenAiChatClient(this.cfg)); }

  async run(i: AgentRunInput): Promise<AgentRunResult> {
    const sessionId = i.resumeSessionId && this.sessions.has(i.resumeSessionId) ? i.resumeSessionId : randomUUID();
    const denials: AgentRunResult['denials'] = []; const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const history = this.sessions.get(sessionId) ?? [{ role: 'system', content: '' }];
    const system = () => `${i.systemAppend}\n\n${this.textMode ? TEXT_PROTOCOL(i.allowedBash) : NATIVE_NOTES(i.allowedBash)}`;
    history[0] = { role: 'system', content: system() };
    history.push({ role: 'user', content: i.prompt });
    this.sessions.set(sessionId, history); if (this.sessions.size > 30) this.sessions.delete(this.sessions.keys().next().value as string);

    const deadline = Date.now() + this.cfg.AGENT_RUN_TIMEOUT_MS; let turns = 0; let resultText = ''; let isError = false; let stopReason = 'end_turn';
    let lastSig = ''; let repeats = 0; let empty = 0; const trace: string[] = []; let reads = 0; let edits = 0; let noWriteNudges = 0; let gatePushes = 0; let netRetries = 0; const editsByPath = new Map<string, number>();
    for (; turns < this.cfg.AGENT_MAX_TURNS;) {
      if (i.signal?.aborted) throw new Error('Cancelled');
      if (Date.now() > deadline) { isError = true; stopReason = 'timeout'; resultText = resultText || 'Stopped: the agent run exceeded its time limit.'; break; }
      this.fit(history);
      let res;
      try { res = await this.client.chat({ messages: history, tools: this.textMode ? undefined : TOOLS, maxTokens: this.cfg.AGENT_MAX_REPLY_TOKENS, timeoutMs: Math.max(30_000, Math.min(300_000, deadline - Date.now())), signal: i.signal }); }
      catch (e: any) {
        // a server that does not understand native tool calls: switch to the text protocol once and retry this turn
        if (!this.textMode && this.cfg.LLM_TOOL_CALLING === 'auto' && e instanceof ChatHttpError && (e.status === 400 || e.status === 422) && /tool|function/i.test(e.message)) { this.textMode = true; history[0] = { role: 'system', content: system() }; continue; }
        // a dropped connection / timeout / overloaded endpoint is not the end of a long run: wait and retry the SAME turn (nothing is lost, the work area is intact)
        const transient = e instanceof ChatHttpError ? (e.status === 429 || e.status >= 500) : /fetch failed|timed out|ECONN|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket|network|terminated|other side closed/i.test(String(e?.message ?? e));   // configuration errors are NOT transient
        if (transient && !/Cancelled/.test(String(e?.message)) && netRetries < 8) {
          netRetries++; trace.push(`#${turns} model unreachable (${String(e?.message).slice(0, 60)}): waiting, retry ${netRetries}/8`);
          await new Promise<void>((resolve) => { const tm = setTimeout(resolve, this.cfg.LLM_NET_PAUSE_MS); i.signal?.addEventListener('abort', () => { clearTimeout(tm); resolve(); }, { once: true }); });
          continue;
        }
        throw e;
      }
      turns++; usage.input += res.usage.inputTokens; usage.output += res.usage.outputTokens;
      const calls = res.toolCalls.length ? res.toolCalls.map((c) => ({ id: c.id, name: c.name, raw: c.arguments })) : this.textMode || this.looksLikeToolText(res.content) ? this.parseTextCalls(res.content) : [];
      if (!calls.length) {
        if (!res.content.trim()) { if (++empty >= 4) { isError = true; stopReason = 'empty'; resultText = 'The model returned empty answers.'; break; } history.push({ role: 'user', content: 'Your reply was empty. Continue the task, or finish with a short summary and the COMMIT line.' }); continue; }
        // A model that announces work ("Now I'll write the code...") without calling a tool has not done it. In a FRESH session, before anything was written
        // and without a final COMMIT line or a question, push back instead of accepting that text as the final answer.
        const mustChange = !!i.expectChanges;   // also for RESUMED sessions (correction cycles): there, "I looked and I'm done" with no edit is exactly the failure to push back on
        if ((mustChange || !i.resumeSessionId) && edits === 0 && noWriteNudges < 4 && (mustChange || !/^COMMIT:/m.test(res.content)) && !/^NEEDS_INPUT:/m.test(res.content)) {
          noWriteNudges++; history.push({ role: 'assistant', content: res.content });
          history.push({ role: 'user', content: 'You have not changed any file in this step, and text without a tool call changes nothing. The checks above are still failing because of what is missing. Do not explain: call write_file or edit_file NOW (one call per file), then run the tests.' });
          continue;
        }
        // FINISH GATE: the model says it is done. The factory checks the deliverables it was given; missing ones send it back in the SAME session.
        if (i.finishGate && gatePushes < this.cfg.FINISH_GATE_MAX) {
          let unmet: string[] = []; try { unmet = await i.finishGate(); } catch { /* a broken gate never blocks */ }
          if (unmet.length) {
            gatePushes++; trace.push(`#${turns} finish-gate => ${unmet.length} missing`);
            history.push({ role: 'assistant', content: res.content });
            history.push({ role: 'user', content: `You are NOT done yet. These deliverables are still missing:\n${unmet.map((u) => `- ${u}`).join('\n')}\nContinue now: create or edit the files for them (one call per file), run the tests, and reply with your final summary and the COMMIT line only when every item exists.` });
            continue;
          }
        }
        history.push({ role: 'assistant', content: res.content }); resultText = res.content; break;
      }
      const native = res.toolCalls.length > 0;
      history.push(native ? { role: 'assistant', content: res.content || null, tool_calls: calls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.raw } })) } : { role: 'assistant', content: res.content });
      const textResults: string[] = [];
      for (const c of calls) {
        const sig = `${c.name}:${c.raw}`; repeats = sig === lastSig ? repeats + 1 : 0; lastSig = sig;
        const isRead = READ_TOOLS.has(c.name); let refused = false;
        let out: string;
        if (repeats >= 2) out = 'You have made this exact call several times with the same result. Change your approach: read a different part of the file, or finish.';
        else if (isRead && reads >= this.cfg.AGENT_READ_BUDGET + edits * 6) {   // exploration is bounded: every edit earns only a few more reads, so the model alternates reading and writing instead of re-reading the repo
          refused = true; denials.push({ tool: c.name, input: `read budget (${this.cfg.AGENT_READ_BUDGET}) used` });
          out = `Refused: you have already used ${reads} read/search calls and made ${edits} edit(s). STOP exploring. Write the next file NOW with write_file / edit_file, using what you already know (make reasonable assumptions and state them in your final reply). Each edit you make earns a few more reads.`;
        } else out = await this.exec(i, c.name, c.raw, denials);
        if (isRead && !refused) reads++;
        if (WRITE_TOOLS.has(c.name) && /^OK/.test(out)) {
          edits++;
          // polishing guard: the same file edited again and again is the main source of wasted turns and tokens
          let p = ''; try { p = String(JSON.parse(c.raw || '{}').path ?? ''); } catch { /* ignore */ }
          if (p) { const n = (editsByPath.get(p) ?? 0) + 1; editsByPath.set(p, n); if (n >= 6 && n % 3 === 0) out += `\n\n[Factory note: you have edited ${p} ${n} times. Stop polishing it: make sure the tests pass, then move to the next missing deliverable or give your final reply.]`; }
        }
        // a gentle, repeated reminder appended to the last result of the turn while nothing has been written
        if (c === calls[calls.length - 1] && turns >= 8 && turns % 6 === 2 && reads > edits * 3 + 6) out += `\n\n[Factory note: ${turns} of ${this.cfg.AGENT_MAX_TURNS} turns used, ${reads} reads, ${edits} edit(s). Stop reading: write the next file now (API route, UI, tests, README), then run the tests.]`;
        trace.push(`#${turns} ${c.name} ${String(c.raw).replace(/\s+/g, ' ').slice(0, 90)} => ${out.split('\n')[0].slice(0, 70)}`);
        if (native) history.push({ role: 'tool', tool_call_id: c.id, content: out }); else textResults.push(`Result of ${c.name}:\n${out}`);
      }
      if (!native) history.push({ role: 'user', content: textResults.join('\n\n') });
      if (turns >= this.cfg.AGENT_MAX_TURNS) { isError = true; stopReason = 'max_turns'; resultText = `Stopped: the agent reached its limit of ${this.cfg.AGENT_MAX_TURNS} turns.`; }
    }
    if (!resultText && !isError) { isError = true; stopReason = 'max_turns'; resultText = `Stopped: the agent reached its limit of ${this.cfg.AGENT_MAX_TURNS} turns.`; }
    const store = usageStore.getStore();
    if (store) { store.calls += turns; store.inputTokens += usage.input; store.outputTokens += usage.output; store.byPurpose.agent = (store.byPurpose.agent ?? 0) + turns; }
    return { sessionId, resultText, turns, costUsd: 0, usage, denials, isError, stopReason, trace };
  }

  // ---------------------------------------------------------------- tools
  private looksLikeToolText(t: string) { return /```tool\b/.test(t) || /^\s*\{\s*"tool"\s*:/m.test(t); }
  private parseTextCalls(t: string): Array<{ id: string; name: string; raw: string }> {
    const out: Array<{ id: string; name: string; raw: string }> = []; const seen = new Set<string>();
    const push = (body: string) => { try { const o = JSON.parse(body); if (o && typeof o.tool === 'string' && !seen.has(body)) { seen.add(body); out.push({ id: `t${out.length}`, name: o.tool, raw: JSON.stringify(o.args ?? {}) }); } } catch { /* not a tool block */ } };
    for (const m of t.matchAll(/```(?:tool|json)?\s*\n?(\{[\s\S]*?\})\s*```/g)) push(m[1]);
    if (!out.length) for (const l of t.split('\n')) if (/^\s*\{\s*"tool"/.test(l)) push(l.trim());
    return out;
  }

  private async exec(i: AgentRunInput, name: string, raw: string, denials: NonNullable<AgentRunResult['denials']>): Promise<string> {
    let a: any; try { a = raw ? JSON.parse(raw) : {}; } catch { return `Error: the arguments were not valid JSON. Send them as a JSON object.`; }
    if (!a || typeof a !== 'object') return 'Error: the arguments must be a JSON object.';
    const deny = (why: string, input: string) => { denials.push({ tool: name, input: input.slice(0, 160) }); return `Refused: ${why}`; };
    const rel = (p: unknown) => String(p ?? '').replace(/^\.\//, '');
    const safe = (p: string, write = false): { abs: string } | { err: string } => {
      let abs: string; try { abs = resolveInside(i.worktree, p); } catch { return { err: deny('that path is outside the repository', p) }; }
      if (!p || isForbiddenPath(p) || /(^|\/)\.git(\/|$)/.test(p)) return { err: deny('secrets, .env files and git internals are off limits', p) };
      if (write && /(^|\/)node_modules(\/|$)/.test(p)) return { err: deny('node_modules is not part of the change', p) };
      return { abs };
    };
    try {
      switch (name) {
        case 'list_files': {
          const prefix = rel(a.path); const r = await execFileSafe('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: i.worktree, timeoutMs: 20_000, signal: i.signal });
          const files = r.stdout.split('\n').filter((f) => f && !isForbiddenPath(f) && (!prefix || f.startsWith(prefix))); const shown = files.slice(0, 300);
          return shown.length ? `${shown.join('\n')}${files.length > shown.length ? `\n…and ${files.length - shown.length} more; narrow with path` : ''}` : 'No files match.';
        }
        case 'grep': {
          const pattern = String(a.pattern ?? ''); if (!pattern) return 'Error: pattern is required.';
          const where = a.path ? rel(a.path) : ''; if (where) { const s = safe(where); if ('err' in s) return s.err; }
          const r = await execFileSafe('git', ['grep', '-n', '-I', '--no-color', '-E', '-e', pattern, '--', ...(where ? [where] : ['.']), ':(exclude).env*', ':(exclude)*.pem'], { cwd: i.worktree, timeoutMs: 30_000, signal: i.signal });
          if (r.code === 1 && !r.stdout) return 'No matches.'; if (r.code !== 0 && r.code !== 1) return `Error: ${(r.stderr || 'search failed').slice(0, 300)}`;
          const lines = r.stdout.split('\n').filter(Boolean).map((l) => (l.length > 220 ? `${l.slice(0, 220)}…` : l)); return `${lines.slice(0, 120).join('\n')}${lines.length > 120 ? `\n…${lines.length - 120} more matches; narrow the pattern or path` : ''}`;
        }
        case 'read_file': {
          const p = rel(a.path); const s = safe(p); if ('err' in s) return s.err;
          if (!fs.existsSync(s.abs) || !fs.statSync(s.abs).isFile()) return `Error: ${p} does not exist or is not a file.`;
          const lines = fs.readFileSync(s.abs, 'utf8').split('\n'); const from = Math.max(1, Math.floor(Number(a.start_line) || 1)); let to = Math.min(lines.length, Math.floor(Number(a.end_line) || from + 399));
          let body = lines.slice(from - 1, to).join('\n'); if (body.length > 24_000) { body = body.slice(0, 24_000); to = from + body.split('\n').length - 1; }
          return `[${p}: lines ${from}-${to} of ${lines.length}]\n${body}${to < lines.length ? `\n[…continues; call read_file with start_line=${to + 1}]` : ''}`;
        }
        case 'edit_file': {
          const p = rel(a.path); const s = safe(p, true); if ('err' in s) return s.err;
          if (!fs.existsSync(s.abs)) return `Error: ${p} does not exist. Use write_file to create a new file.`;
          if (typeof a.old_text !== 'string' || typeof a.new_text !== 'string') return 'Error: old_text and new_text are required strings.';
          const r = applyEdit(fs.readFileSync(s.abs, 'utf8'), a.old_text, a.new_text, p); if (!r.ok) return `Error: ${r.error}`;
          fs.writeFileSync(s.abs, r.content); return `OK: edited ${p}${r.how === 'exact' ? '' : ` (matched ignoring ${r.how === 'whitespace' ? 'trailing whitespace' : 'indentation'})`}.`;
        }
        case 'write_file': {
          const p = rel(a.path); const s = safe(p, true); if ('err' in s) return s.err;
          if (typeof a.content !== 'string') return 'Error: content must be a string.'; if (a.content.length > 400_000) return 'Error: the content is too large for one file.';
          const existed = fs.existsSync(s.abs); fs.mkdirSync(path.dirname(s.abs), { recursive: true }); fs.writeFileSync(s.abs, a.content); return `OK: ${existed ? 'replaced' : 'created'} ${p} (${a.content.split('\n').length} lines).`;
        }
        case 'run_check': {
          const cmd = String(a.command ?? '').trim(); if (!cmd) return 'Error: command is required.';
          const argv = splitCommand(cmd); const ok = argv && !SHELL_META.test(cmd) && i.allowedBash.some((p) => cmd === p || cmd.startsWith(`${p} `));
          if (!ok || !argv) return deny(`only these commands may be run: ${i.allowedBash.join(', ')} (no pipes, redirects or chaining)`, cmd);
          const r = await execFileSafe(argv[0], argv.slice(1), { cwd: i.worktree, env: i.env, timeoutMs: this.cfg.TEST_TIMEOUT_MS, signal: i.signal });
          return `exit code ${r.code}${r.timedOut ? ' (timed out)' : ''}\n${tailOf(`${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`)}`;
        }
        default: return `Error: unknown tool "${name}". Available: list_files, grep, read_file, edit_file, write_file, run_check.`;
      }
    } catch (e: any) { if (i.signal?.aborted) throw new Error('Cancelled'); return `Error: ${String(e.message ?? e).slice(0, 300)}`; }
  }

  // ------------------------------------------------------- context window
  private tokens(m: ChatMessage[]) { return Math.ceil(m.reduce((n, x) => n + ((x as any).content?.length ?? 0) + JSON.stringify((x as any).tool_calls ?? '').length, 0) / 3.5); }
  /** Keep the conversation inside the model's window: shrink the oldest tool output first, then drop the oldest exchanges. */
  private fit(h: ChatMessage[]) {
    const limit = this.cfg.LLM_CONTEXT_TOKENS - 4500; if (this.tokens(h) <= limit) return;
    const keepTail = 6;
    for (let k = 2; k < h.length - 2 && this.tokens(h) > limit; k++) {
      const m: any = h[k]; const isResult = m.role === 'tool' || (m.role === 'user' && k > 2 && /^Result of /.test(m.content ?? ''));
      if (isResult && m.content.length > 240) m.content = '[older tool output removed to save space; call the tool again if you need it]';
    }
    while (this.tokens(h) > limit && h.length > keepTail + 3) { h.splice(2, 1); while (h[2] && h[2].role === 'tool') h.splice(2, 1); }
  }
}
