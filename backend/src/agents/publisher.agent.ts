import { Inject, Injectable } from '@nestjs/common';
import { Repository } from '@prisma/client';
import { AppConfig, CONFIG } from '../config/config';
import { GitService } from '../git/git.service';
import { LlmService } from '../llm/llm.service';
import { POLICY } from './prompts';
import { policyHits } from './risk-policy';
import { CommitMsgSchema, Plan, Requirements, ReviewReport, TestReport } from './schemas';

export type PublishStatus = 'PUSHED' | 'COMMITTED_LOCAL_ONLY' | 'COMMITTED_NOT_PUSHED' | 'COMMITTED_ON_BRANCH';
export interface PublishResult { status: PublishStatus; commitSha: string; integrated: boolean; pushed: boolean; message: string; notes: string[]; pushError?: string }

@Injectable()
export class PublisherAgent {
  constructor(private llm: LlmService, private git: GitService, @Inject(CONFIG) private cfg: AppConfig) {}

  /** Deterministic gates. Returns what is missing instead of guessing; the Coordinator decides how to obtain approvals. */
  verifyGates(a: { tests: TestReport; noTestsAcknowledged: boolean; review: ReviewReport; riskApproved: boolean; riskRequired: boolean; changedFiles: string[] }): { ok: boolean; missing: string[]; needsApproval: string[] } {
    const missing: string[] = []; const needsApproval: string[] = [];
    if (a.tests.status === 'FAILED') missing.push('Tests did not pass');
    if ((a.tests.status === 'NOT_RUN' || a.tests.status === 'BLOCKED') && !a.noTestsAcknowledged) missing.push('No automated check could validate this change and a human has not acknowledged publishing without them');
    if (!a.review.approved) missing.push('Independent review did not approve');
    if (a.riskRequired && !a.riskApproved) missing.push('Required human approval for risky change is missing');
    const hits = policyHits(a.changedFiles, '');
    if (hits.length && !a.riskApproved) needsApproval.push(...hits);   // the actual diff touches protected areas
    return { ok: missing.length === 0 && needsApproval.length === 0, missing, needsApproval };
  }

  async commitMessage(input: { requirement: string; plan: Plan; requirements: Requirements; diffStat: string; taskId: string }): Promise<string> {
    try {
      const m = await this.llm.json(CommitMsgSchema, {
        system: `${POLICY}\nRole: commit author. Write a Conventional-Commits style message.`,
        prompt: `Requirement: ${input.requirement}\nPlan summary: ${input.plan.summary}\nDiff stat:\n${input.diffStat}\nReturn JSON {"subject": string (<=72 chars, imperative), "body": string (what and why, wrapped)}`,
        purpose: 'publisher.message', maxTokens: 600,
      });
      return `${m.subject.trim().slice(0, 72)}\n\n${m.body.trim()}\n\nFactory-Task: ${input.taskId}`;
    } catch {
      return `feat: ${input.requirement.replace(/\s+/g, ' ').slice(0, 60)}\n\n${input.plan.summary}\n\nFactory-Task: ${input.taskId}`;
    }
  }

  /** Commit in the worktree, then fast-forward the user's checkout and push (never forced). Every step reports its true outcome. */
  async publish(a: { repo: Repository; branchName: string; worktree: string; branch: string; baseSha: string; message: string }): Promise<PublishResult> {
    const notes: string[] = [];
    await this.stageAll(a.worktree);
    const commitSha = await this.git.commit(a.worktree, a.message);
    notes.push(`Committed ${commitSha.slice(0, 8)} on ${a.branch}`);
    const main = a.repo.localPath;
    if (this.cfg.PUBLISH_MODE === 'branch') {
      // Branch mode: the SOURCE branch is never modified. The commit lives on a new branch which is pushed with a plain (non-forced) push.
      const remote = await this.git.remoteUrl(main);
      if (!remote) return { status: 'COMMITTED_LOCAL_ONLY', commitSha, integrated: false, pushed: false, message: notes.concat(`No remote configured; commit kept on local branch ${a.branch}.`).join(' '), notes };
      if (!this.cfg.ALLOW_PUSH) return { status: 'COMMITTED_NOT_PUSHED', commitSha, integrated: false, pushed: false, message: notes.concat(`Pushing disabled by ALLOW_PUSH=false; commit kept on local branch ${a.branch}.`).join(' '), notes };
      const push = await this.git.push(main, a.branch);
      if (!push.ok) { notes.push(`Push of ${a.branch} failed: ${push.message}. Commit retained on local branch.`); return { status: 'COMMITTED_NOT_PUSHED', commitSha, integrated: false, pushed: false, message: notes.join(' '), notes, pushError: push.message }; }
      notes.push(`Pushed new branch ${a.branch} (based on ${a.branchName}); ${a.branchName} itself was not modified`);
      return { status: 'PUSHED', commitSha, integrated: false, pushed: true, message: notes.join(' '), notes };
    }
    let integrated = false;
    try {
      await this.git.assertClean(main, 'integrate the commit');
      const cur = await this.git.currentBranch(main);
      if (cur !== a.branchName) throw new Error(`checkout is on ${cur}, not ${a.branchName}`);
      await this.git.fastForwardTo(main, a.branch);
      integrated = true; notes.push(`Fast-forwarded ${a.branchName} to ${commitSha.slice(0, 8)}`);
    } catch (e: any) {
      notes.push(`Could not fast-forward ${a.branchName} (${e.message}). The commit is retained on branch ${a.branch}.`);
      return { status: 'COMMITTED_ON_BRANCH', commitSha, integrated, pushed: false, message: notes.join(' '), notes };
    }
    const remote = await this.git.remoteUrl(main);
    if (!remote) return { status: 'COMMITTED_LOCAL_ONLY', commitSha, integrated, pushed: false, message: notes.concat('No remote configured; not pushed.').join(' '), notes };
    if (!this.cfg.ALLOW_PUSH) return { status: 'COMMITTED_NOT_PUSHED', commitSha, integrated, pushed: false, message: notes.concat('Pushing disabled by ALLOW_PUSH=false.').join(' '), notes };
    const push = await this.git.push(main, a.branchName);
    if (!push.ok) { notes.push(`Push failed: ${push.message}. Local commit retained.`); return { status: 'COMMITTED_NOT_PUSHED', commitSha, integrated, pushed: false, message: notes.join(' '), notes, pushError: push.message }; }
    notes.push(`Pushed to origin/${a.branchName}`);
    return { status: 'PUSHED', commitSha, integrated, pushed: true, message: notes.join(' '), notes };
  }

  private async stageAll(cwd: string) { await this.git.run(cwd, ['add', '-A', '--', '.', ':(exclude)node_modules']); }
}
