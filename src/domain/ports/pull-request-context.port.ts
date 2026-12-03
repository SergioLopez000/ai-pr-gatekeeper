import type { PullRequestSnapshot } from '../models/pull-request-snapshot.js';

/**
 * Target coordinates for loading an immutable pull request snapshot.
 */
export interface PullRequestTarget {
  readonly repository: string;
  readonly pullNumber: number;
  readonly expectedHeadSha?: string;
}

/**
 * Outbound port responsible for retrieving sanitized pull request metadata and diff context.
 */
export interface PullRequestContextPort {
  loadSnapshot(target: PullRequestTarget): Promise<PullRequestSnapshot>;
}
