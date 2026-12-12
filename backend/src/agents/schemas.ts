import { z } from 'zod';

export const RequirementsSchema = z.object({
  functional: z.array(z.string()).default([]),
  technical: z.array(z.string()).default([]),
  acceptanceCriteria: z.array(z.string()).default([]),
  constraints: z.array(z.string()).default([]),
  assumptions: z.array(z.string()).default([]),
  clarifications: z.array(z.object({ question: z.string(), blocking: z.boolean().default(false) })).default([]),
});
export type Requirements = z.infer<typeof RequirementsSchema>;

export const PlanSchema = z.object({
  summary: z.string(),
  files: z.array(z.object({ path: z.string(), action: z.enum(['modify', 'create', 'delete']), reason: z.string().default(''), symbols: z.array(z.string()).default([]) })).default([]),
  apiChanges: z.array(z.string()).default([]),
  tests: z.array(z.object({ path: z.string(), action: z.enum(['create', 'modify']).default('create'), description: z.string().default('') })).default([]),
  sequence: z.array(z.string()).default([]),
  newDependencies: z.array(z.object({ name: z.string(), justification: z.string() })).default([]),
  /** Only for decisions that cannot be safely assumed. When any is blocking, the plan may be left incomplete and the human is asked. */
  clarifications: z.array(z.object({ question: z.string(), options: z.array(z.string()).default([]), blocking: z.boolean().default(true) })).default([]),
});
export type Plan = z.infer<typeof PlanSchema>;

export const ImpactSchema = z.object({
  affectedFiles: z.array(z.string()).default([]),
  affectedSymbols: z.array(z.string()).default([]),
  dependentModules: z.array(z.string()).default([]),
  apiContractChanges: z.array(z.string()).default([]),
  databaseSchemaImplications: z.array(z.string()).default([]),
  affectedTests: z.array(z.string()).default([]),
  regressionAreas: z.array(z.string()).default([]),
  securityImplications: z.array(z.string()).default([]),
  breakingChanges: z.array(z.string()).default([]),
  suggestedTests: z.array(z.string()).default([]),
  riskLevel: z.enum(['low', 'medium', 'high']).default('low'),
  destructiveDatabaseOperation: z.boolean().default(false),
  breakingPublicApi: z.boolean().default(false),
  significantAuthChange: z.boolean().default(false),
  productionInfrastructureChange: z.boolean().default(false),
  otherIrreversibleAction: z.boolean().default(false),
  rationale: z.string().default(''),
});
export type Impact = z.infer<typeof ImpactSchema>;
export interface ImpactReport extends Impact { approvalRequired: boolean; approvalReasons: string[]; deterministic: { dependents: string[]; testsImporting: string[]; policyHits: string[] } }

export const CoderOutputSchema = z.object({
  summary: z.string().default(''),
  edits: z.array(z.object({
    path: z.string(), action: z.enum(['write', 'replace', 'delete']),
    content: z.string().optional(), search: z.string().optional(), replace: z.string().optional(),
  })).default([]),
});
export type CoderOutput = z.infer<typeof CoderOutputSchema>;

/** Only findings in these categories may send a diff back to the Coder. Everything else is reported but never blocks. */
export const BREAKING_CATEGORIES = ['breaks_functionality', 'security', 'data_loss', 'unmet_requirement'];
/** An unmet requirement ALWAYS blocks, whatever severity the model attached to it: a small model downgrades real misses (wrong accessible name, missing editing) to "minor". Other breaking categories block only at major/blocker. */
export const isBlockingIssue = (i: { severity: string; category?: string }) => i.category === 'unmet_requirement' || ((i.severity === 'blocker' || i.severity === 'major') && BREAKING_CATEGORIES.includes(i.category ?? 'other'));

export const ReviewSchema = z.object({
  verdict: z.enum(['approve', 'reject']),
  summary: z.string().default(''),
  issues: z.array(z.object({ severity: z.enum(['blocker', 'major', 'minor']), category: z.enum(BREAKING_CATEGORIES.concat(['style', 'maintainability', 'other'] as any) as [string, ...string[]]).default('other'), file: z.string().optional(), description: z.string(), suggestion: z.string().optional() })).default([]),
  checks: z.record(z.string(), z.enum(['pass', 'concern', 'fail'])).default({}),
  /** Only high-risk characteristics actually present in the diff; any entry requires human approval before publishing */
  risks: z.array(z.string()).default([]),
  /** Do the existing + new tests exercise the NEW or CHANGED behaviour? */
  testAdequacy: z.enum(['adequate', 'gaps', 'not_applicable']).default('not_applicable'),
  testGaps: z.array(z.string()).default([]),
});
export type Review = z.infer<typeof ReviewSchema>;

export const AcceptanceSchema = z.object({ criteria: z.array(z.object({ criterion: z.string(), status: z.enum(['met', 'unmet', 'unverified']), evidence: z.string().default('') })).default([]) });
export const CommitMsgSchema = z.object({ subject: z.string(), body: z.string().default('') });

export interface CheckResult {
  name: string; command: string; status: 'passed' | 'failed' | 'skipped' | 'timeout'; exitCode: number | null; durationMs: number; outputTail: string; reason?: string;
  /** change = caused by this change; preexisting = fails identically at the base commit; environment = cannot work whatever the code is */
  kind?: 'change' | 'preexisting' | 'environment'; diagnosis?: string[]; signatures?: string[]; newSignatures?: string[];
}
export interface TestReport {
  status: 'PASSED' | 'FAILED' | 'NOT_RUN' | 'BLOCKED'; checks: CheckResult[];
  acceptance: Array<{ criterion: string; status: 'met' | 'unmet' | 'unverified'; evidence: string }>;
  relevantTests: string[]; summary: string; executed: number; passedCount: number; failedCount: number; blockedReasons?: string[]; preexistingFailures?: string[];
}
export interface ReviewReport extends Review { approved: boolean; guardIssues: string[] }
