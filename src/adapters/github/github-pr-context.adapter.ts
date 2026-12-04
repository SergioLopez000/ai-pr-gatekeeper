import type {
  ChangedFile,
  FileChangeStatus,
  LinkedTicketSpec,
  PullRequestSnapshot,
} from '../../domain/models/pull-request-snapshot.js';
import type {
  PromotionContextPort,
  PromotionRangeTarget,
} from '../../domain/ports/promotion-context.port.js';
import type {
  PullRequestContextPort,
  PullRequestTarget,
} from '../../domain/ports/pull-request-context.port.js';
import { sanitizeUntrustedText } from '../../application/security/untrusted-content-guard.js';

/**
 * Error thrown when the pull request head commit changed after workflow dispatch,
 * preventing time-of-check to time-of-use (TOCTOU) race conditions.
 */
export class StalePullRequestHeadError extends Error {
  constructor(expectedSha: string, actualSha: string) {
    super(
      `Pull request head SHA mismatch: expected ${expectedSha}, but found ${actualSha}.`
    );
    this.name = 'StalePullRequestHeadError';
  }
}

/**
 * Error thrown when a GitHub REST API request fails unexpectedly.
 */
export class GitHubApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
  }
}

/**
 * Minimal HTTP response interface enabling dependency-free unit testing.
 */
export interface HttpResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  json(): Promise<unknown>;
}

/**
 * Minimal fetch function signature accepted by `GitHubPullRequestContextAdapter`.
 */
export type HttpFetchFn = (
  url: string,
  init?: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
  }
) => Promise<HttpResponseLike>;

/**
 * Configuration options for `GitHubPullRequestContextAdapter`.
 */
export interface GitHubPullRequestContextOptions {
  readonly token?: string;
  readonly apiBaseUrl?: string;
  readonly selfCheckNames?: readonly string[];
  readonly requiredCheckNames?: readonly string[];
  readonly maxPatchChars?: number;
  readonly fetchFn?: HttpFetchFn;
}

interface GitHubPullRequestPayload {
  readonly title: string;
  readonly body: string | null;
  readonly head: { readonly sha: string; readonly ref: string };
  readonly base: { readonly ref: string };
  readonly user: { readonly login: string } | null;
}

interface GitHubPullRequestFilePayload {
  readonly filename: string;
  readonly previous_filename?: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
  readonly patch?: string;
}

interface GitHubCheckRunPayload {
  readonly id?: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly started_at?: string | null;
}

interface GitHubCheckRunsResponsePayload {
  readonly check_runs: readonly GitHubCheckRunPayload[];
}

interface GitHubIssueLabelPayload {
  readonly name?: string;
}

interface GitHubIssuePayload {
  readonly number?: number;
  readonly title: string;
  readonly body: string | null;
  readonly labels?: readonly (string | GitHubIssueLabelPayload)[];
  readonly pull_request?: unknown;
}

interface GitHubIssueCommentPayload {
  readonly body: string | null;
  readonly user: {
    readonly login?: string;
    readonly type?: string;
  } | null;
}

interface GitHubCompareCommitPayload {
  readonly sha?: string;
  readonly commit: {
    readonly message: string;
  };
  readonly author?: { readonly login?: string } | null;
}

interface GitHubComparePayload {
  readonly commits?: readonly GitHubCompareCommitPayload[];
  readonly files?: readonly GitHubPullRequestFilePayload[];
}

const DEFAULT_API_BASE_URL = 'https://api.github.com';
const DEFAULT_MAX_PATCH_CHARS = 12_000;
const MAX_FILE_PAGES = 30;
const FILES_PER_PAGE = 100;
const REPO_NAME_REGEX = /^[^/\s]+\/[^/\s]+$/;
const BRANCH_ISSUE_REGEX = /(?:^|[\s/])[a-z]+\/([1-9][0-9]*)-/g;
const LINKED_ISSUE_GLOBAL_REGEX =
  /(?:^|[^a-z0-9_])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#([1-9][0-9]*)/gi;
const MANUAL_QA_COMMENT_REGEX =
  /\b(manual\s+qa|qa\s+approved|exploratory\s+testing|verified\s+in\s+dev)\b/i;
const PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

function mapGitHubFileStatus(status: string): FileChangeStatus {
  switch (status) {
    case 'added':
    case 'copied':
      return 'added';
    case 'removed':
      return 'removed';
    case 'renamed':
      return 'renamed';
    case 'modified':
    case 'changed':
    default:
      return 'modified';
  }
}

/**
 * Extracts unique positive issue numbers from branch names (`<type>/<N>-<slug>`),
 * merge commit headlines, and closing keywords (`Closes|Fixes|Resolves #N`).
 */
export function resolveIssueNumbersFromText(sources: readonly string[]): readonly number[] {
  const issueNumbers: number[] = [];
  const seen = new Set<number>();

  const addIssue = (rawNumber: string | undefined): void => {
    if (!rawNumber) {
      return;
    }
    const parsed = Number(rawNumber);
    if (Number.isInteger(parsed) && parsed > 0 && !seen.has(parsed)) {
      seen.add(parsed);
      issueNumbers.push(parsed);
    }
  };

  for (const source of sources) {
    if (!source) {
      continue;
    }

    BRANCH_ISSUE_REGEX.lastIndex = 0;
    let branchMatch: RegExpExecArray | null;
    while ((branchMatch = BRANCH_ISSUE_REGEX.exec(source)) !== null) {
      addIssue(branchMatch[1]);
    }

    LINKED_ISSUE_GLOBAL_REGEX.lastIndex = 0;
    let keywordMatch: RegExpExecArray | null;
    while ((keywordMatch = LINKED_ISSUE_GLOBAL_REGEX.exec(source)) !== null) {
      addIssue(keywordMatch[1]);
    }
  }

  return issueNumbers;
}

function normalizeIssueLabels(
  rawLabels: readonly (string | GitHubIssueLabelPayload)[] | undefined
): readonly string[] {
  if (!rawLabels) {
    return [];
  }
  const normalized: string[] = [];
  for (const label of rawLabels) {
    const name = typeof label === 'string' ? label : label.name;
    if (typeof name === 'string' && name.trim().length > 0) {
      normalized.push(name.trim());
    }
  }
  return normalized;
}

function formatLinkedTicketSummaries(tickets: readonly LinkedTicketSpec[]): string | undefined {
  if (tickets.length === 0) {
    return undefined;
  }
  if (tickets.length === 1) {
    const ticket = tickets[0]!;
    return `${ticket.title}\n\n${ticket.body}`.trim();
  }
  return tickets
    .map((ticket) => {
      const labelText = ticket.labels.length > 0 ? `Labels: ${ticket.labels.join(', ')}\n` : '';
      return `### Issue #${ticket.number}: ${ticket.title}\n${labelText}${ticket.body}`.trim();
    })
    .join('\n\n---\n\n');
}

/**
 * Read-only GitHub REST API adapter implementing `PullRequestContextPort` and `PromotionContextPort`.
 */
export class GitHubPullRequestContextAdapter
  implements PullRequestContextPort, PromotionContextPort
{
  private readonly token?: string;
  private readonly apiBaseUrl: string;
  private readonly selfCheckNames: readonly string[];
  private readonly requiredCheckNames: readonly string[];
  private readonly maxPatchChars: number;
  private readonly fetchFn: HttpFetchFn;

  constructor(options: GitHubPullRequestContextOptions = {}) {
    if (options.token !== undefined) {
      this.token = options.token;
    }
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, '');
    this.selfCheckNames = Array.from(
      new Set(
        (options.selfCheckNames ?? [])
          .map((name) => name.trim().toLowerCase())
          .filter((name) => name.length > 0)
      )
    );
    this.requiredCheckNames = Array.from(
      new Set(
        (options.requiredCheckNames ?? [])
          .map((name) => name.trim().toLowerCase())
          .filter((name) => name.length > 0)
      )
    );
    this.maxPatchChars = options.maxPatchChars ?? DEFAULT_MAX_PATCH_CHARS;
    this.fetchFn =
      options.fetchFn ??
      ((url, init) => globalThis.fetch(url, init) as Promise<HttpResponseLike>);
  }

  async loadSnapshot(target: PullRequestTarget): Promise<PullRequestSnapshot> {
    if (!REPO_NAME_REGEX.test(target.repository)) {
      throw new Error(`Invalid repository format (expected owner/name): ${target.repository}`);
    }
    if (!Number.isInteger(target.pullNumber) || target.pullNumber <= 0) {
      throw new Error(`Invalid pull request number: ${target.pullNumber}`);
    }

    const pr = await this.getJson<GitHubPullRequestPayload>(
      `/repos/${target.repository}/pulls/${target.pullNumber}`
    );

    const headSha = pr.head.sha;
    if (target.expectedHeadSha && headSha !== target.expectedHeadSha) {
      throw new StalePullRequestHeadError(target.expectedHeadSha, headSha);
    }

    const rawTitle = pr.title ?? '';
    const rawBody = pr.body ?? '';
    const branchIssues = resolveIssueNumbersFromText([pr.head.ref]);
    const prIssueNumbers =
      branchIssues.length > 0
        ? branchIssues
        : resolveIssueNumbersFromText([rawBody, rawTitle]).slice(0, 1);

    const [changedFiles, ciChecksPassed, linkedTickets] = await Promise.all([
      this.fetchChangedFiles(target.repository, target.pullNumber),
      this.evaluateDeterministicCiChecks(target.repository, headSha),
      this.fetchLinkedTickets(target.repository, prIssueNumbers),
    ]);

    const sanitizedTitle = sanitizeUntrustedText(rawTitle, { maxChars: 500 }).sanitized;
    const sanitizedBody = sanitizeUntrustedText(rawBody).sanitized;
    const linkedIssueBody = formatLinkedTicketSummaries(linkedTickets);

    return {
      repository: target.repository,
      pullNumber: target.pullNumber,
      headSha,
      baseRef: pr.base.ref,
      headRef: pr.head.ref,
      authorLogin: pr.user?.login ?? 'unknown',
      title: sanitizedTitle,
      body: sanitizedBody,
      ...(linkedIssueBody !== undefined ? { linkedIssueBody } : {}),
      ...(linkedTickets.length > 0 ? { linkedTickets } : {}),
      changedFiles,
      ciChecksPassed,
    };
  }

  async loadPromotionSnapshot(target: PromotionRangeTarget): Promise<PullRequestSnapshot> {
    if (!REPO_NAME_REGEX.test(target.repository)) {
      throw new Error(`Invalid repository format (expected owner/name): ${target.repository}`);
    }
    if (!target.baseRef.trim()) {
      throw new Error('baseRef must not be empty.');
    }
    if (!target.headSha.trim()) {
      throw new Error('headSha must not be empty.');
    }

    const headRef = target.headRef?.trim() || 'dev';
    const compare = await this.getJson<GitHubComparePayload>(
      `/repos/${target.repository}/compare/${encodeURIComponent(target.baseRef)}...${encodeURIComponent(target.headSha)}`
    );

    const commits = compare.commits ?? [];
    const commitMessages = commits.map((entry) => entry.commit.message);
    const issueNumbers = resolveIssueNumbersFromText(commitMessages);

    const changedFiles = this.mapGitHubFiles(compare.files ?? []);
    const [ciChecksPassed, linkedTickets] = await Promise.all([
      this.evaluateDeterministicCiChecks(target.repository, target.headSha),
      this.fetchLinkedTickets(target.repository, issueNumbers),
    ]);

    const commitSummary = commitMessages
      .map((message) => `- ${message.split('\n')[0] ?? ''}`)
      .join('\n');
    const sanitizedBody = sanitizeUntrustedText(commitSummary).sanitized;
    const linkedIssueBody = formatLinkedTicketSummaries(linkedTickets);
    const firstAuthor = commits.find((entry) => entry.author?.login)?.author?.login ?? 'unknown';

    return {
      repository: target.repository,
      pullNumber: 0,
      headSha: target.headSha,
      baseRef: target.baseRef,
      headRef,
      authorLogin: firstAuthor,
      title: `Promotion ${target.baseRef} <- ${headRef} (${target.headSha.slice(0, 7)})`,
      body: sanitizedBody,
      ...(linkedIssueBody !== undefined ? { linkedIssueBody } : {}),
      linkedTickets,
      changedFiles,
      ciChecksPassed,
    };
  }

  private mapGitHubFiles(
    items: readonly GitHubPullRequestFilePayload[]
  ): readonly ChangedFile[] {
    return items.map((item) => {
      const sanitizedPatch =
        item.patch !== undefined
          ? sanitizeUntrustedText(item.patch, { maxChars: this.maxPatchChars }).sanitized
          : undefined;

      return {
        path: item.filename,
        ...(item.previous_filename ? { previousPath: item.previous_filename } : {}),
        status: mapGitHubFileStatus(item.status),
        additions: item.additions,
        deletions: item.deletions,
        ...(sanitizedPatch !== undefined ? { patch: sanitizedPatch } : {}),
      };
    });
  }

  private async fetchChangedFiles(
    repository: string,
    pullNumber: number
  ): Promise<readonly ChangedFile[]> {
    const files: ChangedFile[] = [];

    for (let page = 1; page <= MAX_FILE_PAGES; page += 1) {
      const pageItems = await this.getJson<readonly GitHubPullRequestFilePayload[]>(
        `/repos/${repository}/pulls/${pullNumber}/files?per_page=${FILES_PER_PAGE}&page=${page}`
      );

      files.push(...this.mapGitHubFiles(pageItems));

      if (pageItems.length < FILES_PER_PAGE) {
        break;
      }
    }

    return files;
  }

  private isSelfCheckRun(rawName: string): boolean {
    const normalized = rawName.trim().toLowerCase();
    return this.selfCheckNames.some(
      (selfName) =>
        normalized === selfName ||
        normalized.startsWith(`${selfName} (`) ||
        normalized.endsWith(`/ ${selfName}`) ||
        normalized.includes(`/ ${selfName} (`)
    );
  }

  private async evaluateDeterministicCiChecks(
    repository: string,
    headSha: string
  ): Promise<boolean> {
    const payload = await this.getJson<GitHubCheckRunsResponsePayload>(
      `/repos/${repository}/commits/${headSha}/check-runs?per_page=100`
    );

    const externalRuns = payload.check_runs.filter(
      (run) => !this.isSelfCheckRun(run.name)
    );

    const latestByName = new Map<string, GitHubCheckRunPayload>();
    for (const run of externalRuns) {
      const key = run.name.trim().toLowerCase();
      const prev = latestByName.get(key);
      if (!prev) {
        latestByName.set(key, run);
        continue;
      }

      if (prev.started_at && run.started_at) {
        if (run.started_at >= prev.started_at) {
          latestByName.set(key, run);
        }
      } else {
        latestByName.set(key, run);
      }
    }

    const isPassingRun = (run: GitHubCheckRunPayload): boolean =>
      run.status === 'completed' &&
      run.conclusion !== null &&
      PASSING_CONCLUSIONS.has(run.conclusion);

    if (this.requiredCheckNames.length > 0) {
      return this.requiredCheckNames.every((reqName) => {
        const run = latestByName.get(reqName);
        return run !== undefined && isPassingRun(run);
      });
    }

    if (latestByName.size === 0) {
      return false;
    }

    return Array.from(latestByName.values()).every(isPassingRun);
  }

  private async fetchLinkedTickets(
    repository: string,
    issueNumbers: readonly number[]
  ): Promise<readonly LinkedTicketSpec[]> {
    if (issueNumbers.length === 0) {
      return [];
    }

    const tickets: LinkedTicketSpec[] = [];

    for (const issueNumber of issueNumbers) {
      if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
        continue;
      }

      const response = await this.request(`/repos/${repository}/issues/${issueNumber}`);
      if (response.status === 404) {
        continue;
      }
      if (!response.ok) {
        throw new GitHubApiError(
          response.status,
          `GitHub API request failed (${response.status} ${response.statusText}) for issue #${issueNumber}.`
        );
      }

      const issue = (await response.json()) as GitHubIssuePayload;
      if (issue.pull_request !== undefined) {
        continue;
      }

      const labels = normalizeIssueLabels(issue.labels);
      const hasQaApprovedLabel = labels.some(
        (label) => label.toLowerCase() === 'qa:approved'
      );
      const hasManualLabel = labels.some(
        (label) => label.toLowerCase() === 'test:manual'
      );

      let hasManualVerificationComment = hasQaApprovedLabel;
      if (!hasManualVerificationComment && hasManualLabel) {
        hasManualVerificationComment = await this.hasHumanManualQaComment(
          repository,
          issueNumber
        );
      }

      tickets.push({
        number: issueNumber,
        title: sanitizeUntrustedText(issue.title ?? '', { maxChars: 500 }).sanitized,
        body: sanitizeUntrustedText(issue.body ?? '').sanitized,
        labels,
        ...(hasManualLabel ? { hasManualVerificationComment } : {}),
      });
    }

    return tickets;
  }

  private async hasHumanManualQaComment(
    repository: string,
    issueNumber: number
  ): Promise<boolean> {
    const response = await this.request(
      `/repos/${repository}/issues/${issueNumber}/comments?per_page=100`
    );
    if (response.status === 404) {
      return false;
    }
    if (!response.ok) {
      throw new GitHubApiError(
        response.status,
        `GitHub API request failed (${response.status} ${response.statusText}) for issue #${issueNumber} comments.`
      );
    }

    const comments = (await response.json()) as readonly GitHubIssueCommentPayload[];
    return comments.some((comment) => {
      const userType = comment.user?.type ?? '';
      const login = comment.user?.login ?? '';
      const isBot = userType === 'Bot' || login.toLowerCase().endsWith('[bot]');
      if (isBot) {
        return false;
      }
      return MANUAL_QA_COMMENT_REGEX.test(comment.body ?? '');
    });
  }

  private async getJson<T>(apiPath: string): Promise<T> {
    const response = await this.request(apiPath);
    if (!response.ok) {
      throw new GitHubApiError(
        response.status,
        `GitHub API request failed (${response.status} ${response.statusText}) for ${apiPath}.`
      );
    }
    return (await response.json()) as T;
  }

  private async request(apiPath: string): Promise<HttpResponseLike> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ai-pr-gatekeeper',
    };

    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    return this.fetchFn(`${this.apiBaseUrl}${apiPath}`, {
      method: 'GET',
      headers,
    });
  }
}
