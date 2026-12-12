import { z } from 'zod';
import * as fs from 'fs';
import * as path from 'path';

function loadDotEnv() {
  const file = path.resolve(__dirname, '../../.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/\s+#.*$/, '').replace(/^["']|["']$/g, '').trim();
  }
}
loadDotEnv();

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().default(4000),
  FRONTEND_ORIGIN: z.string().default('http://localhost:3000'),
  FACTORY_WORKDIR: z.string().default('./.data/factory'),
  LLM_PROVIDER: z.enum(['anthropic', 'claude-cli', 'openai-compatible']).default('claude-cli'),
  // openai-compatible: any server speaking the OpenAI chat-completions protocol (vLLM, Ollama, OpenRouter, hosted open-weight models)
  LLM_BASE_URL: z.string().default(''),                     // e.g. http://localhost:11434/v1
  LLM_API_KEY: z.string().default(''),
  LLM_MODEL: z.string().default(''),
  LLM_TEMPERATURE: z.preprocess((v) => (v === '' || v === undefined ? undefined : v), z.coerce.number().min(0).max(2).optional()),
  LLM_JSON_MODE: z.string().default('false').transform((v) => v === 'true'),                  // send response_format=json_object for JSON calls (only if the server supports it)
  LLM_CONTEXT_TOKENS: z.coerce.number().int().min(2000).default(32_000),                      // the model's context window; the tool loop trims old output to stay inside it
  LLM_TOOL_CALLING: z.enum(['auto', 'native', 'text']).default('auto'),                       // native = OpenAI tool calls; text = JSON blocks in plain text; auto = try native, fall back to text
  AGENT_RUNNER: z.enum(['auto', 'claude-cli', 'llm']).default('auto'),                        // auto: LLM_PROVIDER=openai-compatible → llm tool loop, otherwise the Claude CLI
  LLM_REASONING_HEADROOM: z.coerce.number().int().min(0).default(8000),               // added to every non-agent call's max_tokens: a reasoning model thinks first, and a small cap would leave an empty answer (you pay only for tokens used)
  FINISH_GATE_MAX: z.coerce.number().int().min(0).default(5),                          // how many times the finish gate may send the agent back for missing deliverables per run
  LLM_NET_PAUSE_MS: z.coerce.number().int().min(0).default(30_000),                   // after the client's own retries are exhausted, the agent loop waits this long and retries the SAME turn (up to 8 times) before it gives up
  AGENT_MAX_REPLY_TOKENS: z.coerce.number().int().min(1024).default(12_000),           // per-reply cap in the agent loop; a REASONING model spends part of it thinking, so it needs headroom or it returns nothing
  LLM_STRUCTURED_EXTRA_BODY: z.string().default(''),                                   // JSON merged ONLY into the factory's structured calls (review, diagnosis...), e.g. {"reasoning":{"enabled":false}}: a reasoning model otherwise thinks for the whole token budget on a big diff and returns no answer
  LLM_EXTRA_BODY: z.string().default(''),                                               // optional JSON merged into every chat request, e.g. {"reasoning":{"effort":"medium"}} for OpenRouter
  AGENT_READ_BUDGET: z.coerce.number().int().min(3).default(30),                         // read/search/list calls allowed before the agent has written anything; then reads are refused until its first edit
  AGENT_MAX_TURNS: z.coerce.number().int().min(1).default(40),
  ANTHROPIC_API_KEY: z.string().optional().default(''),
  ANTHROPIC_MODEL: z.string().default('claude-sonnet-5-5'),
  CLAUDE_CLI_PATH: z.string().default('claude'),
  INSTALL_NODE: z.string().default('true').transform((v) => v === 'true'),   // install a missing Node version with nvm instead of stopping
  MAX_DIAGNOSES: z.coerce.number().int().min(0).default(2),   // escalated troubleshooter calls per correction budget
  MAX_CODER_RETRIES: z.coerce.number().int().min(0).default(3),
  CONTEXT_GENERATION_VERSION: z.coerce.number().int().min(1).default(1),
  INSTALL_DEPS: z.string().default('true').transform((v) => v === 'true'),                 // install dependencies when the lockfile changed
  INSTALL_IGNORE_SCRIPTS: z.string().default('false').transform((v) => v === 'true'),       // false (default): run install scripts, needed to BUILD git dependencies; true: safer for untrusted repos
  REVIEW_TEST_GAPS_BLOCK: z.string().default('false').transform((v) => v === 'true'),    // true: the reviewer's OWN opinion that tests are missing also sends the coder back. Default false: only the deterministic test gate does (no extra model calls)
  BROWSER_CHECK: z.enum(['auto', 'off']).default('auto'),                               // auto: after the tests pass, open the app in Chromium when frontend files changed
  BROWSER_CHECK_BLOCKING: z.string().default('true').transform((v) => v === 'true'),    // page errors seen in the browser send the agent back (bounded by the normal correction budget)
  BROWSER_START_TIMEOUT_MS: z.coerce.number().default(90_000),
  EVIDENCE_FILES: z.string().default('true').transform((v) => v === 'true'),             // commit FACTORY.md and factory-logs/ with every change
  APP_DB_MODE: z.enum(['auto', 'off']).default('auto'),                 // auto: prepare a PostgreSQL database for the TARGET app when it uses one
  APP_DATABASE_URL: z.string().default(''),                              // use this database for the target app instead of docker / the factory's own server
  INSTALL_TIMEOUT_MS: z.coerce.number().default(900_000),
  AGENT_MODE: z.enum(['agent', 'pipeline']).default('agent'),            // agent: one Claude Code–style tool loop; pipeline: legacy Requirements→Planner→Impact→Coder JSON stages
  AGENT_MODEL: z.string().optional().default(''),
  AGENT_MAX_BUDGET_USD: z.coerce.number().default(3),
  AGENT_RUN_TIMEOUT_MS: z.coerce.number().default(2_400_000),        // wall-clock limit for one agent run
  AGENT_TIMEOUT_MS: z.coerce.number().default(300_000),
  REQUIRE_TESTS: z.string().default('true').transform((v) => v === 'true'),                // changed code must come with tests (the agent is sent back to add them)
  READINESS_CHECK_TIMEOUT_MS: z.coerce.number().default(120_000),                       // per readiness command: a slower one is recorded as "unverified (slow)", not waited for
  TEST_SCOPE: z.enum(['related', 'full']).default('related'),                          // related: jest/vitest run only the tests related to the change; full: the whole suite
  READINESS_ENABLED: z.string().default('true').transform((v) => v === 'true'),       // verify the repo's commands work BEFORE any model is called
  READINESS_CHECKS: z.string().default('typecheck,lint,test'),                          // which detected checks the readiness step runs (build is skipped: it usually repeats the typecheck and is the slowest)
  PUBLISH_MODE: z.enum(['branch', 'direct']).default('branch'),   // branch: push a NEW branch (never touches the source branch); direct: legacy fast-forward + push
  BRANCH_PREFIX: z.string().regex(/^[\w.-]+$/).default('factory'),
  ALLOW_PUSH: z.string().default('true').transform((v) => v === 'true'),
  ALLOWED_REPO_ROOTS: z.string().default(''),
  TEST_TIMEOUT_MS: z.coerce.number().default(300_000),
  MAX_CONTEXT_FILES: z.coerce.number().default(12),
  MAX_INDEX_FILE_BYTES: z.coerce.number().default(200_000),
  LLM_CONCURRENCY: z.coerce.number().default(4),
  BOOTSTRAP_SEMANTIC_LIMIT: z.coerce.number().default(0),   // lazy by default: no semantic/embedding work at registration
  EMBEDDING_PROVIDER: z.enum(['local', 'openai']).default('local'),
  EMBEDDING_MODEL: z.string().default('Xenova/all-MiniLM-L6-v2'),
  EMBEDDING_DIMENSIONS: z.coerce.number().default(384),    // must match the vector(384) column
  EMBEDDING_CACHE_DIR: z.string().default('./.data/models'),
  OPENAI_API_KEY: z.string().optional().default(''),
  OPENAI_BASE_URL: z.string().default('https://api.openai.com/v1'),
  MAX_CONTEXT_CHUNKS: z.coerce.number().default(20),
  CONTEXT_TOKEN_BUDGET: z.coerce.number().default(6000),   // estimated tokens (chars/4) of chunk context handed to the Planner
  VECTOR_TOP_K: z.coerce.number().default(30),
  INDEX_JOB_MAX_ATTEMPTS: z.coerce.number().default(3),
  INDEX_LEASE_MS: z.coerce.number().default(120_000),
  INDEX_POLL_MS: z.coerce.number().default(750),
});

/** Every factory setting (PORT, DATABASE_URL, LLM_*, ...) plus the status-board credentials: none of these may reach the TARGET app's commands. */
export const FACTORY_ENV_KEYS: string[] = [...Object.keys(schema.shape), 'FACTORY_FLOOR_URL', 'FACTORY_FLOOR_TOKEN'].filter((k) => !['ANTHROPIC_API_KEY', 'CLAUDE_CLI_PATH'].includes(k));   // the Claude CLI still needs its own key/path

export type AppConfig = z.infer<typeof schema> & { workdir: string; allowedRoots: string[] };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.parse(env);
  const workdir = path.resolve(parsed.FACTORY_WORKDIR);
  const roots = parsed.ALLOWED_REPO_ROOTS.split(',').map((s) => s.trim()).filter(Boolean).map((p) => path.resolve(p));
  return { ...parsed, workdir, allowedRoots: roots.length ? roots : [require('os').homedir(), require('os').tmpdir(), '/private/tmp'] };
}

export const CONFIG = 'APP_CONFIG';
