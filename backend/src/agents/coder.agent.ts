import * as fs from 'fs';
import * as path from 'path';
import { Injectable } from '@nestjs/common';
import { GitService } from '../git/git.service';
import { resolveInside } from '../git/path-safety';
import { LlmService } from '../llm/llm.service';
import { ContextPackage } from '../context-engine/retrieval.service';
import { POLICY, head, untrusted } from './prompts';
import { isForbiddenPath } from './risk-policy';
import { applyEdit } from './edit-apply';
import { slimContext } from './planner.agent';
import { CoderOutput, CoderOutputSchema, ImpactReport, Plan, Requirements } from './schemas';

export interface CoderResult {
  summary: string; changedFiles: string[]; edits: Array<{ path: string; action: string }>; repairRounds: number;
  /** agent mode only */
  turns?: number; costUsd?: number; sessionId?: string; denials?: Array<{ tool: string; input: string }>; tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}
type Write = string | null;   // null = delete

/**
 * The Coder never touches git and never runs commands. It returns structured edits that THIS class validates
 * (path containment, plan scope, exact-match replacements) and applies inside the task worktree only.
 */
@Injectable()
export class CoderAgent {
  constructor(private llm: LlmService, private git: GitService) {}

  async run(input: { worktree: string; requirements: Requirements; plan: Plan; impact: ImpactReport; context: ContextPackage; feedback?: string; attempt: number }): Promise<CoderResult> {
    const { worktree, plan } = input;
    const allowed = new Set([...plan.files.map((f) => f.path), ...plan.tests.map((t) => t.path)]);
    const readable = [...allowed].filter((p) => { try { return fs.statSync(resolveInside(worktree, p)).isFile(); } catch { return false; } });
    let budget = 120_000;
    const files = readable.map((p) => { const c = fs.readFileSync(resolveInside(worktree, p), 'utf8'); const slice = head(c, Math.min(40_000, budget)); budget -= slice.length; return untrusted(p, slice); }).join('\n\n');

    let errors: string[] = []; let out: CoderOutput | null = null; let writes = new Map<string, Write>(); let rounds = 0;
    for (; rounds < 3; rounds++) {
      out = await this.llm.json(CoderOutputSchema, {
        system: `${POLICY}\nRole: Coder. Implement the approved plan by returning file edits. Rules: edit ONLY files listed in the plan (files or tests); follow existing code style and conventions; no unrelated refactoring; no new dependencies unless in the plan; never touch secrets or .env files; write real, working code and tests. For EXISTING files return small "replace" edits, never the whole file: "search" is a short exact excerpt (a few lines, copied character for character from the current file, with enough surrounding lines to match EXACTLY ONCE) and "replace" is its new text. Use several replace edits for several places. Use "write" (full content) only for NEW files.`,
        prompt: [
          `Requirements:\n${JSON.stringify(input.requirements)}`,
          `Approved plan:\n${JSON.stringify(plan)}`,
          `Risk/impact notes: ${JSON.stringify({ regressionAreas: input.impact.regressionAreas, securityImplications: input.impact.securityImplications, suggestedTests: input.impact.suggestedTests })}`,
          `Repository context (signatures of related code):\n${JSON.stringify(slimContext(input.context, 'code'))}`,
          `Current contents of files in scope (this is the CURRENT worktree state, including any earlier attempt):\n${files || '(none exist yet)'}`,
          input.feedback ? `Feedback from the previous attempt that you MUST address:\n${input.feedback}` : '',
          errors.length ? `Your previous edits were rejected by the validator; fix them:\n- ${errors.join('\n- ')}` : '',
          `Return JSON: {"summary": string, "edits": [{"path": string, "action": "write"|"replace"|"delete", "content"?: string, "search"?: string, "replace"?: string}]}`,
        ].filter(Boolean).join('\n\n'),
        purpose: `coder.attempt${input.attempt}`, maxTokens: 16000, timeoutMs: 600_000,
      });
      const v = this.validate(worktree, allowed, out);
      errors = v.errors; writes = v.writes;
      if (!errors.length) break;
    }
    if (errors.length) throw new Error(`Coder produced invalid edits after ${rounds + 1} attempts: ${errors.join('; ')}`);
    for (const [p, content] of writes) {
      const abs = resolveInside(worktree, p);
      if (content === null) fs.rmSync(abs, { force: true });
      else { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, content); }
    }
    const status = await this.git.run(worktree, ['status', '--porcelain=v1', '-uall']);
    const changedFiles = status.stdout.split('\n').filter(Boolean).map((l) => l.slice(3).replace(/^"|"$/g, '').split(' -> ').pop()!).filter((p) => !p.startsWith('node_modules'));
    if (!changedFiles.length) throw new Error('Coder produced no file changes');
    return { summary: out!.summary, changedFiles, edits: out!.edits.map((e) => ({ path: e.path, action: e.action })), repairRounds: rounds };
  }

  /** Dry-run all edits in memory; nothing is written unless every edit is valid. */
  validate(worktree: string, allowed: Set<string>, out: CoderOutput) {
    const errors: string[] = []; const writes = new Map<string, Write>();
    if (!out.edits.length) errors.push('No edits were returned');
    for (const e of out.edits) {
      let abs: string;
      try { abs = resolveInside(worktree, e.path); } catch (err: any) { errors.push(err.message); continue; }
      if (isForbiddenPath(e.path)) { errors.push(`Forbidden path (secrets): ${e.path}`); continue; }
      if (!allowed.has(e.path)) { errors.push(`Out of approved scope: ${e.path} (allowed: ${[...allowed].join(', ')})`); continue; }
      const current = writes.has(e.path) ? writes.get(e.path)! : fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
      if (e.action === 'write') { if (typeof e.content !== 'string') errors.push(`write without content: ${e.path}`); else writes.set(e.path, e.content); }
      else if (e.action === 'delete') { if (current === null) errors.push(`delete of non-existent file: ${e.path}`); else writes.set(e.path, null); }
      else {
        if (current === null) { errors.push(`replace in non-existent file: ${e.path}`); continue; }
        if (!e.search) { errors.push(`replace without search text: ${e.path}`); continue; }
        const r = applyEdit(current, e.search, e.replace ?? '', e.path);
        if (r.ok) writes.set(e.path, r.content); else errors.push(r.error);
      }
    }
    return { errors, writes };
  }
}
