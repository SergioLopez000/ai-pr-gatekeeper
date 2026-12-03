import type { PullRequestSnapshot } from '../../domain/models/pull-request-snapshot.js';
import {
  resolveFinalVerdict,
  type FinalReviewVerdict,
} from '../../domain/models/review-verdict.js';
import {
  assessBlastRadius,
  type BlastRadiusConfig,
} from '../../domain/policies/blast-radius-policy.js';
import type { AiReviewerPort } from '../../domain/ports/ai-reviewer.port.js';
import type { CodeInspectorPort } from '../../domain/ports/code-inspector.port.js';

/**
 * Input contract for orchestrating a complete gatekeeper evaluation.
 */
export interface EvaluateChangeInput {
  readonly snapshot: PullRequestSnapshot;
  readonly inspector: CodeInspectorPort;
  readonly aiReviewer: AiReviewerPort;
  readonly blastRadiusConfig?: Partial<BlastRadiusConfig>;
}

/**
 * Orchestrates deterministic blast-radius assessment, CI short-circuiting,
 * AI evaluation, and authoritative final verdict resolution.
 */
export async function evaluateChange(
  input: EvaluateChangeInput
): Promise<FinalReviewVerdict> {
  const blastRadius = assessBlastRadius(input.snapshot, input.blastRadiusConfig);

  if (!input.snapshot.ciChecksPassed) {
    const linkedTicketNumbers = input.snapshot.linkedTickets?.map((ticket) => ticket.number);
    return {
      repository: input.snapshot.repository,
      pullNumber: input.snapshot.pullNumber,
      headSha: input.snapshot.headSha,
      decision: 'REQUEST_CHANGES',
      githubReviewEvent: 'REQUEST_CHANGES',
      shouldFailStatusCheck: true,
      riskLevel: blastRadius.riskLevel,
      reasons: ['Deterministic CI checks did not pass for this commit.'],
      summary: 'Skipped AI review because deterministic CI checks failed.',
      findings: [],
      ...(linkedTicketNumbers && linkedTicketNumbers.length > 0
        ? { linkedTicketNumbers }
        : {}),
    };
  }

  const aiAssessment = await input.aiReviewer.evaluatePullRequest({
    snapshot: input.snapshot,
    blastRadius,
    inspector: input.inspector,
  });

  return resolveFinalVerdict({
    snapshot: input.snapshot,
    blastRadius,
    aiAssessment,
  });
}
