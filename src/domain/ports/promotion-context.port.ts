import type { PullRequestSnapshot } from '../models/pull-request-snapshot.js';

/**
 * Target coordinates for loading a branch-range promotion snapshot (e.g. `dev` -> `main`).
 */
export interface PromotionRangeTarget {
  readonly repository: string;
  readonly baseRef: string;
  readonly headSha: string;
  readonly headRef?: string;
}

/**
 * Outbound port responsible for collecting sanitized commit range diffs,
 * linked ticket specifications, and deterministic CI status for branch promotions.
 */
export interface PromotionContextPort {
  loadPromotionSnapshot(target: PromotionRangeTarget): Promise<PullRequestSnapshot>;
}
