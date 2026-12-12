# AI Software Factory — Architecture

Modular monolith. `backend/` (NestJS + Prisma + PostgreSQL) and `frontend/` (Next.js + Tailwind).
Git is the source of truth; the context index is *derived* knowledge that is only ever served when verified against a commit.

## Backend folder structure
```
backend/src
  config/                 env-driven config (zod validated)
  database/               PrismaService
  events/                 EventBus (in-proc) + persistence to task_events + SSE controller
  llm/                    LlmProvider interface; AnthropicApiProvider, ClaudeCodeCliProvider, usage tracking
  git/                    GitService (execFile only, no shell), WorktreeService, path safety
  repository-management/  register/list repos, status, validation
  context-engine/
    scanner/              file walk + exclusion rules + language detection
    extractor/            ts-morph AST -> files/symbols/relationships (deterministic)
    semantic/             LLM enrichment (file + symbol semantics, batched, hash-keyed)
    store/                Prisma persistence, snapshots, dedupe
    indexer.service       bootstrap / incremental / resumable indexing
    invalidation.service  hash validation + dependency-aware invalidation
    retrieval.service     hybrid retrieval -> bounded ContextPackage
    sync.service          post-publish context synchronisation
  agents/                 researcher, requirements, planner, impact, coder, tester, reviewer, publisher (pure, typed I/O)
  orchestration/          Coordinator, workflow state machine, FactoryLock, approvals, task queue
  modules/                Nest controllers (repos, tasks, approvals, metrics)
```

## Execution model
* `FactoryLock` = single row in `factory_lock` (atomic compare-and-set via Prisma `updateMany`) + in-process queue.
  A task is `QUEUED` until the scheduler acquires the lock; released in `finally` for success/failure/cancel.
  Boot recovery releases a lock held by a task that is no longer running.
* Each task runs in its own `git worktree` under `FACTORY_WORKDIR/worktrees/<taskId>` on branch `factory/<taskId>`.
* Coordinator is the only component that invokes agents; agents are `(input) => output` with zod-validated JSON.

## Workflow state machine
Task: `QUEUED → RUNNING → (AWAITING_APPROVAL | AWAITING_INTERVENTION) ↔ RUNNING → COMPLETED | FAILED | CANCELLED`.
Stages (10): repo_sync, researcher, requirements, planner, impact, coder, tester, reviewer, publisher, context_sync.
Stage status: `PENDING | RUNNING | COMPLETED | FAILED | AWAITING_APPROVAL | SKIPPED`.
Tester failures → Coder (≤ `MAX_CODER_RETRIES`, default 3); Reviewer rejection → Coder (shared bound).

## Context engine (core)
Three levels: File, Symbol, Relationship. Structure (AST) is stored in `files`/`symbols`/`dependencies`;
semantics (LLM) are stored separately in `context_entries`, keyed by `(scope, target, contentHash, generationVersion)`
so identical content never produces duplicates and a reverted file reuses old semantics.
* Hashing: Node `crypto` SHA-256 only. Symbol `signatureHash` (AST signature) drives dependency-aware invalidation.
* Change classes: **direct** (content hash differs) → re-extract + re-enrich; **structural** (dependents of a file whose exported
  signature hashes changed) → marked `STALE`, re-enriched lazily when retrieved; **semantic-only** (body changed, signatures equal)
  → dependents untouched.
* Snapshots: `BUILDING → VERIFIED | FAILED`. Only a `VERIFIED` snapshot sets `repository.latestIndexedSha`. Updates for a
  snapshot are applied in one DB transaction after all semantics were generated; a failed file keeps its previous entry and
  is flagged `STALE`/`FAILED` and is never served as verified.
* Retrieval: keyword/metadata scoring over names + descriptions → LLM selector on a compact catalog → dependency expansion
  (bounded depth/size) → hash validation → refresh stale → `ContextPackage`.
* Embeddings: `EmbeddingProvider` interface, optional, off by default.

## Safety
execFile-only (no shell); allowlisted git subcommands; Tester commands come only from detected `package.json` scripts / fixed
allowlist, never from LLM text; Coder emits structured file edits that deterministic code applies after path-containment and scope
checks; no force push; dirty tree → `AWAITING_INTERVENTION`; repo content is wrapped as untrusted data in prompts.

## Known limitations (MVP)
AST extraction for TS/JS only (other languages: file-level LLM context, no symbols). Tester runs scripts of the target repo
(needs deps installed in the main checkout; `node_modules` is symlinked into worktrees). Embeddings are an interface only.


---
# Upgrade: lazy, branch-aware chunk index (pgvector)

## Data model (additive migration `20261210000000_branch_chunks_pgvector`)
| Table | Role |
|---|---|
| `branches` | isolation boundary: `(repoId, name)`, `lastIndexedSha`, `activeSnapshotId` (atomic activation), `remoteSha` |
| `files`, `symbols`, `dependencies`, `repository_snapshots`, `context_entries` | now carry `branchId`; `files` unique on `(branchId, path)`; **structural only** (AST + hashes) |
| `code_chunks` | one AST section per row: kind, symbol, parent, lines **and byte offsets**, `sourceHash`, `fileHash` (validated against), `stableId`, `commitSha`, `extractionVersion`; unique `(branchId, filePath, kind, qualifiedName)` and `(branchId, stableId)` |
| `semantic_contexts` | LLM semantics, **content-addressed** by `sha256(sourceHash|promptVersion|kind)`; separate from structure |
| `embeddings` | `vector(384)` + HNSW cosine index, **content-addressed** by `sha256(model|version|text)` — shared across branches because the key *is* the content |
| `indexing_jobs`, `indexing_events` | durable queue: `dedupeKey`, status, attempts, lease, `runAfter`, stats |
| `retrieval_runs` | per-retrieval timing, candidates, selected chunks, token estimate, indexing cost |

## Rules that keep it correct
* **Freshness is derived, never flagged**: a chunk is servable only if `chunk.fileHash == file.contentHash` (and versions match). A changed file
  therefore makes its old chunks unservable automatically; nothing can mark stale chunks valid by merely updating a file hash.
* **Chunk identity** = `(branch, path, kind, qualifiedName)`; `stableId` is a deterministic hash kept through rename/move. Reconciliation matches by
  identity, then pairs leftover removed/added chunks of equal *name-masked* source hash across all changed files (rename / move).
  Class and module chunks hash a *shell* (heritage, properties, member signatures / imports + export list), so a method-body edit re-embeds only the method.
* **Staged generation, atomic activation**: LLM semantics and embeddings are produced first (content-addressed caches are invisible to retrieval),
  then one transaction applies structure + chunk changes + deletions + dependency relink + snapshot `VERIFIED` + `branches.lastIndexedSha`.
  Any failure before that leaves the previous snapshot active; retries reuse the staged semantics/embeddings.
* **Lazy coverage**: `reconcile` job = inventory only (no LLM, no embeddings). `ensure_chunks` = chunks for files a requirement touches.
  `push_sync` = real git diff; only files that already had chunks are reconciled, new files stay inventory-only until relevant.
* **Reads come from git objects** (`ls-tree` + `cat-file --batch` at a commit sha): branch-correct, restart-safe, and uncommitted work is never read or modified.

## Retrieval (Researcher)
1. inventory + fresh chunks of *this branch* → 2. keyword/symbol scoring → 3. query embedding + pgvector search → 4. candidate catalog →
LLM selects files → 5. **on-demand indexing job** for relevant files lacking valid chunks → 6. chunk scoring
`0.5·similarity + 0.25·exact-match + 0.25·selected` → 7. AST dependency expansion (distance 1, bounded; dependency files indexed on demand) →
8. dedupe + `MAX_CONTEXT_CHUNKS` + `CONTEXT_TOKEN_BUDGET` → package of `direct`/`indirect`/`informational` chunks with `file:lines`, offsets, hash,
commit, score parts and a *why* list. Files whose indexing failed are **excluded and reported**, never served stale.
