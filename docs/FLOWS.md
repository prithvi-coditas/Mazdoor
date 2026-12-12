# The two execution flows: Agent mode and Pipeline mode

How a task moves from "requirement submitted" to "branch pushed", what the Coordinator does at each step, what it costs in time and model calls, and what happens when something goes wrong.

**How to read the numbers.** *Measured* = taken from a real run on thevault-be (branch `qa`, Node 24, Claude CLI as the model, cold dependency install, one correction cycle, total 553 s). *Estimated* = derived from call counts; not measured on a real repo. Estimates are marked.

Switch between the flows with `AGENT_MODE=agent|pipeline` in `backend/.env` and restart the backend. Which model does the work is a separate switch (`LLM_PROVIDER`); see section 7.

---

## 1. What is shared by both flows

The Coordinator (`orchestration/coordinator.service.ts`) is a **fixed state machine in code**, not a model. It reads each stage's structured result and follows rules. Only two things differ between the flows: *how the change is produced* (the "Coder" box) and *how much planning happens before it*.

```
 Repo Sync ──► [ produce the change ] ──► Tester ──► Reviewer ──► Publisher ──► (Context Sync)
                      ▲                       │            │
                      └──── correction ◄──────┴────────────┘     (max 3 rounds, with triage)
```

### Orchestration rules (both flows)

| Concern | How it works |
|---|---|
| Single task at a time | A global lock row in Postgres (atomic update) plus an in-process FIFO queue. Other tasks wait. |
| Isolation | Each task works in its own git worktree on a new branch `factory/<slug>-<id>`. The registered clone and the source branch are never edited. |
| Stage clock | Each stage has a time budget that counts *active* work only; waiting for a human pauses it. On expiry the running processes are killed (whole process group) and the stage fails. |
| Cancel | The Cancel button aborts the task's signal; child processes (npm, jest, the model call) are killed. Cleanup always removes the worktree. |
| Human gates | Five kinds: `clarification`, `risk`, `intervention`, `no_tests`, `env_blocked`. The task pauses, nothing is decided on the user's behalf. |
| Correction loop | A failure from the Tester or Reviewer goes back to the Coder with a **brief** (what failed / likely cause / do / do not). Shared budget `MAX_CODER_RETRIES=3`. |
| Triage | Rules classify every failure (code defect, new-test defect, tests missing, tests not run, review findings, environment) and write the brief. Free, no model. |
| Troubleshooter | If the same failure survives a correction (or at the 2nd cycle), **one** small model call (`MAX_DIAGNOSES=2`) finds the root cause, picks the owner (Coder / environment / human) and rewrites the brief. |
| Stagnation | An unchanged failure after a correction is never retried blindly: troubleshooter first, then the human. |
| Event log | Every step is written to `task_events` and streamed to the UI (SSE). A per-task execution report is stored at the end. |

### Stage 1 — Repository Sync (identical in both flows)

| Step | What happens | Time (measured, cold) |
|---|---|---|
| Fetch + checkout | `git fetch`, fast-forward the clone to the chosen branch, record HEAD and remote SHA | 11 s |
| Node runtime | Read `.nvmrc` / `engines`; pick an installed version, or **install it with nvm** if missing | ~0 s (install adds minutes the first time) |
| Dependencies | Fingerprint = hash of `package.json` + lockfile + Node version. Match → skip. Else `npm ci` / `yarn` / `pnpm` | **~124 s cold, ~0 s warm** |
| Loadability check | Declared dependencies that are installed but cannot be loaded (typically an unbuilt git dependency) are listed | <1 s |
| Readiness | Run typecheck / lint / test **once on the clean source**, classify each as ready / pre-existing failure / environment problem / slow / advisory. Cached per commit | ~40 s cold, ~0 s cached |
| Worktree | Create the task's worktree and branch, link `node_modules` | <1 s |

Cold total measured: **173 s**. On a warm repo (same commit and lockfile) this stage is a few seconds.
No model is called here. If the repo is not ready, the problem is repaired (clean reinstall) or the user is asked **before any tokens are spent**.

### Stage "Tester" (identical in both flows; no model call except acceptance in pipeline mode)

1. Run the detected checks under the repo's Node: typecheck, lint, tests (**scoped to files related to the change** via `--findRelatedTests`), build.
2. Classify each failure: *caused by the change* / *already failing before it* (compared with the readiness baseline) / *environment*.
3. If tests were added, verify they were really executed (a run that prints "no tests found" is flagged).
4. Remove generated artifacts (tsbuildinfo, coverage) and undo lint autofix so they never reach the commit.
5. Gate "tests required": production code changed and no test file added/updated → back to the Coder with the missing-tests brief (or, if no runner exists, "set one up").

Measured per round on thevault-be: tsc 36 s, lint 1 s (unusable config, skipped as advisory), related tests 10 s, **build 62 s**, new-test verification ~11 s → **~120 s per round**.

### Stage "Reviewer" (identical in both flows; one model call)

Input: requirement, scope, the real diff, test results, the existing related tests. Output findings with a **category**. Only `breaks_functionality`, `security`, `data_loss`, `unmet_requirement` at severity blocker/major send the code back; style, naming, formatting and similar are reported but never block. Hard rules (empty diff, file outside scope, secret in diff, missing tests for changed behaviour) are enforced in code. Risks found in the diff (breaking API, auth, destructive DB, infra) require human approval. Measured: 12–14 s.

### Stage "Publisher" (identical in both flows)

Gates are checked in code (tests not failed or explicitly waived, review approved, risk approved, no protected paths without approval). Then: commit in the worktree, **plain push of the new branch** (never forced, source branch untouched). Outcomes: `PUSHED`, `COMMITTED_NOT_PUSHED` (push failed or disabled; commit kept on the local branch), `COMMITTED_LOCAL_ONLY` (no remote). Measured: 11 s. Report generation and worktree cleanup add ~6 s.

---

## 2. Flow A — Agent mode (`AGENT_MODE=agent`, default)

One tool-using agent explores, edits and self-checks in a loop; the Coordinator wraps it with the deterministic stages above.

### Step by step

| # | Stage (UI label) | What happens | Model calls | Time |
|---|---|---|---|---|
| 1 | Repository Sync | See section 1 | 0 | 173 s cold / seconds warm |
| 2 | Researcher | **Light**: builds/reconciles the structural inventory (files, symbols, import graph) and ranks likely starting files by path/symbol keywords (plus similarity if embeddings already exist). No model, no embeddings built | 0 | ~5 s |
| — | Requirements / Planner / Impact | **Skipped** (hidden in the UI). Done inside the agent run | 0 | 0 |
| 3 | Coder (shown as **Agent**) | The agent loop: list/grep/read files → edit or write files → run allowed checks → fix → finish with a summary and `COMMIT: <subject>`. May stop with `NEEDS_INPUT:` to ask one question | 1 session = N turns | 50–60 s measured (4–9 turns) |
| 3a | (Coordinator, after each agent run) | Removes secrets/`.env` files the agent touched; fails if **no files changed**; rebuilds the scope from the real diff; **risk gate on the actual diff** (migrations, auth, infra, new dependencies); if dependencies changed, runs install in the isolated worktree | 0 | seconds (+install if deps changed) |
| 4 | Tester | Section 1 | 0 | ~120 s per round |
| 5 | Reviewer | Section 1 | 1 | 12–14 s |
| 6 | Publisher | Section 1. Commit message comes from the agent's `COMMIT:` line (no extra call) | 0 | 11 s |
| 7 | Context Sync | Skipped in branch mode (source branch index unchanged) | 0 | 0 |

### The agent loop in detail

- **With the Claude CLI** (`LLM_PROVIDER=claude-cli|anthropic`): the CLI is the loop. Lean flags (no user MCP servers/skills, fixed tool list) cut the base context from ~38k to ~17k tokens. Allowed commands are an allow-list (`npm test`, `npx tsc`, `npm run <test|lint|build…>`, `git diff|status|log|show`); secrets and `.git` are denied.
- **With any open-weight model** (`LLM_PROVIDER=openai-compatible`): our own loop (`llm-agent.runner.ts`). The model only *proposes* tool calls (`list_files`, `grep`, `read_file`, `edit_file`, `write_file`, `run_check`); our code validates and applies each one in the worktree. Same allow/deny rules. Exact-once search/replace edits with whitespace tolerance. Turn cap `AGENT_MAX_TURNS=40`, time cap `AGENT_RUN_TIMEOUT_MS=20 min`, old tool output trimmed to fit `LLM_CONTEXT_TOKENS`, plain-text tool protocol if the model has no native function calling. The conversation is kept in memory across correction rounds.

### Correction round in agent mode

Tester or Reviewer fails → triage writes the brief → the **same agent conversation resumes** with the brief (it keeps what it already read) → Tester → Reviewer. Measured: correction agent run 51 s, 4 turns, $0.311.

### Model calls per task (agent mode)

Happy path: 1 agent session + 1 reviewer call = **2 model interactions** (the session itself is several turns). Each correction round adds one resumed agent run + one reviewer call (+ at most 2 troubleshooter calls per task).

---

## 3. Flow B — Pipeline mode (`AGENT_MODE=pipeline`)

Separate planning stages, then a **one-shot Coder** that returns edits as JSON; our code applies them. No tool loop. Better suited to small/weak models, at the price of less adaptivity.

### Step by step

| # | Stage | What happens | Model calls | Time |
|---|---|---|---|---|
| 1 | Repository Sync | Section 1 | 0 | same |
| 2 | Researcher (full) | Builds chunk embeddings on demand for the relevant files with the **local** MiniLM model (no key), hybrid retrieval (keywords + symbols + graph + vectors) from pgvector, then one model call to pick files from a catalog. Output: a bounded context package | 1 (+ semantic descriptions of files not yet indexed: 1 per new file) | estimated 10–60 s first time on a repo; seconds once indexed |
| 3 | Requirements | Turns the request into functional/technical requirements and acceptance criteria. Blocking questions go to the user (up to 3 rounds) | 1 (+1 per clarification round) | estimated 5–40 s |
| 4 | Planner | Plan: files to change, tests, sequence, new dependencies. **Validated against the repo** (files exist, paths are legal); invalid plan → one repair round; blocking questions go to the user | 1 (+1 per repair/clarification) | estimated 10–60 s |
| 5 | Impact & Risk | Model analysis + deterministic policy floor (migrations, auth, infra, destructive DB). Risky → **approval before any code is written** | 1 | estimated 5–30 s |
| 6 | Coder | Receives current contents of the planned files and returns JSON edits: `replace` patches `{search, replace}` for existing files (must match exactly once; whitespace drift tolerated), `write` only for new files, `delete`. Everything is **dry-run in memory first**; any invalid edit (outside plan scope, secret path, no/ambiguous match) is sent back with the exact reason, up to 3 rounds, then the task fails. Valid edits are applied to the worktree | 1 (+ up to 3 repair calls) | estimated 10–90 s (output is patches, not whole files) |
| 7 | Tester | Section 1, plus one model call that judges each acceptance criterion from the diff and check results | 1 | ~120 s checks + estimated 5–20 s |
| 8 | Reviewer | Section 1 | 1 | 12–14 s with Claude CLI; model-dependent |
| 9 | Publisher | Section 1, plus one model call for the commit message (falls back to a template if it fails) | 1 | 11 s + call |
| 10 | Context Sync | Skipped in branch mode | 0 | 0 |

### Model calls per task (pipeline mode)

Happy path: researcher 1 + requirements 1 + planner 1 + impact 1 + coder 1 + acceptance 1 + reviewer 1 + commit message 1 = **8 calls** (more with clarifications, plan repairs, invalid patches). Each correction round adds coder + acceptance + reviewer = 3 calls.

---

## 4. Time and cost

### Measured: agent mode on thevault-be (Claude CLI, cold, 1 correction cycle)

| Phase | Seconds | Notes |
|---|---|---|
| Repo Sync | 173 | fetch 11, `npm ci` ~124 (one-time), readiness ~40 |
| Researcher | ~5 | no model |
| Agent run 1 | 56 | 9 turns, $0.228 |
| Tester round 1 | 121 | tsc 36, tests 10, **build 62**, verification 11 |
| Reviewer 1 | 14 | rejected: missing tests for new behaviour |
| Agent run 2 (correction) | 51 | 4 turns, $0.311 |
| Tester round 2 | 102 | |
| Reviewer 2 | 12 | approved |
| Publisher | 11 | commit + push |
| Report + cleanup | 6 | |
| **Total** | **553** (9.2 min) | **agent cost $0.54** (reviewer calls via CLI not itemised) |

Where the time goes: **Tester ≈ 40%** (the build alone is ~120 s across two rounds), Repo Sync ≈ 31% (but one-time per lockfile), agent ≈ 19%, reviewer ≈ 5%.
A warm re-run of the same repo skips the install: expect ≈ 400 s with one correction, ≈ 280 s with none.

### Estimated: pipeline mode (not measured on a real repo)

Time ≈ Repo Sync + (8 model calls × seconds-per-call of the chosen model) + Tester (~120 s/round on this repo) + publish. With a model answering in 10–40 s per call that is roughly **80–320 s of model time** on the happy path, i.e. about **5–9 min total warm**, similar to agent mode on this repo. Cost depends on the model: free on a self-hosted model; with a paid API, ~8 calls of 3–15k input tokens each.

### Estimated: agent mode on an open-weight model

Each turn resends the conversation, so input tokens grow turn by turn: roughly 5–15 turns × 8–25k tokens = **~60–300k input tokens per run**, small output. Time ≈ turns × seconds-per-call. Cost is $0 inside the app (not tracked for this runner; token counts are recorded).

### Cheap wins not yet built (candidates)

1. Run the **build once at the end** (or only when files that affect the build changed) instead of every round: saves ~60 s per correction.
2. Run typecheck and related tests **in parallel**: saves ~10–35 s per round.
3. Skip the Reviewer call and tests for trivial changes (decided earlier not to build now).

---

## 5. Error analysis

Legend: **Auto** = handled without a human; **Ask** = pauses for the user; **Fail** = task ends FAILED with a clear message and nothing is pushed.

### 5.1 Setup / environment

| Failure | Detected by | Handling |
|---|---|---|
| Required Node version not installed | Node resolver | **Auto**: `nvm install`. If nvm is missing or the install fails → **Ask/Fail** with the exact command to run |
| Dependency install fails (registry, auth, timeout 15 min) | `npm ci` exit/timeout | **Fail** with the install error tail |
| Declared dependency installed but not loadable (unbuilt git dependency) | loadability check, "Cannot find module" analysis | **Auto**: one clean reinstall (runs install scripts, which build git deps) and re-measure; still broken → **Ask** (`env_blocked`: fix and retry / continue anyway / reject) |
| Missing private-registry/git credentials | auth patterns in output | **Ask**, with the diagnosis |
| Lint config unusable for installed ESLint | readiness classification | **Auto**: lint skipped as advisory, the agent is told not to touch it |
| Tests/typecheck already failing on the clean source | readiness baseline | **Auto**: recorded; those failures are never blamed on the change |
| A check is very slow (>2 min in readiness) | per-check cap | **Auto**: recorded as "unverified", does not block |
| A check killed by a signal (out of memory) | exit analysis | Environment problem → repair once → **Ask** |

### 5.2 Producing the change

| Failure | Both flows | Agent mode | Pipeline mode |
|---|---|---|---|
| Model endpoint error | 429/5xx retried 3× with backoff; 4xx (bad key, bad model) fail immediately | same | same |
| Model returns invalid JSON | — | n/a | one repair call that feeds the validation error back |
| Edit cannot be applied | — | the tool returns the reason (not found / matches N places at lines … / closest line) and the model retries | dry-run rejects the whole set, reason sent back, up to 3 rounds, then **Fail** |
| Edit outside the allowed area | secrets, `.env`, `.git`, `node_modules`, outside the repo are always refused | refused tool calls are counted and shown in the log | additionally outside the approved plan scope is rejected |
| Agent changes nothing | **Fail**: "The agent made no changes: <its explanation>" | | "Coder produced no file changes" |
| Agent needs a decision | | `NEEDS_INPUT:` → **Ask** (clarification card with options) | Requirements/Planner raise blocking questions → **Ask** |
| Runaway loop | | 40-turn cap, 20-minute cap, repeated identical call is answered with "change your approach" → **Fail** with the stop reason | n/a (single call) |
| Cancel pressed | process groups killed within seconds; worktree removed; nothing pushed | | |
| Risky change (migration, auth, infra, new dependency) | **Ask** before it can be published; in pipeline mode also before coding starts | gate runs on the **actual diff** after each agent run | gate runs on the plan, then again on the diff |

### 5.3 Verification

| Failure | Detected by | Handling |
|---|---|---|
| Typecheck/build/test fails because of the change | check classification vs baseline | **Auto**: correction round with the failing signatures; triage says whether it is a code defect or a defect in the new test |
| New tests were not executed by the test command | output analysis (explicit "no tests found" only) | **Auto**: brief points at the runner config / file naming |
| Changed code has no tests | deterministic rule | **Auto**: the Coder is sent back to write them; no runner at all → told to set up the lightest standard one |
| Review rejects for a breaking issue | Reviewer categories | **Auto**: correction round with file, problem, scenario, fix |
| Reviewer raises style/naming issues | category not in the blocking set | **Auto**: reported, never blocks |
| Same failure after a correction | failure signature unchanged | **Auto**: troubleshooter re-routes once (code / environment repair / human question); then **Ask** |
| 3 correction rounds used up | counter | **Ask** (grant another round with guidance, or reject) |
| Checks cannot run at all | NOT_RUN / BLOCKED | **Ask** (`no_tests` / `env_blocked`); the report says "not validated", never "passed" |

### 5.4 Publishing

| Failure | Handling |
|---|---|
| A publish gate is not satisfied | not published; the missing gate is reported |
| Push rejected (auth, hook, protection) | `COMMITTED_NOT_PUSHED`: commit kept on the local branch, error shown, never force-pushed |
| No remote / pushing disabled | `COMMITTED_LOCAL_ONLY` / `COMMITTED_NOT_PUSHED` with the reason |
| Source branch moved during the task | irrelevant in branch mode: a new branch is pushed from the original base |

### 5.5 Limits at a glance

`MAX_CODER_RETRIES=3` · `MAX_DIAGNOSES=2` · `AGENT_MAX_TURNS=40` · `AGENT_RUN_TIMEOUT_MS=1,200,000` · `INSTALL_TIMEOUT_MS=900,000` · `TEST_TIMEOUT_MS=300,000` per check · `READINESS_CHECK_TIMEOUT_MS=120,000` · LLM call timeout 300 s · stage budgets count active time only.

### 5.6 Known weak spots (honest list)

1. **Requirement coverage is judged by a model**: on thevault-be the Reviewer passed a fix that did not return asset ids, which the bug asked for. Tests written by the same agent prove the code matches what the agent understood, not what you meant. Keep the human PR review.
2. **The build runs every round** (~60 s each); flaky tests are not detected (a flaky failure looks like a change-caused failure).
3. **JS/TS repos only** (npm/yarn/pnpm, Jest-style output). Other stacks need new toolchain support.
4. **Pipeline mode has not been measured on a real repo**; the open-weight model path (both modes) is tested against a fake OpenAI-protocol server only. Real-model quality (tool-call reliability, patch accuracy, context limits) is unknown until it is run.
5. **The tool-loop conversation lives in backend memory**: a backend restart mid-task starts a fresh conversation for the next round (still works, loses what was read).
6. The app pushes a branch but **does not open a pull request**.

---

## 6. Side by side

| | Agent mode | Pipeline mode |
|---|---|---|
| Who finds the code | the agent, by searching and reading | the Researcher, before coding |
| Who plans | the agent, internally | Requirements + Planner + Impact stages (visible, validated) |
| Model calls, happy path | 1 session (several turns) + 1 review | ~8 single calls |
| Recovers from "wrong file picked" | yes (searches again) | no (never sees the file) |
| Runs checks while coding | yes | no (Tester only) |
| Edit format | tool calls applied by our code | JSON patches applied by our code |
| Best with | strong tool-using models, Claude CLI | small or weak models |
| Human question points | one, any time | requirements, planner, risk (before coding) |
| Tokens per task | higher input (conversation grows each turn) | lower, more predictable |

## 7. Choosing the model and the flow

```
LLM_PROVIDER=claude-cli | anthropic | openai-compatible   # who answers the model calls AND runs the coding step
AGENT_MODE=agent | pipeline                                # which flow
AGENT_RUNNER=auto | claude-cli | llm                       # auto: openai-compatible → our tool loop, else the Claude CLI
```

For an open-weight model set `LLM_PROVIDER=openai-compatible` with `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`, `LLM_CONTEXT_TOKENS`. Start with `AGENT_MODE=agent`; if the model is unreliable at tool loops, switch to `pipeline`. Nothing else changes.
