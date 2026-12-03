import type { FinalReviewVerdict } from '../../domain/models/review-verdict.js';
import type { VerdictPublisherPort } from '../../domain/ports/verdict-publisher.port.js';
import { parseAndValidateFinalVerdict } from '../../application/validation/final-verdict-validator.js';
import {
  buildVerdictIdempotencyMarker,
  formatVerdictMarkdown,
} from '../../application/formatting/verdict-markdown-formatter.js';
import {
  GitHubApiError,
  StalePullRequestHeadError,
  type HttpFetchFn,
  type HttpResponseLike,
} from './github-pr-context.adapter.js';

/**
 * Configuration options for `GitHubVerdictPublisherAdapter`.
 */
export interface GitHubVerdictPublisherOptions {
  readonly token: string;
  readonly apiBaseUrl?: string;
  readonly fetchFn?: HttpFetchFn;
}

interface GitHubPullHeadPayload {
  readonly head: { readonly sha: string };
}

interface GitHubCommentPayload {
  readonly body: string | null;
}

const DEFAULT_API_BASE_URL = 'https://api.github.com';

/**
 * Isolated GitHub publisher implementing `VerdictPublisherPort`.
 *
 * SECURITY: Re-validates the verdict structure and verifies live `head.sha`
 * before publishing so stale or tampered verdicts can never approve newer code.
 */
export class GitHubVerdictPublisherAdapter implements VerdictPublisherPort {
  private readonly token: string;
  private readonly apiBaseUrl: string;
  private readonly fetchFn: HttpFetchFn;

  constructor(options: GitHubVerdictPublisherOptions) {
    if (!options.token || options.token.trim().length === 0) {
      throw new Error('GitHubVerdictPublisherAdapter requires a non-empty token.');
    }
    this.token = options.token;
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, '');
    this.fetchFn =
      options.fetchFn ??
      ((url, init) => globalThis.fetch(url, init) as Promise<HttpResponseLike>);
  }

  async publishVerdict(verdict: FinalReviewVerdict): Promise<void> {
    const validated = parseAndValidateFinalVerdict(verdict);
    const body = formatVerdictMarkdown(validated);
    const marker = buildVerdictIdempotencyMarker(validated);

    if (validated.pullNumber > 0) {
      await this.publishPullRequestReview(validated, body);
      return;
    }

    await this.publishPromotionIssueComments(validated, body, marker);
  }

  private async publishPullRequestReview(
    verdict: FinalReviewVerdict,
    body: string
  ): Promise<void> {
    const prPath = `/repos/${verdict.repository}/pulls/${verdict.pullNumber}`;
    const prResponse = await this.request('GET', prPath);
    if (!prResponse.ok) {
      throw new GitHubApiError(
        prResponse.status,
        `GitHub API request failed (${prResponse.status} ${prResponse.statusText}) while verifying PR head SHA.`
      );
    }

    const pr = (await prResponse.json()) as GitHubPullHeadPayload;
    if (pr.head.sha !== verdict.headSha) {
      throw new StalePullRequestHeadError(verdict.headSha, pr.head.sha);
    }

    const reviewResponse = await this.request('POST', `${prPath}/reviews`, {
      commit_id: verdict.headSha,
      event: verdict.githubReviewEvent,
      body,
    });

    if (!reviewResponse.ok) {
      throw new GitHubApiError(
        reviewResponse.status,
        `GitHub API request failed (${reviewResponse.status} ${reviewResponse.statusText}) while submitting PR review.`
      );
    }
  }

  private async publishPromotionIssueComments(
    verdict: FinalReviewVerdict,
    body: string,
    marker: string
  ): Promise<void> {
    const uniqueTicketNumbers = Array.from(new Set(verdict.linkedTicketNumbers ?? [])).filter(
      (num) => Number.isInteger(num) && num > 0
    );

    for (const issueNumber of uniqueTicketNumbers) {
      const commentsPath = `/repos/${verdict.repository}/issues/${issueNumber}/comments`;
      const existingResponse = await this.request('GET', `${commentsPath}?per_page=100`);

      if (existingResponse.status === 404) {
        continue;
      }
      if (!existingResponse.ok) {
        throw new GitHubApiError(
          existingResponse.status,
          `GitHub API request failed (${existingResponse.status} ${existingResponse.statusText}) while listing comments on issue #${issueNumber}.`
        );
      }

      const existingComments =
        (await existingResponse.json()) as readonly GitHubCommentPayload[];
      const alreadyPosted = existingComments.some((comment) =>
        (comment.body ?? '').includes(marker)
      );
      if (alreadyPosted) {
        continue;
      }

      const postResponse = await this.request('POST', commentsPath, { body });
      if (!postResponse.ok) {
        throw new GitHubApiError(
          postResponse.status,
          `GitHub API request failed (${postResponse.status} ${postResponse.statusText}) while posting QA report on issue #${issueNumber}.`
        );
      }
    }
  }

  private async request(
    method: 'GET' | 'POST',
    apiPath: string,
    jsonBody?: unknown
  ): Promise<HttpResponseLike> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${this.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ai-pr-gatekeeper',
    };

    if (jsonBody !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    return this.fetchFn(`${this.apiBaseUrl}${apiPath}`, {
      method,
      headers,
      ...(jsonBody !== undefined ? { body: JSON.stringify(jsonBody) } : {}),
    });
  }
}
