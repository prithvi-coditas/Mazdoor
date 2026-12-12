-- Actual model cost (as reported by the provider) per agent run
ALTER TABLE "agent_runs" ADD COLUMN "costUsd" DOUBLE PRECISION NOT NULL DEFAULT 0;
