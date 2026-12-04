import type { CiConfig } from './types.js';
import { truncate } from './redact.js';

export interface PullRequestFile {
  path: string;
  content: string;
  mode: '100644' | '100755';
}

export interface PullRequestResult {
  url: string;
  number: number;
  branch: string;
  commit_sha: string;
  created: boolean;
}

interface GitHubClientOptions {
  token: string;
  apiUrl: string;
  repository: string;
  timeoutMs: number;
}

class GitHubApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code = 'github_api_error',
  ) {
    super(message);
    this.name = 'GitHubApiError';
  }
}

function encodeRepo(repository: string): string {
  const [owner, repo] = repository.split('/');
  if (!owner || !repo) throw new GitHubApiError('repository must be owner/name.', 0, 'invalid_repository');
  return `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

function encodeBranch(branch: string): string {
  return branch.split('/').map(encodeURIComponent).join('/');
}

async function request<T>(
  options: GitHubClientOptions,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const base = options.apiUrl.replace(/\/$/, '');
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${options.token}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'user-agent': 'ninetwos-action',
      'x-github-api-version': '2022-11-28',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  const text = await response.text();
  let parsed: unknown = undefined;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
  }
  if (!response.ok) {
    const record = parsed as { message?: string } | undefined;
    throw new GitHubApiError(
      truncate(record?.message ?? `GitHub API returned HTTP ${response.status}.`, 1_000),
      response.status,
    );
  }
  return parsed as T;
}

export async function createPullRequest(
  config: CiConfig,
  token: string,
  files: readonly PullRequestFile[],
  branch: string,
  title: string,
  body: string,
): Promise<PullRequestResult> {
  if (!config.githubBaseBranch) {
    throw new GitHubApiError('A base branch is required for write-mode=pr.', 0, 'missing_base_branch');
  }
  if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes('..')) {
    throw new GitHubApiError('Generated branch name is invalid.', 0, 'invalid_branch');
  }
  const options: GitHubClientOptions = {
    token,
    apiUrl: config.githubApiUrl ?? 'https://api.github.com',
    repository: config.repository,
    timeoutMs: config.requestTimeoutMs,
  };
  const repo = encodeRepo(config.repository);
  const baseBranch = config.githubBaseBranch;
  const baseRef = await request<{ object?: { sha?: string } }>(
    options,
    'GET',
    `/repos/${repo}/git/ref/heads/${encodeBranch(baseBranch)}`,
  );
  const baseSha = baseRef.object?.sha;
  if (!baseSha) throw new GitHubApiError('Base branch has no commit SHA.', 0, 'missing_base_sha');

  const existingRef = await request<{ object?: { sha?: string } }>(
    options,
    'GET',
    `/repos/${repo}/git/ref/heads/${encodeBranch(branch)}`,
  ).catch((error: unknown) => {
    if (error instanceof GitHubApiError && error.status === 404) return undefined;
    throw error;
  });

  if (existingRef?.object?.sha) {
    const [owner] = config.repository.split('/');
    const pulls = await request<Array<{ html_url?: string; number?: number }>>(
      options,
      'GET',
      `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`,
    );
    const existing = pulls[0];
    if (existing?.html_url && existing.number !== undefined) {
      return {
        url: existing.html_url,
        number: existing.number,
        branch,
        commit_sha: existingRef.object.sha,
        created: false,
      };
    }
    throw new GitHubApiError(
      'The suggestion branch already exists and has no open pull request. Refusing to overwrite it.',
      409,
      'branch_exists',
    );
  }

  const tree = [];
  for (const file of files) {
    const blob = await request<{ sha?: string }>(options, 'POST', `/repos/${repo}/git/blobs`, {
      content: Buffer.from(file.content, 'utf8').toString('base64'),
      encoding: 'base64',
    });
    if (!blob.sha) throw new GitHubApiError('GitHub did not return a blob SHA.', 0, 'missing_blob_sha');
    tree.push({ path: file.path, mode: file.mode, type: 'blob', sha: blob.sha });
  }

  const createdTree = await request<{ sha?: string }>(options, 'POST', `/repos/${repo}/git/trees`, {
    base_tree: baseSha,
    tree,
  });
  if (!createdTree.sha) throw new GitHubApiError('GitHub did not return a tree SHA.', 0, 'missing_tree_sha');

  const commit = await request<{ sha?: string }>(options, 'POST', `/repos/${repo}/git/commits`, {
    message: title,
    tree: createdTree.sha,
    parents: [baseSha],
  });
  if (!commit.sha) throw new GitHubApiError('GitHub did not return a commit SHA.', 0, 'missing_commit_sha');

  await request(options, 'POST', `/repos/${repo}/git/refs`, {
    ref: `refs/heads/${branch}`,
    sha: commit.sha,
  });

  const pull = await request<{ html_url?: string; number?: number }>(
    options,
    'POST',
    `/repos/${repo}/pulls`,
    {
      title,
      head: branch,
      base: baseBranch,
      body,
      draft: true,
      maintainer_can_modify: true,
    },
  );
  if (!pull.html_url || pull.number === undefined) {
    throw new GitHubApiError('GitHub did not return the created pull request.', 0, 'missing_pull_request');
  }
  return {
    url: pull.html_url,
    number: pull.number,
    branch,
    commit_sha: commit.sha,
    created: true,
  };
}
