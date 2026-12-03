import type { PullRequestSnapshot } from '../models/pull-request-snapshot.js';
import type { AiReviewAssessment } from '../models/review-verdict.js';
import type { BlastRadiusAssessment } from '../policies/blast-radius-policy.js';
import type { CodeInspectorPort } from './code-inspector.port.js';

/**
 * Input contract provided to an AI reviewer adapter.
 */
export interface AiReviewRequest {
  readonly snapshot: PullRequestSnapshot;
  readonly blastRadius: BlastRadiusAssessment;
  readonly inspector: CodeInspectorPort;
}

/**
 * Outbound port decoupling the domain from specific LLM providers or SDKs.
 */
export interface AiReviewerPort {
  evaluatePullRequest(request: AiReviewRequest): Promise<AiReviewAssessment>;
}
