import * as os from 'os';
import * as path from 'path';
// Tests run against a dedicated database and a throw-away factory workdir; never the dev database.
process.env.DATABASE_URL = 'postgresql://factory:factory@localhost:54329/factory_test';
process.env.FACTORY_WORKDIR = path.join(os.tmpdir(), 'factory-test-workdir');
process.env.LLM_PROVIDER = 'claude-cli';   // never used: tests inject a scripted provider
process.env.EVIDENCE_FILES = 'false';   // keep the legacy specs' exact file-list assertions; app-env.spec turns it on
process.env.FACTORY_FLOOR_URL = ''; process.env.FACTORY_FLOOR_TOKEN = '';   // tests must never report to the real server, whatever backend/.env says (reporting.spec sets its own mock)
// backend/.env holds the real model settings and tuning; tests must never see them (no real model calls, defaults under test)
for (const k of ['LLM_BASE_URL', 'LLM_API_KEY', 'LLM_MODEL', 'LLM_TEMPERATURE']) process.env[k] = '';
process.env.LLM_TOOL_CALLING = 'auto'; process.env.LLM_JSON_MODE = 'false'; process.env.LLM_CONTEXT_TOKENS = '32000'; process.env.MAX_DIAGNOSES = '2';
process.env.BROWSER_CHECK = 'off';   // the browser spec turns it on
process.env.PUBLISH_MODE = 'branch'; process.env.MAX_CODER_RETRIES = '3'; process.env.AGENT_MAX_TURNS = '40'; process.env.AGENT_MODE = 'agent'; process.env.ALLOW_PUSH = 'true';   // defaults under test, whatever backend/.env tunes for real runs
process.env.LLM_REASONING_HEADROOM = '0'; process.env.AGENT_MAX_REPLY_TOKENS = '12000';   // test defaults: exact max_tokens assertions
process.env.LLM_STRUCTURED_EXTRA_BODY = ''; process.env.LLM_EXTRA_BODY = '';   // no provider-specific request fields under test
