# AI Software Factory

Give it a requirement and a git repository. It sets the app up, derives a checklist of deliverables, builds them with a tool-using agent in an
isolated work area, tests and reviews the result, and pushes the commit with its own evidence. It stops and asks a person only for risky
decisions. It works with any OpenAI-compatible model (including open-weight ones) or the Claude CLI / API.

* **Backend**: NestJS · TypeScript · PostgreSQL + **pgvector** · Prisma · ts-morph · git CLI · Playwright (browser check)
* **Frontend**: Next.js · React · Tailwind (live updates over Server-Sent Events)
* **Models**: any OpenAI-compatible endpoint (vLLM, Ollama, OpenRouter, hosted open-weight models), the Anthropic API, or the local Claude CLI
* Design details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · how to run it, start a job and follow it: [INSTRUCTION.md](INSTRUCTION.md)

## How a task flows (current)

1. **Setup, no model.** Sync the repository, pick the Node version, provide pnpm through corepack, install dependencies, create and reset the app's own database
   (a separate `*_test` database for its tests), write the app's `.env`, and run the repo's typecheck and tests on the clean code as a baseline.
2. **Checklist, one small model call.** The requirement becomes a list of deliverables (backend, database, UI, tests, docs, exact texts).
3. **Build, in segments.** A requirement with both backend and UI is built in two segments inside one work area. Each segment is a fresh agent session with a handoff
   built from the files, and a **finish gate**: the agent's "done" is refused until every deliverable has evidence in the change. Tests that cannot fail are rejected before the tester runs.
4. **Check.** Tester (typecheck, lint, tests, build, the new tests in the app that owns them), a real-browser smoke check when frontend files changed, then an independent
   review. A large diff is reviewed in parts, and an unmet requirement always blocks.
5. **Correct.** Any failure goes back to the same agent session with a precise brief, up to four cycles; if it is stuck the factory asks a person.
6. **Publish.** One commit with `FACTORY.md` (deliverables, how it was tested, decisions) and `factory-logs/`, pushed to the tracked branch or a new branch.

If a task dies, its unfinished work is saved as a patch and can be resumed. A task the database no longer shows as active is stopped and can never publish.
Purely additive database migrations are decided by the factory and recorded; anything destructive asks a person.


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
| `openai-compatible` | `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` | any OpenAI-style endpoint; the factory's own tool loop drives the agent. For a **reasoning model** switch its thinking off with `LLM_EXTRA_BODY` / `LLM_STRUCTURED_EXTRA_BODY` (see INSTRUCTION.md) |
| `claude-cli` (default) | `claude` binary logged in | the CLI drives the agent (tools restricted); model calls outside the agent are text-only |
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

## Agent mode (default)
`AGENT_MODE=agent` replaces the staged Requirements → Planner → Impact → Coder chain of JSON calls with **one tool-using agent loop** that explores (list/grep/read),
edits, and runs the project's own tests in the isolated work area, resuming the same session when the factory's checks find a problem. The loop is the factory's
own for OpenAI-compatible models, or the Claude CLI. Around the agent the factory stays deterministic: baseline readiness first, forbidden/secret files and scratch
files removed, risky paths/new dependencies/credentials gated **on the actual diff**, its own classified test run, then the review and publish.

Guards inside the loop: a read budget before the first edit, a finish gate against the checklist, a check that rejects tests that cannot fail, a note when the same file is
edited again and again, retries through network drops, and an automatic "continue" when a run is cut off at its turn limit. The agent may stop and ask a question (`NEEDS_INPUT`)
only when a decision can't be safely assumed. `AGENT_MODE=pipeline` keeps the old staged flow.

Cost: each agent turn re-sends the conversation, so input tokens dominate (a clean full-stack run was about 6.5M input tokens against about 0.1M output). Prompt caching is not
used or measured yet.

## What we measured (small samples, one requirement)
A full-stack requirement (a cargo "Auto plan" feature: planning logic, API, database, and a web UI with exact accessible names) on a pnpm workspace (Fastify API, React web, Postgres),
run on an open-weight model with thinking switched off (`qwen/qwen4-35b-a3b`):

* **One run, whole requirement, no help:** 10-item checklist, 2 segments, 2 correction cycles, about 24 minutes from submit to push, about 6.5M input tokens. Typecheck, tests, build,
  browser check and review all passed.
* **Checked independently** (a separate script against the database's own rule tables): **zero** safety-rule violations, but the planner placed only 5 of about 50 orders (net revenue near
  zero) and the tank accessible name was in the wrong format. The reviewer had listed both as "minor". So the checks guarantee form, not correctness.
* **A fix task from a precise failure report:** about 20 minutes, 3 cycles. Afterwards 118 cargo lines were placed across 14 voyages (3 before), still zero violations, net revenue per
  plan between $185K and $766K, accessible names correct, edits re-check the rules. One gap remained: the approve endpoint accepted a plan with broken rules (the UI blocks it).
* **Total over the whole development session:** about 49.6M input and 0.8M output tokens over 1,413 model calls. About half went to completed tasks and half to failed or cancelled runs.

## Branch flow
Each task starts from the **source branch** you pick (default: the repo's default branch), fetched fresh from its remote, and pushes a **new** branch
`factory/<short-title>-<id>` with a plain, non-forced push. The source branch is never modified. (`PUBLISH_MODE=direct` restores the old
fast-forward-and-push behaviour; `BRANCH_PREFIX` changes the prefix.) After a task completes, **Apply to other branches…** queues one sync task per
chosen branch: fetch it fresh, create `<work-branch>-to-<target>` from it, cherry-pick the commit, let the model resolve any conflicts
(validated: no markers left), then run tests + independent review before pushing. A change the target already contains, a modify/delete
conflict, or a resolution that still has markers stops that branch without pushing. Registering by local path remains possible through the API
(used by the tests) but the UI offers URL cloning only.

## Tests
`cd backend && npm test` (one Jest process per spec file) — about 200 tests in 32 spec files against a dedicated `factory_test` database (truncated each run), **real pgvector and the real local embedding model**, real git repos/remotes and
real test processes. The *LLM* is a clearly-labelled scripted double (`test/support/scripted-llm.ts`); embeddings are never faked — failures
are injected by wrapping the real provider (`FlakyEmbedder`). Covered: lazy first indexing, embedding reuse,
modified/added/deleted/renamed symbols, line shifts, unrelated changes, push-triggered sync, embedding failure + restart recovery,
duplicate jobs, branch isolation/divergence/merge, remote probe, never-stale retrieval, lock sequencing, approval
gates, retries/exhaustion, dirty tree, diverged history, push rejection, cancellation, force-push impossibility, path traversal.

## Safety model
Commands are spawned with argument arrays; the only shell use is a fixed script that installs a missing Node version through nvm. The agent's edits are validated by deterministic code (path
containment, exact-match replacements, no secrets) and applied inside the task worktree. The Tester runs only `npm run test|lint|typecheck|build` / local `tsc`. Dependencies are installed during setup by the
repository's own package manager (`INSTALL_IGNORE_SCRIPTS=true` for untrusted repos). Force-push and `reset --hard` are impossible through the git wrapper. Repository
`npm run test|lint|typecheck|build` / local `tsc`. Force-push and `reset --hard` are impossible through the git wrapper. Repository
content is wrapped as untrusted data in every prompt. Risky changes (infra files, migrations, destructive DB wording, new
dependencies, breaking APIs, significant auth changes) require human approval — the file-pattern rules are a deterministic floor
the model cannot lower. Nothing is ever deployed.

## Known limitations
* **Correctness is not verified independently.** The factory proves a change builds, is complete against its checklist, has real tests and was reviewed. It does not run the finished feature against the
  requirement's own rules. A small model can ship something that passes every check and is still wrong (see "What we measured"). Next step: an acceptance step written from the requirement alone, run on seed data and in the browser.
* The reviewer is the same model as the coder, so it shares its blind spots. One task at a time per factory. Token cost is high because every turn re-sends the history.
* AST chunks/symbols/graph: **TypeScript/JavaScript only**. Other languages get one module-level chunk (whole file) plus file-level semantics.
* Call resolution is static and heuristic (imports, `this.x.y()` via declared types, DI constructor params); no dynamic dispatch, `require()`,
  or tsconfig path aliases beyond `@/` → `src/`.
* A renamed symbol keeps its semantics and stable identity but is **re-embedded** (its name is part of the embedded text, by design).
* Chunk ranking weights are heuristic and untuned: every chunk of an LLM-selected file gets a selection bonus, so loosely related chunks of a
  selected file can rank as `direct`. Limits (`MAX_CONTEXT_CHUNKS`, `CONTEXT_TOKEN_BUDGET`) bound the damage.
* Pre-task freshness uses `git ls-remote` (one cheap round-trip); it detects remote movement but the factory still needs a fetch to read new commits.
* One indexing worker per process (jobs are safe across processes, but throughput is serial). Cancellation of an in-flight job is not supported.
* The Tester runs the target repo's own scripts and never installs anything itself (setup does); approvals live in the running process (a restart fails in-flight tasks).
* Token counts are shown only where the provider reports usage; embedding "cost" is counts and milliseconds, not money.
