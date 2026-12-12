# AI Software Factory

A multi-agent system that analyses, modifies, tests, reviews and publishes changes to existing git repositories — built around a
**lazy, branch-aware, hash-verified repository knowledge engine** (AST chunks + LLM semantics + pgvector embeddings) so each request
indexes only the code it touches and reuses everything still valid.

* **Backend**: NestJS · TypeScript · PostgreSQL + **pgvector** · Prisma · ts-morph · local or OpenAI-compatible embeddings · Claude (Anthropic API *or* local Claude Code CLI) · git CLI
* **Frontend**: Next.js · React · Tailwind (live updates over Server-Sent Events)
* Design details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

## Quick start

Requires **Node ≥ 20** (`nvm use` picks 24 from `.nvmrc`) and git. PostgreSQL **with pgvector**: Docker (`docker compose up -d`, uses the
`pgvector/pgvector` image) *or* the bundled embedded Postgres, for which `scripts/build-pgvector.sh` compiles pgvector once (needs `clang`+`make`).

```bash
npm run install:all                       # root + backend + frontend deps
npm run db                                # terminal 1: embedded Postgres on :54329   (or: docker compose up -d)
scripts/build-pgvector.sh                 # embedded Postgres only, once (skip with Docker)
cd backend && npx prisma migrate deploy   # create tables
npm run backend                           # terminal 2 (from repo root): API on :4000
npm run frontend                          # terminal 3: UI on :3000
node scripts/make-demo-repos.mjs          # optional: two demo repos with bare remotes in .data/demo
```

Configuration is in `backend/.env` (see `.env.example`). The LLM provider is pluggable:

| `LLM_PROVIDER` | needs | notes |
|---|---|---|
| `claude-cli` (default) | `claude` binary logged in | text-only: all tools disabled, never edits files itself |
| `anthropic` | `ANTHROPIC_API_KEY` | Messages API, model from `ANTHROPIC_MODEL` |

Embeddings are a separate provider: `EMBEDDING_PROVIDER=local` (default; `Xenova/all-MiniLM-L6-v2` via ONNX, 384-d, downloaded once to
`.data/models`, no key) or `openai` (OpenAI-compatible `/embeddings`, forced to 384 dims; **not exercised by the tests** — needs a key).
The vector column is `vector(384)`: switching to a different dimensionality needs a migration.

## Using it
1. **+ Add** a repository by its **git remote URL**. The factory keeps its own private clone (using your existing git/SSH credentials), so changes to your own folders never interfere. 2. Select it, type a requirement, **Run**.
3. Watch the 10 stages live. Approve/reject when the factory asks. The **Context index** tab shows files, hashes, snapshots;
**Metrics** compares context reuse across tasks. Scripts: `scripts/demo.mjs` (drive the API), `scripts/show-task.sh`.

## How the pieces fit
`Coordinator` is the only component that sequences agents. Flow: **lock → repo sync (+ `git ls-remote` freshness probe) → researcher →
requirements → planner → impact/risk (+approval) → [coder → tester → reviewer]\* → publisher → context sync → report → unlock.**

* One task at a time globally (atomic DB lock, FIFO queue). Each task runs in its own `git worktree`; the user's checkout is
  only touched by a final fast-forward and never when dirty. Indexing reads **git objects at a commit**, never the working tree.
* **Lazy knowledge engine** (see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)): registration builds only a cheap per-branch
  inventory (files, SHA-256 hashes, AST symbols, dependency graph). Chunks, LLM semantics and embeddings are created **only for code a
  requirement touches**, then reconciled (not rebuilt) as files change. Semantics/embeddings are content-addressed, so renames,
  reverts, line shifts and identical code on another branch cost nothing.
* **Hybrid retrieval**: keyword/symbol match + pgvector similarity + AST dependency expansion + LLM file selection → ranked,
  de-duplicated, token- and chunk-bounded package (`direct` / `indirect` / `informational`), each chunk with source reference and *why*.
* **Durable indexing jobs** (`indexing_jobs`): idempotent (`dedupeKey`), claimed with `FOR UPDATE SKIP LOCKED`, leased, retried with
  backoff, recovered after a crash. Publisher-triggered `push_sync` applies the real diff **atomically** and activates the snapshot
  only on success; failures keep the last known-good snapshot, which stays the only thing served.

## Agent mode (default) — the way Claude Code works, inside the factory's gates
`AGENT_MODE=agent` replaces the Requirements → Planner → Impact → Coder chain of separate JSON calls with **one tool-using agent loop** (the local
`claude` CLI) that explores with Grep/Read, edits, and runs the project's own tests in the isolated work area, resuming the same session (prompt-cached)
when the factory's checks find a problem. Around it the factory stays deterministic: readiness check first, forbidden/secret files removed,
risky paths/new dependencies/credentials gated **on the actual diff**, our own classified test run, an independent review (one model call), then publish.
The agent may stop and ask a question (`NEEDS_INPUT`) only when a decision can't be safely assumed. `AGENT_MODE=pipeline` keeps the old staged flow.

Lean by design: the CLI is started with no user settings, no MCP servers, no skills and a fixed tool list (it otherwise re-sends ~38k tokens of tool
definitions every turn), and may only run read-only git plus the project's own test/lint/typecheck/build scripts. `AGENT_MAX_BUDGET_USD` caps one run.
Measured on one small task (same requirement, identical repos): agent mode 36 s, $0.22, 2 model calls; pipeline mode 94 s, $0.25 (excluding untracked
indexing calls), 10 calls. One task is an anecdote, not a benchmark; larger repos make the agent explore more.

## Branch flow
Each task starts from the **source branch** you pick (default: the repo's default branch), fetched fresh from its remote, and pushes a **new** branch
`factory/<short-title>-<id>` with a plain, non-forced push. The source branch is never modified. (`PUBLISH_MODE=direct` restores the old
fast-forward-and-push behaviour; `BRANCH_PREFIX` changes the prefix.) After a task completes, **Apply to other branches…** queues one sync task per
chosen branch: fetch it fresh, create `<work-branch>-to-<target>` from it, cherry-pick the commit, let the model resolve any conflicts
(validated: no markers left), then run tests + independent review before pushing. A change the target already contains, a modify/delete
conflict, or a resolution that still has markers stops that branch without pushing. Registering by local path remains possible through the API
(used by the tests) but the UI offers URL cloning only.

## Tests
`cd backend && npm test` (one Jest process per spec file) — 42 tests against a dedicated `factory_test` database (truncated each run), **real pgvector and the real local embedding model**, real git repos/remotes and
real test processes. The *LLM* is a clearly-labelled scripted double (`test/support/scripted-llm.ts`); embeddings are never faked — failures
are injected by wrapping the real provider (`FlakyEmbedder`). Covered: lazy first indexing, embedding reuse,
modified/added/deleted/renamed symbols, line shifts, unrelated changes, push-triggered sync, embedding failure + restart recovery,
duplicate jobs, branch isolation/divergence/merge, remote probe, never-stale retrieval, lock sequencing, approval
gates, retries/exhaustion, dirty tree, diverged history, push rejection, cancellation, force-push impossibility, path traversal.

## Safety model
No shell is ever spawned (argument arrays only). The Coder returns structured edits that deterministic code validates (path
containment, approved file scope, exact-match replacements, no secrets) and applies inside the task worktree. The Tester runs only
`npm run test|lint|typecheck|build` / local `tsc`. Force-push and `reset --hard` are impossible through the git wrapper. Repository
content is wrapped as untrusted data in every prompt. Risky changes (infra files, migrations, destructive DB wording, new
dependencies, breaking APIs, significant auth changes) require human approval — the file-pattern rules are a deterministic floor
the model cannot lower. Nothing is ever deployed.

## Known limitations (MVP, deliberate)
* AST chunks/symbols/graph: **TypeScript/JavaScript only**. Other languages get one module-level chunk (whole file) plus file-level semantics.
* Call resolution is static and heuristic (imports, `this.x.y()` via declared types, DI constructor params); no dynamic dispatch, `require()`,
  or tsconfig path aliases beyond `@/` → `src/`.
* A renamed symbol keeps its semantics and stable identity but is **re-embedded** (its name is part of the embedded text, by design).
* Chunk ranking weights are heuristic and untuned: every chunk of an LLM-selected file gets a selection bonus, so loosely related chunks of a
  selected file can rank as `direct`. Limits (`MAX_CONTEXT_CHUNKS`, `CONTEXT_TOKEN_BUDGET`) bound the damage.
* Pre-task freshness uses `git ls-remote` (one cheap round-trip); it detects remote movement but the factory still needs a fetch to read new commits.
* One indexing worker per process (jobs are safe across processes, but throughput is serial). Cancellation of an in-flight job is not supported.
* The Tester runs the target repo's own scripts and never runs `npm install`; approvals live in the running process (a restart fails in-flight tasks).
* Token counts are shown only where the provider reports usage; embedding "cost" is counts and milliseconds, not money.
