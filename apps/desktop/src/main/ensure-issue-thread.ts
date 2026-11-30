import { GhCli } from '@shipcode/agents';
import { WorktreeManager } from '@shipcode/git';
import {
  type GitHubIssueCacheRecord,
  isRealGithubIssueNumber,
  type Project,
  THREAD_KIND,
  type Thread,
} from '@shipcode/shared';
import type { Queries } from './ipc/types';

type EnsureIssueThreadInput = {
  queries: Queries;
  project: Project;
  issue: GitHubIssueCacheRecord;
};

// Thread + worktree creation awaits git between its reads and writes, so two
// concurrent callers for the same issue would each create a worktree and the
// second `setWorktree` would overwrite the first. Share one in-flight run per
// issue; later callers receive that run's thread.
const inFlightByIssueId = new Map<string, Promise<Thread>>();

export function ensureIssueThread(input: EnsureIssueThreadInput): Promise<Thread> {
  const key = input.issue.id;
  const pending = inFlightByIssueId.get(key);
  if (pending) return pending;

  const run = ensureIssueThreadOnce(input).finally(() => {
    inFlightByIssueId.delete(key);
  });
  inFlightByIssueId.set(key, run);
  return run;
}

async function ensureIssueThreadOnce(input: EnsureIssueThreadInput): Promise<Thread> {
  const existing = input.issue.threadId
    ? input.queries.threads.getById(input.issue.threadId)
    : input.queries.threads.getByProjectAndGithubIssue(input.project.id, input.issue.issueNumber);

  // Starting work in an existing worktree stays local: no GitHub lookup.
  // The closed-issue guard only gates creating a thread or a worktree.
  if (!existing?.worktreePath) await assertIssueIsOpenForWorktree(input);

  let thread =
    existing ??
    input.queries.threads.create(
      input.project.id,
      input.issue.body ?? input.issue.title,
      input.issue.title,
      THREAD_KIND.pipeline,
    );

  input.queries.threads.updateIssueContent(
    thread.id,
    input.issue.body ?? input.issue.title,
    input.issue.title,
  );
  input.queries.threads.setGithubIssue(thread.id, input.issue.issueNumber, input.project.gitRemote);
  input.queries.githubIssues.linkThread(input.issue.id, thread.id);
  thread = input.queries.threads.getById(thread.id) ?? thread;

  if (thread.worktreePath) return thread;

  const settings = input.queries.settings.get();
  const worktreeManager = new WorktreeManager(input.project.path, {
    worktreeRoot: settings.worktreeRoot,
    branchFormat: settings.worktreeBranchFormat,
  });
  const created = await worktreeManager.create(
    input.issue.issueNumber,
    input.issue.title,
    input.project.defaultBranch,
  );
  input.queries.threads.setWorktree(thread.id, created.branch, created.worktreePath);
  persistResolvedDefaultBranch(input, created);
  return input.queries.threads.getById(thread.id) ?? thread;
}

/**
 * Heal the stored default branch only when origin confirmed the old one is gone
 * and the worktree forked from a remote-tracking ref. A fallback caused by an
 * unreachable origin, or a stale local ref, must not rewrite project config.
 */
function persistResolvedDefaultBranch(
  input: { queries: Queries; project: Project },
  created: { baseRef?: string; baseConfirmedAbsent?: boolean },
): void {
  if (!created.baseConfirmedAbsent || !created.baseRef?.startsWith('origin/')) return;
  const resolved = created.baseRef.replace(/^origin\//, '').trim();
  if (!resolved || resolved === input.project.defaultBranch) return;
  input.queries.projects.updateGitInfo(input.project.id, input.project.gitRemote, resolved);
}

async function assertIssueIsOpenForWorktree(input: EnsureIssueThreadInput): Promise<void> {
  // Quick-mode rows carry a sentinel number and have no GitHub issue to check.
  if (!isRealGithubIssueNumber(input.issue.issueNumber)) return;

  // The cache can lag GitHub in both directions, so GitHub's answer wins. When
  // it cannot be reached, only a cached `closed` refuses; an open issue proceeds.
  let liveState: 'open' | 'closed';
  try {
    liveState = (await new GhCli(input.project.path).getIssue(input.issue.issueNumber)).state;
  } catch {
    if (input.issue.state === 'closed') throw closedIssueWorktreeError(input.issue.issueNumber);
    return;
  }

  if (liveState === 'closed') {
    if (input.issue.state !== 'closed')
      input.queries.githubIssues.updateState(input.issue.id, 'closed');
    input.queries.githubIssues.markClosedOnClose(input.issue.id);
    throw closedIssueWorktreeError(input.issue.issueNumber);
  }
  if (input.issue.state === 'closed')
    input.queries.githubIssues.updateState(input.issue.id, 'open');
}

function closedIssueWorktreeError(issueNumber: number): Error {
  return new Error(
    `Issue #${issueNumber} is closed on GitHub. Reopen it before starting a conversation.`,
  );
}
