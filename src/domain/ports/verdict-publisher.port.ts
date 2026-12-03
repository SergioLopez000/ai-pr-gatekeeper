import type { FinalReviewVerdict } from '../models/review-verdict.js';

/**
 * Outbound port executed in an isolated, privileged step to publish
 * the commit-bound verdict back to the Git hosting platform.
 */
export interface VerdictPublisherPort {
  publishVerdict(verdict: FinalReviewVerdict): Promise<void>;
}
