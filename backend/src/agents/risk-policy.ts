import { ImpactReport, Impact, Plan } from './schemas';

const INFRA = /(^|\/)(Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|\.github\/workflows\/.*|\.gitlab-ci\.ya?ml|Jenkinsfile|[^/]*\.tf|terraform\/.*|k8s\/.*|kubernetes\/.*|helm\/.*|serverless\.ya?ml|\.circleci\/.*|deploy\/.*|infra(structure)?\/.*)$/i;
const MIGRATION = /(^|\/)(prisma\/migrations\/.*|migrations?\/.*|schema\.prisma|[^/]*\.sql)$/i;
const AUTH = /(^|\/)[^/]*(auth|jwt|rbac|permission|guard|session|passport|oauth|acl)[^/]*$/i;
const SECRET = /(^|\/)\.env(\..*)?$|\.pem$|\.key$|id_rsa/i;
const DESTRUCTIVE_TEXT = /\b(drop\s+(table|column|database|schema)|truncate\s+table|delete\s+from|remove\s+(the\s+)?(table|column)|rename\s+(table|column)|destroy|wipe)\b/i;

export const isForbiddenPath = (p: string) => SECRET.test(p);
export const isInfraPath = (p: string) => INFRA.test(p);
export const isMigrationPath = (p: string) => MIGRATION.test(p);
export const isAuthPath = (p: string) => AUTH.test(p);

/** Deterministic floor for approval requirements. The LLM can add reasons but can never remove these. */
export function policyHits(paths: string[], text: string): string[] {
  const hits: string[] = [];
  for (const p of paths) {
    if (isInfraPath(p)) hits.push(`Production/infrastructure file touched: ${p}`);
    if (isMigrationPath(p)) hits.push(`Database schema/migration file touched: ${p}`);
  }
  if (DESTRUCTIVE_TEXT.test(text)) hits.push('Plan/requirement mentions a destructive database operation');
  return hits;
}

export function buildImpactReport(llm: Impact, plan: Plan, det: { dependents: string[]; testsImporting: string[] }): ImpactReport {
  const planPaths = plan.files.map((f) => f.path);
  const text = `${plan.summary} ${plan.files.map((f) => f.reason).join(' ')} ${plan.sequence.join(' ')}`;
  const hits = policyHits(planPaths, text);
  const reasons: string[] = [...hits];
  if (llm.destructiveDatabaseOperation) reasons.push('Destructive database operation');
  if (llm.breakingPublicApi) reasons.push('Breaking public API change');
  if (llm.significantAuthChange || (llm.riskLevel === 'high' && planPaths.some(isAuthPath))) reasons.push('Authentication/authorisation change with significant security impact');
  if (llm.productionInfrastructureChange) reasons.push('Production infrastructure change');
  if (llm.otherIrreversibleAction) reasons.push('Other high-risk or irreversible action');
  if (plan.newDependencies.length) reasons.push(`Introduces new dependencies: ${plan.newDependencies.map((d) => d.name).join(', ')}`);
  return { ...llm, affectedFiles: [...new Set([...planPaths, ...llm.affectedFiles.filter((f) => det.dependents.includes(f) || planPaths.includes(f))])], approvalRequired: reasons.length > 0, approvalReasons: [...new Set(reasons)], deterministic: { dependents: det.dependents, testsImporting: det.testsImporting, policyHits: hits } };
}

const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ['AWS access key', /AKIA[0-9A-Z]{16}/], ['private key', /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/], ['GitHub token', /gh[pousr]_[A-Za-z0-9]{36,}/],
  ['Slack token', /xox[baprs]-[A-Za-z0-9-]{10,}/], ['Anthropic/OpenAI style key', /sk-(?:ant-)?[A-Za-z0-9_-]{32,}/],
  ['hard-coded credential', /(?:api[_-]?key|secret|token|passw(?:or)?d)\s*[:=]\s*['"][A-Za-z0-9/+_=.-]{20,}['"]/i],
];
/** Scans only ADDED lines of a diff for credentials. Deterministic; the model is never trusted to keep secrets out of a commit. */
export function scanSecrets(diff: string): string[] {
  const added = diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).join('\n');
  return SECRET_PATTERNS.filter(([, re]) => re.test(added)).map(([name]) => name);
}
