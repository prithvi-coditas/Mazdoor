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

## Tests

```bash
cd backend && npm test
```
