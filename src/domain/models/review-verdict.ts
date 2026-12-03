import type { PullRequestSnapshot } from './pull-request-snapshot.js';
import type { BlastRadiusAssessment, RiskLevel } from '../policies/blast-radius-policy.js';

/**
 * Severity level for an individual code review finding.
 */
export type ReviewSeverity = 'BLOCKING' | 'WARNING' | 'NIT';

/**
 * Category classifying the nature of a review finding.
 */
export type ReviewCategory =
  | 'BUG'
  | 'SECURITY'
  | 'ARCHITECTURE'
  | 'SPEC_MISMATCH'
  | 'TEST_QUALITY';

/**
 * Individual defect or observation reported by the AI reviewer.
 */
export interface ReviewFinding {
  readonly severity: ReviewSeverity;
  readonly category: ReviewCategory;
  readonly filePath: string;
  readonly line?: number;
  readonly message: string;
}

/**
 * Probabilistic recommendation returned by the AI reviewer adapter.
 */
export type AiRecommendation = 'APPROVE' | 'REQUEST_CHANGES' | 'ESCALATE_HUMAN';

/**
 * Structured review output produced by an AI reviewer before deterministic policy checks.
 */
export interface AiReviewAssessment {
  readonly recommendation: AiRecommendation;
  readonly summary: string;
  readonly specCompliance: {
    readonly satisfied: boolean;
    readonly rationale: string;
  };
  readonly testQuality: {
    readonly adequate: boolean;
    readonly rationale: string;
  };
  readonly findings: readonly ReviewFinding[];
}

/**
 * Final domain decision produced by the gatekeeper.
 */
export type GatekeeperDecision = 'APPROVE' | 'REQUEST_CHANGES' | 'ESCALATE_HUMAN';

/**
 * GitHub Pull Request Review API event mapped from the domain decision.
 */
export type GitHubReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

/**
 * Authoritative, commit-bound verdict consumed by the isolated publisher step.
 */
export interface FinalReviewVerdict {
  readonly repository: string;
  readonly pullNumber: number;
  /** Exact commit SHA evaluated to prevent TOCTOU approval races on new pushes. */
  readonly headSha: string;
  readonly decision: GatekeeperDecision;
  readonly githubReviewEvent: GitHubReviewEvent;
  readonly shouldFailStatusCheck: boolean;
  readonly riskLevel: RiskLevel;
  readonly reasons: readonly string[];
  readonly summary: string;
  readonly findings: readonly ReviewFinding[];
  readonly linkedTicketNumbers?: readonly number[];
}

/**
 * Input required to compute the deterministic final verdict.
 */
export interface ResolveFinalVerdictParams {
  readonly snapshot: PullRequestSnapshot;
  readonly blastRadius: BlastRadiusAssessment;
  readonly aiAssessment: AiReviewAssessment;
}

/**
 * Resolves the authoritative verdict by enforcing deterministic domain invariants
 * over the probabilistic AI assessment:
 *
 * 1. Failing deterministic CI checks always reject (`REQUEST_CHANGES`).
 * 2. Any blocking defect (blocking finding, spec mismatch, inadequate tests, or AI rejection)
 *    forces `REQUEST_CHANGES` even if the AI recommended `APPROVE` and before human escalation.
 * 3. Clean reviews with critical blast radius or AI escalation request `ESCALATE_HUMAN`
 *    (`COMMENT` + failing status check to block auto-merge).
 * 4. Only green, low-risk, defect-free PRs receive `APPROVE`.
 */
export function resolveFinalVerdict({
  snapshot,
  blastRadius,
  aiAssessment,
}: ResolveFinalVerdictParams): FinalReviewVerdict {
  const linkedTicketNumbers = snapshot.linkedTickets?.map((ticket) => ticket.number);
  const baseVerdict = {
    repository: snapshot.repository,
    pullNumber: snapshot.pullNumber,
    headSha: snapshot.headSha,
    riskLevel: blastRadius.riskLevel,
    summary: aiAssessment.summary,
    findings: aiAssessment.findings,
    ...(linkedTicketNumbers && linkedTicketNumbers.length > 0
      ? { linkedTicketNumbers }
      : {}),
  } as const;

  if (!snapshot.ciChecksPassed) {
    return {
      ...baseVerdict,
      decision: 'REQUEST_CHANGES',
      githubReviewEvent: 'REQUEST_CHANGES',
      shouldFailStatusCheck: true,
      reasons: ['Deterministic CI checks did not pass for this commit.'],
    };
  }

  const blockingReasons: string[] = [];
  const blockingFindings = aiAssessment.findings.filter(
    (finding) => finding.severity === 'BLOCKING'
  );

  if (blockingFindings.length > 0) {
    blockingReasons.push(
      `Found ${blockingFindings.length} blocking issue(s) during code review.`
    );
  }
  if (!aiAssessment.specCompliance.satisfied) {
    blockingReasons.push(
      `Specification compliance failed: ${aiAssessment.specCompliance.rationale}`
    );
  }
  if (!aiAssessment.testQuality.adequate) {
    blockingReasons.push(`Test quality check failed: ${aiAssessment.testQuality.rationale}`);
  }
  if (aiAssessment.recommendation === 'REQUEST_CHANGES' && blockingReasons.length === 0) {
    blockingReasons.push('AI reviewer requested changes.');
  }

  if (blockingReasons.length > 0) {
    return {
      ...baseVerdict,
      decision: 'REQUEST_CHANGES',
      githubReviewEvent: 'REQUEST_CHANGES',
      shouldFailStatusCheck: true,
      reasons: blockingReasons,
    };
  }

  if (blastRadius.requiresHumanApproval || aiAssessment.recommendation === 'ESCALATE_HUMAN') {
    const escalationReasons = blastRadius.reasons.map((reason) => reason.message);
    if (aiAssessment.recommendation === 'ESCALATE_HUMAN' && escalationReasons.length === 0) {
      escalationReasons.push('AI reviewer escalated this pull request for human sign-off.');
    }

    return {
      ...baseVerdict,
      decision: 'ESCALATE_HUMAN',
      githubReviewEvent: 'COMMENT',
      shouldFailStatusCheck: true,
      reasons: escalationReasons,
    };
  }

  return {
    ...baseVerdict,
    decision: 'APPROVE',
    githubReviewEvent: 'APPROVE',
    shouldFailStatusCheck: false,
    reasons: ['Deterministic checks, blast radius policy, and AI review passed.'],
  };
}
