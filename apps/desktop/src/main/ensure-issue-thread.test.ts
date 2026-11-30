import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockCreateWorktree = vi.hoisted(() =>
  vi.fn(async () => ({
    branch: 'shipcode/12-issue-chat',
    worktreePath: '/tmp/created-worktree',
    baseRef: 'origin/master',
    baseStale: false,
    baseConfirmedAbsent: false,
  })),
);
const mockGetIssue = vi.hoisted(() =>
  vi.fn(async () => ({
    number: 12,
    title: 'Cover issue chat',
    body: 'Issue body',
    state: 'open' as 'open' | 'closed',
  })),
);

vi.mock('@shipcode/git', () => ({
  WorktreeManager: class {
    create = mockCreateWorktree;
  },
}));

vi.mock('@shipcode/agents', () => ({
  GhCli: class {
    getIssue = mockGetIssue;
  },
}));

import { ensureIssueThread } from './ensure-issue-thread';

function makeProject() {
  return {
    id: 'project-1',
    name: 'ShipCode',
    path: '/tmp/shipcode',
    defaultBranch: 'master',
    gitRemote: 'https://github.com/shipshitdev/shipcode.git',
  };
}

function makeIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: 'issue-12',
    issueNumber: 12,
    title: 'Cover issue chat',
    body: 'Issue body',
    threadId: null,
    ...overrides,
  };
}

function makeThread(overrides: Record<string, unknown> = {}) {
  return {
    id: 'thread-1',
    projectId: 'project-1',
    title: 'Cover issue chat',
    prompt: 'Issue body',
    worktreeBranch: null as string | null,
    worktreePath: null as string | null,
    ...overrides,
  };
}

describe('ensureIssueThread', () => {
  beforeEach(() => {
    mockCreateWorktree.mockClear();
    mockGetIssue.mockClear();
    mockGetIssue.mockResolvedValue({
      number: 12,
      title: 'Cover issue chat',
      body: 'Issue body',
      state: 'open',
    });
  });

  it('creates a thread, links the issue, and materializes a worktree', async () => {
    const created = makeThread();
    const queries = {
      threads: {
        getById: vi.fn(() => created),
        getByProjectAndGithubIssue: vi.fn(() => null),
        create: vi.fn(() => created),
        updateIssueContent: vi.fn(),
        setGithubIssue: vi.fn(),
        setWorktree: vi.fn((threadId: string, branch: string, worktreePath: string) => {
          created.worktreeBranch = branch;
          created.worktreePath = worktreePath;
          created.id = threadId;
        }),
      },
      githubIssues: {
        linkThread: vi.fn(),
        updateState: vi.fn(),
        markClosedOnClose: vi.fn(),
      },
      settings: {
        get: vi.fn(() => ({ worktreeRoot: null, worktreeBranchFormat: null })),
      },
      projects: {
        updateGitInfo: vi.fn(),
      },
    };

    const thread = await ensureIssueThread({
      queries: queries as never,
      project: makeProject() as never,
      issue: makeIssue() as never,
    });

    expect(queries.threads.create).toHaveBeenCalledWith(
      'project-1',
      'Issue body',
      'Cover issue chat',
      'pipeline',
    );
    expect(queries.githubIssues.linkThread).toHaveBeenCalledWith('issue-12', 'thread-1');
    expect(mockCreateWorktree).toHaveBeenCalledWith(12, 'Cover issue chat', 'master');
    expect(queries.projects.updateGitInfo).not.toHaveBeenCalled();
    expect(thread.worktreePath).toBe('/tmp/created-worktree');
  });

  const forkedBaseCases = [
    {
      name: 'heals a stale project defaultBranch when origin confirmed the old base is gone',
      fork: { baseRef: 'origin/master', baseStale: false, baseConfirmedAbsent: true },
      healed: true,
    },
    {
      name: 'keeps defaultBranch when the fallback was not confirmed absent on origin',
      fork: { baseRef: 'origin/master', baseStale: false, baseConfirmedAbsent: false },
      healed: false,
    },
    {
      name: 'keeps defaultBranch when the fallback forked from a stale local ref',
      fork: { baseRef: 'master', baseStale: true, baseConfirmedAbsent: true },
      healed: false,
    },
  ];

  it.each(forkedBaseCases)('$name', async ({ fork, healed }) => {
    mockCreateWorktree.mockResolvedValueOnce({
      branch: 'shipcode/12-issue-chat',
      worktreePath: '/tmp/created-worktree',
      ...fork,
    });
    const created = makeThread();
    const queries = {
      threads: {
        getById: vi.fn(() => created),
        getByProjectAndGithubIssue: vi.fn(() => null),
        create: vi.fn(() => created),
        updateIssueContent: vi.fn(),
        setGithubIssue: vi.fn(),
        setWorktree: vi.fn(),
      },
      githubIssues: {
        linkThread: vi.fn(),
        updateState: vi.fn(),
        markClosedOnClose: vi.fn(),
      },
      settings: {
        get: vi.fn(() => ({ worktreeRoot: null, worktreeBranchFormat: null })),
      },
      projects: {
        updateGitInfo: vi.fn(),
      },
    };

    await ensureIssueThread({
      queries: queries as never,
      project: { ...makeProject(), defaultBranch: 'develop' } as never,
      issue: makeIssue() as never,
    });

    if (healed) {
      expect(queries.projects.updateGitInfo).toHaveBeenCalledWith(
        'project-1',
        'https://github.com/shipshitdev/shipcode.git',
        'master',
      );
    } else {
      expect(queries.projects.updateGitInfo).not.toHaveBeenCalled();
    }
  });

  it('reuses an existing linked thread with a worktree', async () => {
    const existing = makeThread({
      worktreePath: '/tmp/existing-worktree',
      worktreeBranch: 'shipcode/12-issue-chat',
    });
    const queries = {
      threads: {
        getById: vi.fn(() => existing),
        getByProjectAndGithubIssue: vi.fn(),
        create: vi.fn(),
        updateIssueContent: vi.fn(),
        setGithubIssue: vi.fn(),
        setWorktree: vi.fn(),
      },
      githubIssues: {
        linkThread: vi.fn(),
        updateState: vi.fn(),
        markClosedOnClose: vi.fn(),
      },
      settings: {
        get: vi.fn(),
      },
    };

    const thread = await ensureIssueThread({
      queries: queries as never,
      project: makeProject() as never,
      issue: makeIssue({ threadId: 'thread-1' }) as never,
    });

    expect(queries.threads.create).not.toHaveBeenCalled();
    expect(mockCreateWorktree).not.toHaveBeenCalled();
    expect(mockGetIssue).not.toHaveBeenCalled();
    expect(thread.worktreePath).toBe('/tmp/existing-worktree');
  });

  function makeCreateQueries(created = makeThread()) {
    return {
      threads: {
        getById: vi.fn(() => created),
        getByProjectAndGithubIssue: vi.fn(() => null),
        create: vi.fn(() => created),
        updateIssueContent: vi.fn(),
        setGithubIssue: vi.fn(),
        setWorktree: vi.fn((_id: string, branch: string, worktreePath: string) => {
          created.worktreeBranch = branch;
          created.worktreePath = worktreePath;
        }),
      },
      githubIssues: { linkThread: vi.fn(), updateState: vi.fn(), markClosedOnClose: vi.fn() },
      settings: { get: vi.fn(() => ({ worktreeRoot: null, worktreeBranchFormat: null })) },
      projects: { updateGitInfo: vi.fn() },
    };
  }

  it('refuses to create a worktree for a cached closed issue when GitHub agrees', async () => {
    mockGetIssue.mockResolvedValueOnce({ number: 12, title: 't', body: 'b', state: 'closed' });
    const queries = makeCreateQueries();

    await expect(
      ensureIssueThread({
        queries: queries as never,
        project: makeProject() as never,
        issue: makeIssue({ state: 'closed' }) as never,
      }),
    ).rejects.toThrow('Issue #12 is closed on GitHub');
    expect(queries.threads.create).not.toHaveBeenCalled();
    expect(queries.githubIssues.markClosedOnClose).toHaveBeenCalledWith('issue-12');
    expect(mockCreateWorktree).not.toHaveBeenCalled();
  });

  it('proceeds and heals the cache when a cached closed issue was reopened on GitHub', async () => {
    const queries = makeCreateQueries();

    const thread = await ensureIssueThread({
      queries: queries as never,
      project: makeProject() as never,
      issue: makeIssue({ state: 'closed' }) as never,
    });

    expect(queries.githubIssues.updateState).toHaveBeenCalledWith('issue-12', 'open');
    expect(queries.githubIssues.markClosedOnClose).not.toHaveBeenCalled();
    expect(mockCreateWorktree).toHaveBeenCalledTimes(1);
    expect(thread.worktreePath).toBe('/tmp/created-worktree');
  });

  it('falls back to the cached state when the GitHub lookup fails', async () => {
    mockGetIssue.mockRejectedValue(new Error('offline'));

    const closed = makeCreateQueries();
    await expect(
      ensureIssueThread({
        queries: closed as never,
        project: makeProject() as never,
        issue: makeIssue({ id: 'issue-closed', state: 'closed' }) as never,
      }),
    ).rejects.toThrow('Issue #12 is closed on GitHub');
    expect(closed.threads.create).not.toHaveBeenCalled();

    const open = makeCreateQueries();
    await ensureIssueThread({
      queries: open as never,
      project: makeProject() as never,
      issue: makeIssue({ id: 'issue-open', state: 'open' }) as never,
    });
    expect(mockCreateWorktree).toHaveBeenCalledTimes(1);
  });

  it('heals the cache and refuses a worktree when GitHub says the issue is closed', async () => {
    mockGetIssue.mockResolvedValueOnce({
      number: 12,
      title: 'Cover issue chat',
      body: 'Issue body',
      state: 'closed',
    });
    const queries = makeCreateQueries();

    await expect(
      ensureIssueThread({
        queries: queries as never,
        project: makeProject() as never,
        issue: makeIssue({ state: 'open' }) as never,
      }),
    ).rejects.toThrow('Issue #12 is closed on GitHub');
    expect(queries.githubIssues.updateState).toHaveBeenCalledWith('issue-12', 'closed');
    expect(queries.githubIssues.markClosedOnClose).toHaveBeenCalledWith('issue-12');
    expect(queries.threads.create).not.toHaveBeenCalled();
    expect(mockCreateWorktree).not.toHaveBeenCalled();
  });

  it('skips the GitHub lookup for quick-mode issues without a real number', async () => {
    const queries = makeCreateQueries();

    await ensureIssueThread({
      queries: queries as never,
      project: makeProject() as never,
      issue: makeIssue({ id: 'quick-1', issueNumber: -1, state: 'open' }) as never,
    });

    expect(mockGetIssue).not.toHaveBeenCalled();
    expect(mockCreateWorktree).toHaveBeenCalledTimes(1);
  });

  it('shares one in-flight run between concurrent callers for the same issue', async () => {
    let release: () => void = () => {};
    mockCreateWorktree.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              branch: 'shipcode/12-issue-chat',
              worktreePath: '/tmp/created-worktree',
              baseRef: 'origin/master',
              baseStale: false,
              baseConfirmedAbsent: false,
            });
        }),
    );
    const queries = makeCreateQueries();
    const input = {
      queries: queries as never,
      project: makeProject() as never,
      issue: makeIssue() as never,
    };

    const first = ensureIssueThread(input);
    const second = ensureIssueThread(input);
    await vi.waitFor(() => expect(mockCreateWorktree).toHaveBeenCalledTimes(1));
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(mockCreateWorktree).toHaveBeenCalledTimes(1);
    expect(queries.threads.create).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });
});
