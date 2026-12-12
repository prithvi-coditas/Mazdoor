# INSTRUCTION — running the factory, starting a job, following it

## 1. Run it

Requirements: Node 24 (`nvm use`), git, and a PostgreSQL server for the factory itself (Docker, or the bundled embedded one).

```bash
npm run install:all                       # root + backend + frontend dependencies
npm run db                                # terminal 1: embedded Postgres on :54329   (or: docker compose up -d)
cd backend && cp .env.example .env        # then edit it (see below)
npx prisma migrate deploy                 # create the factory's own tables
cd .. && npm run backend                  # terminal 2: API on :4000
npm run frontend                          # terminal 3: UI on :3000
```

`backend/.env` — the settings you will actually touch:

| Setting | Meaning |
|---|---|
| `LLM_PROVIDER` | `openai-compatible` (any OpenAI-style URL: `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`), `anthropic`, or `claude-cli` |
| `PUBLISH_MODE` | `direct` pushes the commit to the tracked branch (`main`); `branch` pushes a new `factory/...` branch |
| `ALLOW_PUSH` | `true` to push to the remote |
| `APP_DATABASE_URL` | optional: a PostgreSQL URL for the *target app*. Empty: the factory uses docker compose if the repo has one and Docker is running, otherwise a dedicated database on the factory's own Postgres |
| `FACTORY_FLOOR_URL`, `FACTORY_FLOOR_TOKEN` | optional: report progress to a status server (stages, a heartbeat every 60 s, and `done`). Empty: reporting is off |

Switching model is only these lines: `LLM_PROVIDER=openai-compatible`, `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`.

## 2. Start a job

1. Clone (or fork and clone) the target repository on this machine. The factory uses your existing git or SSH credentials.
2. Open the UI at http://localhost:3000, click **+ Add**, and give the repository's local folder.
3. Select it, type the requirement, press **Run**.

Or with the API:

```bash
curl -X POST localhost:4000/api/repositories -H 'content-type: application/json' -d '{"name":"app","localPath":"/path/to/app"}'
curl -X POST localhost:4000/api/repositories/<repoId>/tasks -H 'content-type: application/json' -d '{"requirement":"Add ..."}'
```

## 3. Follow the job

The task goes through these stages: `repo_sync`, `researcher`, `requirements`, `planner`, `impact`, `coder`, `tester`, `reviewer`, `publisher`, `context_sync`. In agent mode (the default) the coder is one tool-using agent and the planning stages are skipped.

- **UI:** each stage shows live status, logs and cost. When the factory needs an answer or approval it stops and asks you there.
- **API:** `GET /api/tasks/<id>` (status), `GET /api/tasks/<id>/events` (event log), `GET /api/events/stream` (live SSE), `GET /api/tasks/<id>/report` (execution report), `POST /api/approvals/<id>/decide` (answer a question).
- **In the repository:** every published commit carries `FACTORY.md` (how it worked, how it was tested, decisions, where it got stuck) and `factory-logs/task-<id>/` (event log, agent prompts and replies, run summary).

## What the factory prepares for the target app

Before any model is called it installs dependencies (pnpm is provided through corepack when the repo uses it), creates a database for the app, runs the repo's own `db:reset` / `db:migrate` / `db:seed` scripts, writes gitignored `.env` files from `.env.example`, and proves the repo's own typecheck, lint and tests pass on the clean commit. The database is reset before every test run.

After the tests pass, if frontend files changed, it also starts the app with its own `dev` script, opens it in a real browser (Chromium via Playwright), visits the home page, the routes found in the changed files and a few linked pages, and saves screenshots under `factory-logs/`. An uncaught page error or an HTTP 5xx sends the agent back to fix it; anything that cannot be started is skipped, never failed. One-time setup: `cd backend && npx playwright install chromium`.

## How a task flows (current)

1. **Setup (no model):** sync the repository, pick the Node version, provide pnpm, install dependencies, create and reset the app's database, write the app's `.env`, and run the baseline typecheck/tests.
2. **Checklist (one small model call):** the requirement becomes a list of deliverables (backend, db, ui, tests, docs, exact texts).
3. **Segments:** a checklist with both backend and UI items is built in two segments inside ONE work area (data and backend first, then UI). Each segment runs in a fresh agent session with a handoff built from the files, and has its own **finish gate**: the agent's "done" is refused until each deliverable has evidence in the change. Tests that cannot fail (a literal asserted against itself, `>= 0`, early returns, skipped) are rejected before the tester runs.
4. **Checks:** tester (typecheck, tests, build, the new tests in the app that owns them), a real-browser smoke check when frontend files changed, then an independent review (large diffs are reviewed in parts; an unmet requirement always blocks).
5. **Publish:** one commit with `FACTORY.md` and `factory-logs/`, pushed to the tracked branch (`PUBLISH_MODE=direct`) or a new branch.

Purely additive database migrations are approved by the factory and recorded as a decision; anything destructive asks you.

**Guards around a task:** a task that the database no longer shows as active (for example marked failed by startup recovery) is stopped by a watchdog and re-checked right before it commits, so a stale run can never publish. Untracked scratch files the agent created for debugging (`debug-*`, `tmp*`, `*.bak`) are removed unless something references them.

**If a task dies,** its unfinished work is saved as a patch under `<FACTORY_WORKDIR>/recovered/<taskId>.patch`. Resume it by submitting the requirement prefixed with `[[resume:<taskId>]]` on its own line.

**Reasoning models:** a model that thinks before answering can spend its whole token budget thinking and return nothing. Set `LLM_EXTRA_BODY` (and `LLM_STRUCTURED_EXTRA_BODY`) to switch thinking off where the provider supports it, for example `{"reasoning":{"enabled":false}}` on OpenRouter.

**Pre-warm a repository** (installs, resets the database, runs the baseline checks and a push dry-run; no model calls): `cd backend && npx ts-node --transpile-only scripts/prepare-repo.ts <repo id or name> [--browser]`.

## Known limits

- **Correctness is not verified independently.** The factory proves that a change builds, is complete against its checklist, has real tests, and was reviewed. It does not run the finished feature against the requirement's own rules. A small model can produce a feature that passes every check and is still wrong (a planner that places almost nothing, a label in the wrong format). The next step is an acceptance step written from the requirement alone, run against seed data and in the browser.
- The reviewer is the same model as the coder, so it shares its blind spots.
- One task at a time per factory.

## Tests

```bash
cd backend && npm test
```
