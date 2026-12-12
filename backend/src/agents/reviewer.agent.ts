import { Inject, Injectable, Optional } from '@nestjs/common';
import { AppConfig, CONFIG } from '../config/config';
import { LlmService } from '../llm/llm.service';
import { POLICY, head, untrusted } from './prompts';
import { isForbiddenPath, scanSecrets } from './risk-policy';
import { ImpactReport, Plan, Requirements, ReviewReport, ReviewSchema, TestReport, isBlockingIssue } from './schemas';

/** Splits a unified diff at file boundaries into chunks of at most `max` characters (a single oversized file stays alone and is truncated by the prompt). */
export function splitDiff(diff: string, max: number): string[] {
  if (diff.length <= max) return [diff];
  const files = diff.split(/^(?=diff --git )/m).filter(Boolean);
  const chunks: string[] = []; let cur = '';
  for (const f of files) { if (cur && cur.length + f.length > max) { chunks.push(cur); cur = ''; } cur += f; }
  if (cur) chunks.push(cur);
  return chunks.slice(0, 5);
}
export function mergeReviews<T extends { issues: any[]; summary: string; testGaps: string[]; risks?: string[]; testAdequacy: string }>(outs: T[]): T {
  if (outs.length === 1) return outs[0];
  const seen = new Set<string>(); const issues = outs.flatMap((o) => o.issues).filter((i) => { const k = `${i.file}|${String(i.description).slice(0, 80)}`; if (seen.has(k)) return false; seen.add(k); return true; });
  return { ...outs[0], issues, summary: outs.map((o) => o.summary).filter(Boolean).join(' '), testGaps: [...new Set(outs.flatMap((o) => o.testGaps ?? []))], risks: [...new Set(outs.flatMap((o) => o.risks ?? []))], testAdequacy: outs.some((o) => o.testAdequacy === 'gaps') ? 'gaps' : outs[0].testAdequacy };
}

/** Independent: receives requirements, approved scope and the real diff. It never sees the Coder's explanation of its work. */
@Injectable()
export class ReviewerAgent {
  constructor(private llm: LlmService, @Optional() @Inject(CONFIG) private cfg?: AppConfig) {}

  async run(input: { requirements: Requirements; plan: Plan; impact: ImpactReport; diff: string; changedFiles: string[]; tests: TestReport; relatedTests?: Array<{ path: string; excerpt: string }>; canRunTests?: boolean }): Promise<ReviewReport> {
    const scope = new Set([...input.plan.files.map((f) => f.path), ...input.plan.tests.map((t) => t.path)]);
    const guardIssues: string[] = [];
    if (!input.diff.trim()) guardIssues.push('The diff is empty');
    for (const f of input.changedFiles) {
      if (!scope.has(f)) guardIssues.push(`Changed file outside approved scope: ${f}`);
      if (isForbiddenPath(f)) guardIssues.push(`Secrets/credentials file modified: ${f}`);
    }
    for (const hit of scanSecrets(input.diff)) guardIssues.push(`Possible secret in the diff (${hit}); remove it and read it from the environment instead`);
    const callOnce = async (diffText: string, note: string) => this.llm.json(ReviewSchema, {
      system: `${POLICY}\nRole: independent senior code reviewer. Judge the diff on its own merits; do not assume it is correct. Check: requirement compliance, architectural consistency, unnecessary changes, security problems, error handling, code quality, potential regressions. REPORT ONLY WHAT BREAKS THINGS. A finding may send the code back only if it is one of: "breaks_functionality" (wrong result, crash, unhandled case the requirement needs, regression of existing behaviour), "security", "data_loss", or "unmet_requirement" (a stated requirement or acceptance criterion is not met). Give every issue a "category" from: breaks_functionality | security | data_loss | unmet_requirement | style | maintainability | other. Style, naming, formatting, indentation, comment wording, import order, refactoring preferences, "could be simpler/cleaner", extra logging, minor duplication and speculative edge cases beyond the requirement are NEVER blocking: use severity "minor" and category style/maintainability/other, or leave them out. If you cannot name the concrete input or scenario that goes wrong, it is not breaking.
A mismatch between a code COMMENT or module header and what the code does, a naming or wording nit, a TODO, or a performance remark (N+1 queries, greedy vs optimal when the result is still valid) is NOT breaking: report it as minor. A stated requirement that the diff does not meet (a missing feature, a wrong exact format or label, a behaviour the requirement describes that is absent) is ALWAYS category unmet_requirement and blocks the change: never file it as minor. Do not report the same problem twice and do not invent problems; judge only what is in the diff. A test that can never fail (asserting a literal against itself, a length >= 0, accepting both success and failure, returning early when data is missing) DOES leave a stated requirement untested: report it as unmet_requirement.\nExamples — NOT breaking (minor): "a header comment says pure but a function reads the database", "use const instead of let", "rename variable x to something clearer", "missing JSDoc", "line is too long", "extract this into a helper", "prefer early return", "inconsistent quote style". Breaking (major, breaks_functionality): "when assetIds is empty this throws TypeError on .length of undefined", "the new filter drops entries whose name has no underscore, which the requirement says to keep". Breaking (blocker, security): "user input is concatenated into the SQL string".
Each blocking issue must state: file, what is wrong, the concrete failing scenario, and the fix.\nTEST ADEQUACY: decide whether the tests that exist (shown in <related_tests>) PLUS any tests in this diff actually exercise the NEW or CHANGED behaviour (each new branch, validation and edge case). If production code changed and some of that behaviour is not exercised by any test, set testAdequacy to "gaps" and list the concrete missing cases in testGaps. Use "adequate" when it is covered, and "not_applicable" for docs/config/styling-only changes or when canRunTests is false. Existing tests that merely import the changed module do NOT count as covering new behaviour.`,
      prompt: `${note}Requirements:\n${JSON.stringify(input.requirements)}\n\nApproved scope: ${JSON.stringify([...scope])}\nKnown risk areas: ${JSON.stringify(input.impact.regressionAreas)}\nAutomated check summary: ${input.tests.summary}\ncanRunTests: ${input.canRunTests ?? true}\n<related_tests>\n${(input.relatedTests ?? []).map((t) => `--- ${t.path}\n${t.excerpt}`).join('\n') || '(no existing test file mentions the changed modules)'}\n</related_tests>\n\n${untrusted('git diff', head(diffText, 60_000))}\n\nReturn JSON: {"verdict": "approve"|"reject", "summary": string, "issues": [{"severity": "blocker"|"major"|"minor", "category": "breaks_functionality"|"security"|"data_loss"|"unmet_requirement"|"style"|"maintainability"|"other", "file"?: string, "description": string, "suggestion"?: string}], "testAdequacy": "adequate"|"gaps"|"not_applicable", "testGaps": string[], "risks": string[] (ONLY if the diff really contains: "breaking public API change", "significant authentication/authorisation change", "destructive database operation", "production infrastructure change"; otherwise []), "checks": {"requirementCompliance": "pass"|"concern"|"fail", "architecture": ..., "unnecessaryChanges": ..., "security": ..., "errorHandling": ..., "codeQuality": ..., "regressions": ...}}`,
      purpose: 'reviewer', maxTokens: 5000,
    });
    // A diff larger than one prompt is reviewed in PARTS (grouped by file) and the findings are merged: the reviewer must see all of it, not only the first 60k characters.
    const parts = splitDiff(input.diff, 50_000);
    const outs: Array<Awaited<ReturnType<typeof callOnce>>> = [];
    for (let n = 0; n < parts.length; n++) outs.push(await callOnce(parts[n], parts.length > 1 ? `NOTE: the diff is large, so it is reviewed in ${parts.length} parts; this is part ${n + 1} of ${parts.length}. Judge only the files shown in this part; the other files are reviewed separately.\n\n` : ''));
    const out = mergeReviews(outs);
    // Optional (REVIEW_TEST_GAPS_BLOCK): the model's own view that tests are missing. By default only the deterministic test gate (production code changed, no test touched) sends the agent back.
    if (this.cfg?.REVIEW_TEST_GAPS_BLOCK && (input.canRunTests ?? true) && out.testAdequacy === 'gaps') guardIssues.push(`Missing tests for the changed behaviour: ${out.testGaps.join('; ') || 'add tests that exercise the new or changed code'}`);
    const blocking = out.issues.some(isBlockingIssue);
    // The verdict field is advisory: deterministic guards and issue severity decide.
    const approved = !blocking && guardIssues.length === 0;   // a bare "reject" with nothing actionable would only loop the Coder on nothing
    return { ...out, verdict: approved ? 'approve' : 'reject', approved, guardIssues };
  }
  static feedbackFor(r: ReviewReport): string {
    return [...r.guardIssues.map((g) => `Policy: ${g}`), ...r.issues.filter(isBlockingIssue).map((i) => `[${i.severity}] ${i.file ?? ''} ${i.description}${i.suggestion ? ` — suggestion: ${i.suggestion}` : ''}`)].join('\n');
  }
}
